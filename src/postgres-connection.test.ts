import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { open } from './drivers.ts';
import type { Driver } from './drivers.ts';
import { cancelPostgres, postgresOptions, resolvedPostgresTransport } from './postgres-connection.ts';
import { readCa } from './private-ca.ts';

test('postgresOptions keeps raw values and explicit transport settings', async () => {
  const opts = await postgresOptions({ host: 'db.example', port: 5432, user: 'alice', production: true }, '');
  assert.equal(opts.host, 'db.example');
  assert.equal(opts.port, 5432);
  assert.equal(opts.user, 'alice');
  assert.equal(opts.database, 'alice');
  assert.deepEqual(opts.ssl, { rejectUnauthorized: true });
  assert.equal(await (opts.password as () => Promise<string>)(), '');
  assert.equal(opts.connectionTimeoutMillis, 10_000);
  assert.equal(opts.keepAlive, true);
  assert.equal(opts.keepAliveInitialDelayMillis, 10_000);
  assert.equal((opts.types as any).getTypeParser(23, 'text')('123'), '123');
  await assert.rejects(postgresOptions({ host: 'db.example', port: 5432, user: 'alice', ssl: false, production: false }, ''), /remote connections require verified TLS/i);
  assert.equal((await postgresOptions({ host: '127.0.0.2', port: 5432, user: 'alice', production: false }, '')).ssl, false);
  await assert.rejects(postgresOptions({ host: '/var/run/postgresql', port: 5432, user: 'alice', production: true }, ''), /saved SSL choice/i);
  assert.equal((await postgresOptions({ host: '/var/run/postgresql', port: 5432, user: 'alice', production: true, ssl: false }, '')).ssl, false);
});

test('postgresOptions requires the approved private CA bytes for connection and cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vscode-sql-workbench-pg-'));
  const ca = join(dir, 'ca.pem');
  await writeFile(ca, 'dummy CA');
  try {
    const cfg = { host: 'db.example', port: 5432, user: 'alice', ssl: true, production: true, ca };
    await assert.rejects(postgresOptions(cfg, 'secret'), /no approved fingerprint/i);
    const { contents, fingerprint: caFingerprint } = await readCa(ca);
    const approved = { ...cfg, caFingerprint };
    const opts = await postgresOptions(approved, 'secret');
    await writeFile(ca, 'replacement CA');
    assert.deepEqual(opts.ssl, { rejectUnauthorized: true, ca: contents });
    await assert.rejects(postgresOptions(approved, 'secret'), /private CA file changed/i);
    assert.equal(await (opts.password as () => Promise<string>)(), 'secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function backendMessage(type: string, payload: Buffer) {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeUInt32BE(4 + payload.length, 1);
  return Buffer.concat([header, payload]);
}

function textRow(value: string) {
  const payload = Buffer.alloc(6 + Buffer.byteLength(value));
  payload.writeUInt16BE(1);
  payload.writeUInt32BE(payload.length - 6, 2);
  payload.write(value, 6);
  return backendMessage('D', payload);
}

for (const [message, type, split] of [['DataRow', 'D', 2], ['NoticeResponse', 'N', 0]] as const) {
  test(`PostgreSQL rejects an oversized ${message} header and drops the active transaction`, { timeout: 2_000 }, async () => {
    const socket = new Socket();
    let writes = 0;
    socket.connect = () => { queueMicrotask(() => socket.emit('connect')); return socket; };
    socket.write = () => { writes++; socket.emit('write'); return true; };
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    const Client = pg.Client;
    pg.Client = class extends Client {
      constructor(opts: pg.ClientConfig) { super({ ...opts, stream: () => socket }); }
    };
    let losses = 0;
    let driver: Driver | undefined;
    try {
      const startup = once(socket, 'write');
      const opened = open({ id: 'fixture', name: 'fixture', engine: 'postgres', host: '127.0.0.1', port: 5432, user: 'alice', ssl: false, production: false }, '', () => { losses++; });
      await startup;
      socket.emit('data', Buffer.concat([backendMessage('R', Buffer.alloc(4)), backendMessage('Z', Buffer.from('I'))]));
      driver = await opened;

      const begin = driver.query('BEGIN');
      await once(socket, 'write');
      const inTransaction = backendMessage('Z', Buffer.from('T'));
      socket.emit('data', Buffer.concat([backendMessage('C', Buffer.from('BEGIN\0')), inTransaction]));
      await begin;
      assert.equal(await driver.transactionStatus(), 'active');

      const description = backendMessage('T', Buffer.concat([Buffer.from('\0\x01value\0'), Buffer.from('00000000000000000019ffffffffffff0000', 'hex')]));
      const short = textRow('ok');
      const wide = textRow('x'.repeat(2500));
      const ordinary = driver.query('SELECT value', [], undefined, Infinity, false, 4096);
      await once(socket, 'write');
      socket.emit('data', description.subarray(0, 3));
      socket.emit('data', Buffer.concat([description.subarray(3), short, wide.subarray(0, 7)]));
      socket.emit('data', Buffer.concat([wide.subarray(7), backendMessage('C', Buffer.from('SELECT 2\0')), inTransaction]));
      const result = await ordinary;
      assert.deepEqual(result.rows, [['ok']]);
      assert.equal(result.byteLimitReached, true);

      let fetched = 0;
      const pending = assert.rejects(driver.query('SELECT value', [], () => { fetched++; }), /16 MiB wire limit.*session was closed/);
      const queued = assert.rejects(driver.query('ROLLBACK'), /session was closed/);
      await once(socket, 'write');
      const oversized = backendMessage(type, Buffer.alloc(0));
      oversized.writeUInt32BE(16 * 1024 * 1024, 1);
      socket.emit('data', Buffer.concat([description, short, oversized.subarray(0, split || 5)]));
      if (split) {
        assert.equal(socket.destroyed, false);
        socket.emit('data', oversized.subarray(split));
      }
      assert.equal(socket.destroyed, true);
      assert.equal(fetched, 1);
      await Promise.all([pending, queued, closed]);
      await assert.rejects(driver.transactionStatus(), /session was closed/);
      assert.equal(await driver.cancel(), 'disconnected');
      assert.equal(losses, 1);
      assert.equal(writes, 4);
    } finally {
      pg.Client = Client;
      socket.destroy();
      await driver?.close();
    }
  });
}

test('cancelPostgres sends a real protocol packet and waits for loopback close', { timeout: 2_000 }, async () => {
  const server = createServer(socket => {
    let packet = Buffer.alloc(0);
    socket.on('data', data => {
      packet = Buffer.concat([packet, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
      if (packet.length >= 16) {
        assert.equal(packet.readInt32BE(0), 16);
        assert.equal(packet.readInt32BE(4), 80877102);
        assert.equal(packet.readInt32BE(8), 17);
        assert.equal(packet.readInt32BE(12), 29);
        socket.end();
      }
    });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await cancelPostgres({ host: '127.0.0.1', port: address.port, ssl: false, connectionTimeoutMillis: 1_000 }, 17, 29);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

let fakeMode: 'tls' | 'refused' | 'race' = 'tls';
let fakeSslRequests = 0;
let fakeCancels = 0;

class FakeConnection extends EventEmitter {
  stream = Object.assign(new EventEmitter(), {
    authorized: true as boolean, authorizationError: 'wrong CA', writable: true, writableEnded: false, destroyed: false,
    destroy() { this.destroyed = true; this.writable = false; },
  });

  attachListeners() {}
  connect() {
    this.emit('connect');
    if (fakeMode === 'tls' || fakeMode === 'refused') {
      this.emit('sslconnect');
      queueMicrotask(() => {
        this.stream.authorized = fakeMode !== 'refused';
        this.stream.emit('secureConnect');
      });
    }
  }
  requestSsl() { fakeSslRequests++; }
  cancel() {
    fakeCancels++;
    if (fakeMode === 'race') {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('peer reset'), { code: 'ECONNRESET' })));
      queueMicrotask(() => this.emit('end'));
      queueMicrotask(() => this.emit('error', Object.assign(new Error('late peer reset'), { code: 'ECONNRESET' })));
    } else queueMicrotask(() => this.emit('end'));
  }
}

test('cancelPostgres requests TLS and refuses to cancel before certificate verification', async () => {
  const Original = (pg as any).Connection;
  (pg as any).Connection = FakeConnection;
  try {
    fakeMode = 'tls';
    fakeSslRequests = fakeCancels = 0;
    await cancelPostgres({ host: 'db.example', port: 5432, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 100 }, 17, 29);
    assert.equal(fakeSslRequests, 1);
    assert.equal(fakeCancels, 1);

    fakeMode = 'refused';
    fakeSslRequests = fakeCancels = 0;
    await assert.rejects(
      cancelPostgres({ host: 'db.example', port: 5432, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 100 }, 17, 29),
      /wrong CA/,
    );
    assert.equal(fakeSslRequests, 1);
    assert.equal(fakeCancels, 0);
  } finally {
    (pg as any).Connection = Original;
  }
});

test('cancelPostgres tolerates cancellation close/error races and late errors', async () => {
  const Original = (pg as any).Connection;
  (pg as any).Connection = FakeConnection;
  try {
    fakeMode = 'race';
    fakeCancels = 0;
    await cancelPostgres({ host: 'db.example', port: 5432, ssl: false, connectionTimeoutMillis: 100 }, 17, 29);
    assert.equal(fakeCancels, 1);
  } finally {
    (pg as any).Connection = Original;
  }
});

test('cancelPostgres refuses to send when the cancellation socket is already unwritable', async () => {
  const Original = (pg as any).Connection;
  (pg as any).Connection = class extends FakeConnection {
    connect() { this.stream.writable = false; this.emit('connect'); }
    cancel() { fakeCancels++; }
  };
  try {
    fakeCancels = 0;
    await assert.rejects(
      cancelPostgres({ host: 'db.example', port: 5432, ssl: false, connectionTimeoutMillis: 100 }, 17, 29),
      /closed before the request was sent/i,
    );
    assert.equal(fakeCancels, 0);
  } finally {
    (pg as any).Connection = Original;
  }
});

test('cancellation uses the verified direct TLS negotiation resolved for the original session', async () => {
  const Original = (pg as any).Connection;
  const previous = process.env.PGSSLNEGOTIATION;
  try {
    process.env.PGSSLNEGOTIATION = 'direct';
    const opts = await postgresOptions({ host: 'db.example', port: 5432, user: 'alice', production: true }, '');
    const transport = resolvedPostgresTransport(new pg.Client(opts), 100);
    assert.equal(transport.sslnegotiation, 'direct');
    assert.deepEqual(transport.ssl, { rejectUnauthorized: true });
    process.env.PGSSLNEGOTIATION = 'postgres';
    (pg as any).Connection = FakeConnection;
    fakeMode = 'tls';
    fakeSslRequests = fakeCancels = 0;
    await cancelPostgres(transport, 17, 29);
    assert.equal(fakeSslRequests, 0);
    assert.equal(fakeCancels, 1);
    fakeMode = 'refused';
    await assert.rejects(cancelPostgres(transport, 17, 29), /wrong CA/);
    assert.equal(fakeCancels, 1);
  } finally {
    if (previous === undefined) delete process.env.PGSSLNEGOTIATION;
    else process.env.PGSSLNEGOTIATION = previous;
    (pg as any).Connection = Original;
  }
});
