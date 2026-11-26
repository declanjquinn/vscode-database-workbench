import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import pg from 'pg';
import type { ClientConfig } from 'pg';

import type { ConnConfig } from './drivers.ts';
import { effectiveSsl, requireApprovedTransport } from './operation-target.ts';
import { approvedCa } from './private-ca.ts';

type PostgresConfig = Pick<ConnConfig, 'host' | 'port' | 'user' | 'database' | 'ssl' | 'ca' | 'caFingerprint' | 'production'>;
type PostgresTransport = Pick<ClientConfig, 'host' | 'port' | 'ssl' | 'sslnegotiation' | 'connectionTimeoutMillis'>;

/** Build the options shared by a PostgreSQL session and its cancellation connection. */
export async function postgresOptions(cfg: PostgresConfig, password: string): Promise<ClientConfig> {
  requireApprovedTransport(cfg);
  const secure = effectiveSsl(cfg);
  const ca = secure ? await approvedCa(cfg) : undefined;
  const ssl = secure ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false;
  return {
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    database: cfg.database || cfg.user,
    password: () => password,
    ssl,
    connectionTimeoutMillis: 10_000,
    // pg sends and reads UTF-8 whatever the session uses, so start every session in UTF-8 over any role default.
    client_encoding: 'UTF8',
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    // Keep every result as text, avoiding date conversion and numeric precision loss.
    types: { getTypeParser: () => (value: unknown) => value } as any,
  };
}

export function resolvedPostgresTransport(client: pg.Client, connectionTimeoutMillis?: number): PostgresTransport {
  // pg resolves PGSSLNEGOTIATION in its client constructor, outside the supplied options object.
  const { ssl, sslNegotiation } = client as unknown as { ssl: ClientConfig['ssl']; sslNegotiation: ClientConfig['sslnegotiation'] };
  return { host: client.host, port: client.port, ssl, sslnegotiation: sslNegotiation, connectionTimeoutMillis };
}

// pg exposes its wire connection at runtime without a public TypeScript declaration.
type WireConnection = EventEmitter & {
  stream: Socket;
  attachListeners(stream: EventEmitter): void;
  connect(portOrPath: number | string, host?: string): void;
  requestSsl(): void;
  cancel(processID: number, secretKey: number): void;
};

export function postgresWireConnection(client: pg.Client): WireConnection {
  return (client as unknown as { connection: WireConnection }).connection;
}

// Leave room above the retained-result budget for rows that the grid normally discards.
const maxPostgresMessageBytes = 16 * 1024 * 1024;

export function limitPostgresMessages(connection: WireConnection) {
  const attach = connection.attachListeners.bind(connection);
  // pg attaches its parser to the raw socket for plaintext, or to the decrypted stream for either TLS mode.
  connection.attachListeners = stream => {
    const input = new EventEmitter();
    attach(input);
    const header = Buffer.alloc(5);
    let headerBytes = 0;
    let bodyBytes = 0;
    stream.once('end', () => input.emit('end'));
    stream.on('data', (chunk: Buffer) => {
      if (connection.stream.destroyed) return;
      for (let offset = 0; offset < chunk.length;) {
        if (bodyBytes > 0) {
          const size = Math.min(bodyBytes, chunk.length - offset);
          bodyBytes -= size;
          offset += size;
          continue;
        }
        const start = offset;
        const size = Math.min(header.length - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + size);
        headerBytes += size;
        offset += size;
        if (headerBytes < header.length) break;

        const length = header.readUInt32BE(1);
        if (length < 4 || length + 1 > maxPostgresMessageBytes) {
          if (start > 0) input.emit('data', chunk.subarray(0, start));
          const reason = length < 4 ? 'has an invalid length' : 'exceeds the 16 MiB wire limit';
          connection.stream.destroy(new Error(`A PostgreSQL message ${reason}. The SQL session was closed.`));
          return;
        }
        headerBytes = 0;
        bodyBytes = length - 4; // The length includes its own four bytes.
      }
      input.emit('data', chunk);
    });
  };
}

export function cancelPostgres(opts: PostgresTransport, processID: number, secretKey: number): Promise<void> {
  const { host = 'localhost', port = 5432, ssl, sslnegotiation } = opts;
  const Connection = (pg as unknown as {
    Connection: new (opts: { ssl: ClientConfig['ssl']; sslNegotiation?: ClientConfig['sslnegotiation'] }) => WireConnection;
  }).Connection;
  const con = new Connection({ ssl, sslNegotiation: sslnegotiation });
  limitPostgresMessages(con);
  return new Promise((resolve, reject) => {
    let sent = false;
    let finished = false;
    const timer = setTimeout(() => fail(new Error('The stop request timed out. Press Stop again to close the connection.')),
      opts.connectionTimeoutMillis || 10_000);
    function fail(error: unknown) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(error);
      con.stream.destroy();
    }
    function send() {
      if (finished || sent) return;
      if (con.stream.destroyed || !con.stream.writable || con.stream.writableEnded) {
        return fail(new Error('The cancellation connection closed before the request was sent.'));
      }
      try {
        con.cancel(processID, secretKey);
        sent = true;
      } catch (error) { fail(error); }
    }
    // An open connection can still report a reset as the server closes after reading the packet.
    con.on('error', (error: NodeJS.ErrnoException) => {
      if (sent && ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code ?? '')) return;
      fail(error);
    });
    con.once('end', () => {
      if (finished) return;
      if (!sent) return fail(new Error('The cancellation connection closed before the request was sent.'));
      finished = true;
      clearTimeout(timer);
      resolve();
    });
    con.once('connect', () => {
      if (!ssl) return send();
      if (!finished && sslnegotiation !== 'direct') {
        try { con.requestSsl(); } catch (error) { fail(error); }
      }
    });
    if (ssl) con.once('sslconnect', () => {
      // pg emits sslconnect when it attaches TLS. Node verifies the certificate before secureConnect.
      const socket = con.stream as TLSSocket;
      socket.once('secureConnect', () => {
        if (socket.authorized) send();
        else fail(new Error(String(socket.authorizationError ?? 'TLS certificate verification failed.')));
      });
    });
    try {
      if (host.startsWith('/')) con.connect(`${host}/.s.PGSQL.${port}`);
      else con.connect(port, host);
    } catch (error) { fail(error); }
  });
}
