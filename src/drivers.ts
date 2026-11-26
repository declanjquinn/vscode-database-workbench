// No vscode import, so `node --test` can run this against real databases.
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import mysql from 'mysql2/promise';
import { createConnection } from 'mysql2';
import type { Connection as CoreConnection, FieldPacket } from 'mysql2';
import pg from 'pg';
import { incompleteDeleteProjection, isTransactionControl, postgresEncodingCommand, readsOnly } from './sql.ts';
import type { Dialect, Edit, EditTarget } from './sql.ts';
import { limitMySqlPackets } from './mysql-packet-limit.ts';
import { cancelPostgres, limitPostgresMessages, postgresOptions, postgresWireConnection, resolvedPostgresTransport } from './postgres-connection.ts';
import { effectiveSsl, requireApprovedTransport } from './operation-target.ts';
import { approvedCa } from './private-ca.ts';
import { ResultBuffer } from './result-budget.ts';

export interface ConnConfig {
  id: string; name: string; engine: Dialect;
  host: string; port: number; user: string; database?: string; ssl?: boolean;
  /** PEM file of the CA that signed the server certificate, for servers not signed by a public CA. */
  ca?: string;
  caFingerprint?: string;
  /** Endpoint identity for a PostgreSQL connection the operator verified is session-affine. */
  postgresSessionAffinity?: string;
  /** Ask before running statements that can change data, and mark the status bar. */
  production?: boolean;
  /** SecretStorage key generation. Older profiles use their original key, keyed by profile id alone. */
  passwordKey?: string;
  profileRevision?: number;
  targetRevision?: number;
}
/** Rows are arrays (not objects) so two columns with the same name both survive, e.g. `SELECT *` over a JOIN. */
export interface Result {
  fields: string[]; raw: unknown[]; rows: unknown[][]; affected?: number; truncated?: boolean; serverStatus?: number; warnings?: number;
  retainedBytes?: number; byteLimitReached?: boolean;
  /** The first PostgreSQL WARNING text: PostgreSQL has no SHOW WARNINGS. */
  warning?: string;
  /** Rows an UPDATE changed, where `affected` counts the rows it matched (MySQL/MariaDB). */
  changed?: number;
  mysqlTable?: EditTable & MySqlTableSnapshot;
  postgresTable?: PostgresTableSnapshot;
  /** The server's command tag, where the protocol exposes one (notably PostgreSQL). */
  command?: string;
}
export interface Column { name: string; type: string; pk: boolean; collation: string | null }
export type TableObjectKind = 'indexes' | 'foreignKeys' | 'triggers';
export interface ObjectDetail { label: string; value: string; code?: true }
type Source = Pick<EditTarget, 'schema' | 'table' | 'columns' | 'tableOid' | 'columnIds'>;
type PostgresField = { tableID?: number; columnID?: number; name?: string; dataTypeID?: number };
type PostgresTableSnapshot = { oid: number; version: string; database: string; backend: number };
type MySqlTableSnapshot = { id: string; columns: ReadonlyMap<string, string>; probe: string };

export interface Driver {
  readonly engine: Dialect;
  /** Schemas the navigator hides. */
  readonly hidden: RegExp;
  /** SQL expression over information_schema.columns giving a readable type. */
  readonly typeExpr: string;
  readonly collationExpr: string;
  /** Settings for the extension's own metadata connections: a lock wait fails within seconds instead of hanging
   * (PostgreSQL waits forever by default), and MySQL's text-protocol metadata parameters remain safe. */
  readonly setup: string;
  /** `onFetch` fires once when the first row arrives. Results retain a prefix within the optional row and byte limits.
   * A single statement that `readsOnly` accepts stops on the server once it passes the row limit, as a LIMIT would:
   * PostgreSQL fetches one row past it, and MySQL/MariaDB run KILL QUERY through a verified `stopHelper` session.
   * MySQL/MariaDB call `onFields` when the first result set's columns arrive: the statement has opened its tables by then. */
  query(sql: string, params?: unknown[], onFetch?: () => void, maxRows?: number, singleStatement?: boolean, maxBytes?: number, onFields?: () => void,
    stopHelper?: () => Promise<Driver>): Promise<Result>;
  /** Execute a parameterized statement with the driver's real binding protocol (important for MySQL session sql_mode). */
  queryBound?: (sql: string, params: unknown[], maxRows?: number, maxBytes?: number) => Promise<Result>;
  /** Whether the server session is idle, in a user transaction, or in a failed transaction. */
  transactionStatus(): Promise<'idle' | 'active' | 'failed'>;
  /** Resolve the original session's current schema via a separate, trusted metadata session. */
  schemaForConfirmation?: (metadata: Driver) => Promise<string | undefined>;
  /** Verify the original MySQL/MariaDB session's text encodings through a separate metadata session. */
  verifySessionCharset?: (metadata: Driver) => Promise<void>;
  /** Pin a result's table on a separate session through the original SELECT. Close the guard to release it. */
  pinResultTable?: (guard: Driver, table: EditTable, onSession?: (prepare: () => Promise<void>) => Promise<void>) => Promise<MySqlTableSnapshot | undefined>;
  verifyResultTable?: (probe: string) => Promise<boolean>;
  /** Prepare and discard a statement: the server resolves its tables, including LOCK TABLES checks, and runs nothing. */
  prepareOnly?: (sql: string) => Promise<void>;
  postgresTableSnapshot?: (relation: { schema?: string; table: string }, verifiedAffinity: boolean) => Promise<PostgresTableSnapshot | undefined>;
  readonly postgresNeedsUtf8?: boolean;
  readonly rollbackOnLockTimeout?: boolean;
  tableObjects(schema: string, table: string, kind: TableObjectKind): Promise<string[]>;
  tableObjectDetails(schema: string, table: string, kind: TableObjectKind, name: string): Promise<ObjectDetail[]>;
  setSchema(name: string): Promise<void>;
  currentSchema(): Promise<string | undefined>;
  /** Stop the running query, reporting whether it required closing the SQL session. MySQL's helper factory must return an exclusively owned session; cancel closes it. */
  cancel(helper?: () => Promise<Driver>): Promise<void | 'disconnected'>;
  /** Close the connection at once, failing the running query: for a query a cancel request cannot reach. */
  abort(): void;
  /** Whether a query or metadata preparation sent through this driver has not finished. */
  readonly busy?: boolean;
  /** The one table every result column comes from, or undefined. `raw` is Result.raw. */
  source(raw: unknown[]): Promise<Source | undefined>;
  quoteId(name: string): string;
  /** Placeholder for the i-th parameter (1-based). */
  ph(i: number): string;
  close(): Promise<void>;
}

const mysqlBootstrapTimeoutMillis = 10_000;

/** Bound the post-handshake checks; mysql2's connect timeout no longer covers them. */
export async function mysqlBootstrapQuery<T>(
  query: () => Promise<T>,
  timeoutMillis = mysqlBootstrapTimeoutMillis,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      query(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The MySQL connection bootstrap timed out.'));
        }, timeoutMillis);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function mysqlSessionUsesUtf8(rows: unknown[][]): boolean {
  const values = new Map(rows.map(row => [String(row[0]).toLowerCase(), String(row[1]).toLowerCase()]));
  return values.size === 3 &&
    ['character_set_client', 'character_set_connection', 'character_set_results'].every(name => values.get(name) === 'utf8mb4');
}

// mysql2 surfaces warnings on OK packets but discards the result-set EOF warning count.
// This command-local observer reads it before mysql2 consumes the packet.
type MySqlCommand = {
  next: unknown;
  row: unknown;
  _resultIndex?: number;
  _fields: unknown[];
  _rows: unknown[];
  execute(packet: { isEOF(): boolean; eofWarningCount(): number } | undefined, connection: unknown): boolean;
};

/** Stop a MySQL operation through an exclusively owned, separately verified session, without letting late helper work escape the stop. */
export async function cancelMySqlQuery(
  helper: () => Promise<Driver>,
  active: () => boolean,
  verify: (metadata: Driver) => Promise<void>,
  kill: (metadata: Driver) => Promise<void>,
  abort: () => void,
  timeoutMs = 10_000,
): Promise<'disconnected' | undefined> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let owned: Driver | undefined;
  const canContinue = () => !timedOut && active();
  const request = (async () => {
    const metadata = owned = await helper();
    try {
      if (timedOut) {
        metadata.abort();
        return;
      }
      if (!canContinue()) return;
      await verify(metadata);
      if (!canContinue()) return;
      await kill(metadata);
    } finally {
      await metadata.close().catch(() => {});
    }
  })();
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      // The helper is exclusively owned by cancellation, so an in-flight identity query can be interrupted safely.
      // A helper that arrives after this callback is aborted in the request continuation above.
      try { owned?.abort(); } catch { /* The helper may already be closing. */ }
      reject(new Error('The stop request timed out.'));
    }, timeoutMs);
  });
  try {
    await Promise.race([request, timeout]);
    return;
  } catch {
    if (active()) {
      abort();
      return 'disconnected';
    }
  } finally {
    clearTimeout(timer);
  }
}

class MySql implements Driver {
  readonly engine: Dialect;
  readonly hidden = /^(information_schema|mysql|performance_schema|sys)$/;
  readonly typeExpr = 'column_type';
  readonly collationExpr = 'collation_name';
  // mysql2 escapes parameters with backslashes, which NO_BACKSLASH_ESCAPES reads literally: a value's backslashes
  // would be stored doubled, and a quote in it would end the string.
  readonly setup = "SET SESSION innodb_lock_wait_timeout = 10, lock_wait_timeout = 10, " +
    "sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','))";
  private c: mysql.Connection;
  private server: string;
  private sessionId: string;
  private closed = false;
  private schemaProbes = new Map<string, boolean>();
  private pending = new Set<(e: unknown) => void>();
  readonly rollbackOnLockTimeout?: boolean;
  constructor(c: mysql.Connection, server: string, engine: Dialect, sessionId: string, rollbackOnLockTimeout?: boolean) {
    this.c = c;
    this.server = server;
    this.engine = engine;
    this.sessionId = sessionId;
    this.rollbackOnLockTimeout = rollbackOnLockTimeout;
    // A dropped connection is reported on the connection, never on a streaming query, which would wait forever.
    c.on('error', e => {
      this.closed = true;
      for (const fail of this.pending) fail(e);
    });
  }

  // The mysql2 promise wrapper exposes the underlying connection at runtime.
  private get core() { return (this.c as unknown as { connection: CoreConnection }).connection; }

  private operations = new Set<object>();
  private track<T>(start: () => Promise<T>): Promise<T> {
    const operation = {};
    this.operations.add(operation);
    const done = () => { this.operations.delete(operation); };
    let result: Promise<T>;
    try { result = start(); }
    catch (error) { done(); throw error; }
    void result.then(done, done);
    return result;
  }
  get busy() { return this.operations.size > 0; }
  query(sql: string, params: unknown[] = [], onFetch?: () => void, maxRows = Infinity, singleStatement = false, maxBytes = Infinity, onFields?: () => void,
    stopHelper?: () => Promise<Driver>): Promise<Result> {
    const stop = singleStatement && maxRows < Infinity && readsOnly(sql, this.engine) ? stopHelper : undefined;
    return this.track(() => this.runQuery(sql, params, onFetch, maxRows, false, maxBytes, onFields, stop));
  }
  queryBound(sql: string, params: unknown[], maxRows = Infinity, maxBytes = Infinity): Promise<Result> {
    return this.track(() => this.runQuery(sql, params, undefined, maxRows, true, maxBytes));
  }
  private runQuery(sql: string, params: unknown[], onFetch: (() => void) | undefined, maxRows: number, bound: boolean, maxBytes = Infinity, onFields?: () => void,
    stopHelper?: () => Promise<Driver>): Promise<Result> {
    // mysql2 sends SQL in the character set it tracks for the session: off utf8mb4, the server would read other text
    // than the confirmed SQL (unmappable characters become `?`).
    const { charsetNumber } = (this.core as unknown as { config: { charsetNumber: number } }).config;
    if (/[^\x00-\x7f]/.test(sql)) {
      if (mysql.CharsetToEncoding[charsetNumber] !== 'utf8') {
        return Promise.reject(new Error('This session\'s character set is not utf8mb4, so the server would read different text from this SQL. Run SET NAMES utf8mb4 first.'));
      }
    }
    if (this.closed) return Promise.reject(new Error('The SQL connection was closed.'));
    return new Promise((resolve, reject) => {
      let firstFields: { name: string }[] | undefined;
      const retained = new ResultBuffer(maxRows, maxBytes);
      let sets = 0;
      let hasFields = false;
      let header: { affectedRows?: number; serverStatus?: number; info?: string; changedRows?: number } | undefined;
      let warnings = 0;
      let restoreObserver: (() => void) | undefined;
      const cleanup = () => {
        restoreObserver?.();
        this.pending.delete(fail);
        // mysql2 keeps executed statements prepared; after a column type change MySQL re-prepares one with the old
        // parameter type and silently converts the value (02134 is stored as 2134).
        if (bound && !this.closed) this.core.unprepare(sql);
      };
      const fail = (e: unknown) => {
        cleanup();
        reject(e);
      };
      this.pending.add(fail);
      // The streaming API keeps no rows itself; OK packets arrive as a 'fields' event without fields.
      // A bound edit/check uses MySQL's binary prepared-statement protocol. Text-protocol escaping is
      // incompatible with a user's NO_BACKSLASH_ESCAPES mode; ordinary query() retains its existing behavior.
      let q: ReturnType<CoreConnection['query']>;
      try {
        q = bound ? this.core.execute({ sql, values: params }) : this.core.query({ sql, values: params.length ? params : undefined });
      } catch (error) {
        fail(error);
        return;
      }
      if (!this.pending.has(fail)) return;
      const command = q as unknown as MySqlCommand;
      const execute = command.execute;
      command.execute = function (packet, connection) {
        if (this.next === this.row && packet?.isEOF()) warnings = Math.max(warnings, packet.eofWarningCount() & 0xffff);
        const done = execute.call(this, packet, connection);
        // mysql2 keeps each finished result set's column definitions, and the network chunks they hold, until a CALL ends.
        if (this._resultIndex) this._fields[this._resultIndex - 1] = this._rows[this._resultIndex - 1] = undefined;
        return done;
      };
      restoreObserver = () => { command.execute = execute; };
      // Once rows are discarded, a plain read is ended by KILL QUERY, never by closing this session (that would roll back
      // its transaction). The result waits for a KILL already sent, so it cannot reach a later statement.
      let running = true;
      let killing: Promise<void> | undefined;
      let failure: unknown;
      q.on('fields', (fields: FieldPacket[] | undefined) => {
        hasFields = !!fields;
        if (++sets === 1 && fields) {
          // Detach mysql2's lazy field objects from their packet buffers.
          firstFields = fields.map(({ name, schema, db, orgTable, orgName, columnType, characterSet }) =>
            ({ name, schema: schema ?? db, orgTable, orgName, columnType, characterSet }));
          retained.start(firstFields);
          onFields?.();
        }
      });
      q.on('result', (row: any) => {
        if (!hasFields) {
          if (sets === 1) header = row;
          warnings = Math.max(warnings, row?.warningStatus ?? 0);
          return;
        }
        if (sets !== 1) return;
        onFetch?.();
        onFetch = undefined;
        retained.add(row);
        if (retained.truncated && stopHelper) {
          void this.killQuery(stopHelper, () => running && !this.closed, () => {}, kill => { killing = kill; });
          stopHelper = undefined;
        }
      });
      q.on('error', (e: unknown) => {
        if (killing) failure = e;
        else fail(e);
      });
      const finish = () => {
        cleanup();
        const result: Result = { fields: [], raw: [], rows: [] };
        // CALL shows only its first result set. Later sets are drained for protocol state and warnings.
        if (firstFields) {
          if (!retained.omitFields) {
            result.fields = firstFields.map(field => field.name);
            result.raw = firstFields;
          }
          result.rows = retained.rows;
          result.truncated = retained.truncated;
          result.retainedBytes = retained.retainedBytes;
          if (retained.byteLimitReached) result.byteLimitReached = true;
        } else {
          result.affected = header?.affectedRows;
          if (/\bchanged:/i.test(header?.info ?? '')) result.changed = header!.changedRows;
          if (header?.serverStatus !== undefined) result.serverStatus = header.serverStatus;
        }
        if (warnings) result.warnings = warnings;
        resolve(result);
      };
      q.once('end', () => {
        running = false;
        // ER_QUERY_INTERRUPTED from that KILL keeps the rows received before it.
        const settle = () => failure && (failure as { errno?: number }).errno !== 1317 ? fail(failure) : finish();
        if (killing) void killing.then(settle, settle);
        else settle();
      });
    });
  }
  async tableObjects(schema: string, table: string, kind: TableObjectKind): Promise<string[]> {
    const sql = {
      indexes: `SELECT DISTINCT index_name FROM information_schema.statistics
                WHERE table_schema = ? AND table_name = ? ORDER BY index_name`,
      foreignKeys: `SELECT constraint_name FROM information_schema.table_constraints
                    WHERE table_schema = ? AND table_name = ? AND constraint_type = 'FOREIGN KEY'
                    ORDER BY constraint_name`,
      triggers: `SELECT DISTINCT trigger_name FROM information_schema.triggers
                 WHERE event_object_schema = ? AND event_object_table = ? ORDER BY trigger_name`,
    };
    return strings(await metadataQuery(this, sql[kind], [schema, table]));
  }
  async tableObjectDetails(schema: string, table: string, kind: TableObjectKind, name: string): Promise<ObjectDetail[]> {
    const params = [schema, table, name];
    switch (kind) {
      case 'indexes': {
        // MySQL and MariaDB expose different optional columns, depending on server version.
        const { fields, rows } = await metadataQuery(this,
          `SELECT * FROM information_schema.statistics
           WHERE table_schema = ? AND table_name = ? AND index_name = ? ORDER BY seq_in_index`, params);
        if (!rows.length) return [];
        const keys = fields.map(field => field.toLowerCase());
        const parts = rows.map(row => Object.fromEntries(keys.map((key, i) => [key, row[i]])));
        const [index] = parts;
        const details = [
          { label: 'Type', value: String(index.index_type) },
          { label: 'Unique', value: Number(index.non_unique) === 0 ? 'Yes' : 'No' },
        ];
        if (index.is_visible) details.push({ label: 'Visible', value: yesNo(index.is_visible) });
        if (index.ignored) details.push({ label: 'Ignored', value: yesNo(index.ignored) });
        details.push({ label: 'Columns', value: parts.map(part => part.column_name ?? part.expression).join(', ') });
        return details;
      }
      case 'foreignKeys': {
        const { rows } = await metadataQuery(this,
          `SELECT k.referenced_table_schema, k.referenced_table_name, k.column_name, k.referenced_column_name,
                  r.update_rule, r.delete_rule, t.engine
           FROM information_schema.key_column_usage k
           JOIN information_schema.referential_constraints r ON r.constraint_schema = k.constraint_schema
             AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name
           LEFT JOIN information_schema.tables t ON t.table_schema = k.table_schema AND t.table_name = k.table_name
           WHERE k.table_schema = ? AND k.table_name = ? AND k.constraint_name = ?
             AND k.referenced_table_name IS NOT NULL
           ORDER BY k.ordinal_position`, params);
        // Workbench shows the equivalent RESTRICT rule for InnoDB's NO ACTION.
        const innodb = rows[0]?.[6] === 'InnoDB';
        return foreignKeyDetails(schema, rows, rule => innodb && rule === 'NO ACTION' ? 'RESTRICT' : String(rule));
      }
      case 'triggers': {
        const { rows } = await metadataQuery(this,
          `SELECT event_manipulation, action_timing, action_statement FROM information_schema.triggers
           WHERE event_object_schema = ? AND event_object_table = ? AND trigger_name = ?
           ORDER BY event_manipulation`, params);
        if (!rows.length) return [];
        const [, timing, body] = rows[0];
        return [
          { label: 'Event', value: rows.map(row => row[0]).join(', ') },
          { label: 'Timing', value: String(timing) },
          typeof body === 'string' && body
            ? { label: 'SQL', value: body, code: true }
            : { label: 'SQL', value: 'Unavailable' },
        ];
      }
    }
  }
  async setSchema(name: string) { await this.query('USE ' + this.quoteId(name)); }
  async currentSchema() { return ((await this.query('SELECT DATABASE()')).rows[0]?.[0] ?? undefined) as string | undefined; }
  async transactionStatus(): Promise<'idle' | 'active' | 'failed'> {
    // The protocol status distinguishes an open transaction from autocommit=0 before any table access.
    const r = await this.query('DO 0');
    if (r.serverStatus === undefined) throw new Error('Could not determine whether the MySQL/MariaDB session is already in a transaction; refusing to apply grid edits.');
    // With autocommit disabled the server can report no open transaction until the first table access. Treat the
    // session as caller-owned in that state so applying edits never sends a helper COMMIT for the user's mode.
    return (r.serverStatus & 1) || !(r.serverStatus & 2) ? 'active' : 'idle';
  }
  async schemaForConfirmation(metadata: Driver): Promise<string | undefined> {
    if (metadata === this || !(metadata instanceof MySql) || metadata.server !== this.server) {
      throw new Error('Could not verify the original session schema: the metadata session reached a different MySQL server. Refusing to run a confirmation-dependent operation.');
    }
    const r = await metadata.queryBound(`SELECT p.db, a.ATTR_VALUE
      FROM information_schema.processlist p
      JOIN performance_schema.session_account_connect_attrs a ON a.PROCESSLIST_ID = p.id
      WHERE p.id = ? AND a.ATTR_NAME = 'dbclient_session'`, [Number(this.c.threadId)]).catch(cause => {
      throw new Error('Could not verify the original MySQL session. Its connection attributes must be visible to confirm this operation.', { cause });
    });
    if (r.rows.length !== 1 || r.rows[0][1] !== this.sessionId) {
      throw new Error('Could not verify the original MySQL session identity. The server must expose its connection attributes to confirm this operation.');
    }
    return r.rows[0][0] == null ? undefined : String(r.rows[0][0]);
  }
  async verifySessionCharset(metadata: Driver): Promise<void> {
    const unavailable = 'Cannot verify the SQL session encoding. Non-ASCII SQL requires account connection attributes, thread identifiers and per-thread character-set values.';
    if (metadata === this || !(metadata instanceof MySql) || metadata.server !== this.server) throw new Error(unavailable);
    const { rows } = await metadataQuery(metadata,
      "SELECT v.VARIABLE_NAME, v.VARIABLE_VALUE " +
      "FROM performance_schema.threads t " +
      "JOIN performance_schema.session_account_connect_attrs a ON a.PROCESSLIST_ID = t.PROCESSLIST_ID " +
      "AND a.ATTR_NAME = 'dbclient_session' AND a.ATTR_VALUE = ? " +
      "JOIN performance_schema.variables_by_thread v ON v.THREAD_ID = t.THREAD_ID " +
      "WHERE t.PROCESSLIST_ID = ? AND v.VARIABLE_NAME IN " +
      "('character_set_client', 'character_set_connection', 'character_set_results')",
      [this.sessionId, Number(this.c.threadId)]).catch(cause => {
        if (cause?.code === 'ER_NO_SUCH_TABLE') throw new Error('This server lacks the Performance Schema tables needed to verify non-ASCII SQL.', { cause });
        throw new Error(unavailable, { cause });
      });
    if (rows.length !== 3) throw new Error(unavailable);
    if (!mysqlSessionUsesUtf8(rows)) {
      throw new Error('Non-ASCII SQL requires utf8mb4 for the client, connection and result encodings. Run SET NAMES utf8mb4 first.');
    }
  }
  async pinResultTable(guard: Driver, table: EditTable, onSession = (prepare: () => Promise<void>) => prepare()): Promise<MySqlTableSnapshot | undefined> {
    if (!(guard instanceof MySql) || guard === this || guard.server !== this.server) return;
    await guard.query('SET SESSION lock_wait_timeout = 1');
    await guard.query('START TRANSACTION READ ONLY');
    // The guard must see this exact SQL session on its backend, even if a proxy exposes similar servers.
    const { rows } = await guard.queryBound(
      "SELECT ATTR_VALUE FROM performance_schema.session_account_connect_attrs WHERE PROCESSLIST_ID = ? AND ATTR_NAME = 'dbclient_session'",
      [Number(this.c.threadId)]);
    if (rows.length !== 1 || rows[0][0] !== this.sessionId) return;
    await pinMySqlTable(guard, table);
    const id = await mysqlTableId(guard, table);
    if (!id) return;
    const columns = await mysqlGridColumns(guard, id);
    if (!columns.size) return;

    // A table can retain its InnoDB id and even regain the same column layout after instant DDL.
    // The server invalidates prepared statements that refer to a changed table definition.
    const probe = `db_client_grid_${randomUUID().replaceAll('-', '')}`;
    await onSession(async () => {
      if (this.schemaProbes.size >= 32) {
        const oldest = this.schemaProbes.keys().next().value!;
        await this.query(`DEALLOCATE PREPARE ${oldest}`).catch(error => {
          if (error?.code !== 'ER_UNKNOWN_STMT_HANDLER') throw error;
        });
        this.schemaProbes.delete(oldest);
      }
      // mysqlTableId already required both identifiers to contain only ASCII letters, digits or underscores.
      await this.query(`PREPARE ${probe} FROM 'SELECT 1 FROM ${this.quoteId(table.schema)}.${this.quoteId(table.table)} LIMIT 0'`);
      this.schemaProbes.set(probe, false);
      await this.query(`EXECUTE ${probe}`);
      this.schemaProbes.set(probe, true);
    });
    return { id, columns, probe };
  }
  prepareOnly(sql: string): Promise<void> {
    return this.track(() => new Promise<void>((resolve, reject) => {
      if (this.closed) return reject(new Error('The SQL connection was closed.'));
      try {
        this.core.prepare(sql, (error, statement) => {
          if (error) return reject(error);
          void statement.close();
          resolve();
        });
      } catch (error) { reject(error); }
    }));
  }
  async verifyResultTable(probe: string): Promise<boolean> {
    if (!this.schemaProbes.get(probe)) return false;
    const count = async () => {
      const { rows } = await this.query("SHOW SESSION STATUS LIKE 'Com_stmt_reprepare'");
      const value = rows[0]?.[1];
      if (rows.length === 1 && typeof value === 'string' && /^\d+$/.test(value)) return value;
    };
    // EXECUTE can reprepare the statement even if we lose its result or cannot read the second counter.
    this.schemaProbes.set(probe, false);
    const before = await count();
    if (before === undefined) return false;
    await this.query(`EXECUTE ${probe}`);
    if (before !== await count()) return false;
    this.schemaProbes.set(probe, true);
    return true;
  }
  /** KILL QUERY only once the helper sees this exact session, since a proxy can map the thread id to another backend. */
  private killQuery(helper: () => Promise<Driver>, active: () => boolean, abort: () => void, onKill?: (kill: Promise<void>) => void) {
    return cancelMySqlQuery(helper, active, metadata => this.schemaForConfirmation(metadata).then(() => {}), metadata => {
      if (!active()) return Promise.resolve();
      const kill = metadata.query(`KILL QUERY ${Number(this.c.threadId)}`).then(() => {});
      onKill?.(kill);
      return kill;
    }, abort);
  }
  async cancel(helper?: () => Promise<Driver>): Promise<'disconnected' | undefined> {
    // A closed socket lets the server finish and commit the statement; KILL QUERY rolls it back.
    const operation = this.operations.size === 1 ? [...this.operations][0] : undefined;
    if (!operation) {
      if (!this.operations.size) return;
      this.abort();
      return 'disconnected';
    }
    if (helper) {
      return this.killQuery(helper, () => !this.closed && this.operations.has(operation), () => { if (!this.closed) this.abort(); });
    }
    if (this.closed) return 'disconnected';
    this.abort();
    return 'disconnected';
  }
  async source(raw: unknown[]): Promise<Source | undefined> {
    const f = raw as { schema?: string; db?: string; orgTable?: string; orgName?: string }[];
    const schema = f[0]?.schema ?? f[0]?.db, table = f[0]?.orgTable;
    if (!schema || !table || f.some(x => (x.schema ?? x.db) !== schema || x.orgTable !== table || !x.orgName)) return;
    return { schema, table, columns: f.map(x => x.orgName!) };
  }
  abort() {
    this.disconnect();
    // Closing the socket is quiet, so fail the running query and report the lost session here.
    this.c.emit('error', new Error('Stopped: closed the SQL connection. The server may still finish the statement. Check the database before running it again.'));
  }
  private disconnect() {
    this.closed = true;
    closeMySqlSocket(this.c);
  }
  quoteId(name: string) { return '`' + name.replace(/`/g, '``') + '`'; }
  ph() { return '?'; }
  async close() {
    this.disconnect();
    for (const fail of this.pending) fail(new Error('The SQL connection was closed.'));
  }
}

export class PostgresEncodingError extends Error {}

class Pg implements Driver {
  readonly engine: Dialect = 'postgres';
  readonly hidden = /^(information_schema|pg_.*)$/;
  readonly setup = "SET lock_timeout = '10s'";
  readonly typeExpr = "CASE WHEN character_maximum_length IS NULL THEN data_type ELSE pg_catalog.concat(data_type, '(', character_maximum_length, ')') END";
  // information_schema reports NULL for the default collation as well as for non-collatable types.
  readonly collationExpr = `(SELECT co.collname
    FROM pg_catalog.pg_namespace n
    JOIN pg_catalog.pg_class t ON t.relnamespace OPERATOR(pg_catalog.=) n.oid
    JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) t.oid
    JOIN pg_catalog.pg_collation co ON co.oid OPERATOR(pg_catalog.=) a.attcollation
    WHERE n.nspname OPERATOR(pg_catalog.=) cols.table_schema AND t.relname OPERATOR(pg_catalog.=) cols.table_name
      AND a.attname OPERATOR(pg_catalog.=) cols.column_name)`;
  private c: pg.Client;
  private opts: ReturnType<typeof resolvedPostgresTransport>;
  private tail: Promise<unknown> = Promise.resolve();
  private utf8 = true;
  private nonUtf8Reports = 0;
  get postgresNeedsUtf8() { return !this.utf8; }
  constructor(c: pg.Client, opts: pg.ClientConfig) {
    this.c = c;
    this.opts = resolvedPostgresTransport(c, opts.connectionTimeoutMillis);
    postgresWireConnection(c).on('parameterStatus', (msg: { parameterName: string; parameterValue: string }) => {
      if (msg.parameterName !== 'client_encoding') return;
      this.utf8 = /^(?:UTF-?8|UNICODE)$/i.test(msg.parameterValue);
      if (!this.utf8) this.nonUtf8Reports++;
    });
  }

  // pg deprecates overlapping client.query() calls, so run them one at a time.
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => {});
    return p;
  }
  private running = 0;
  get busy() { return this.running > 0; }
  query(sql: string, params: unknown[] = [], onFetch?: () => void, maxRows = Infinity, singleStatement = false, maxBytes = Infinity): Promise<Result> {
    this.running++;
    const result = this.lock(() => this.runPgQuery(sql, params, onFetch, maxRows, singleStatement, maxBytes));
    void result.then(() => this.running--, () => this.running--);
    return result;
  }
  private runPgQuery(sql: string, params: unknown[], onFetch: (() => void) | undefined, maxRows: number, singleStatement: boolean, maxBytes: number): Promise<Result> {
    return new Promise((resolve, reject) => {
      this.requireOpen();
      const reportsAtStart = this.nonUtf8Reports;
      const encodingCommand = !this.utf8 && postgresEncodingCommand(sql);
      if (!this.utf8 && (params.length || /[^\x00-\x7f]/.test(sql) || (sql.trim() && !encodingCommand && !isTransactionControl(sql, 'postgres')))) {
        return reject(new PostgresEncodingError("The session character set is not UTF-8. The server or client would read different text. No statement was sent. Run SET client_encoding = 'UTF8'."));
      }
      // No values => simple protocol, which is what ad-hoc SQL needs (e.g. VACUUM, several statements).
      const config: pg.QueryArrayConfig = {
        text: sql, values: params.length ? params : undefined, rowMode: 'array',
        ...(singleStatement ? { queryMode: 'extended' } : {}),
      } as pg.QueryArrayConfig;
      // With a row listener and no callback, pg keeps no rows itself.
      const query: any = new pg.Query(config);
      // On the extended protocol the server ignores the Sync sent with Execute during COPY FROM STDIN, so after pg's
      // CopyFail it would wait for another Sync forever and wedge the session.
      if (singleStatement) query.handleCopyInResponse = (connection: { sendCopyFail(message: string): void; sync(): void }) => {
        connection.sendCopyFail('COPY FROM STDIN is not supported.');
        connection.sync();
      };
      // Rows past the limit are discarded anyway: a plain read fetches one row past it, as a LIMIT would, and closes
      // its portal. pg's internal _getRows sends Execute; Close and Sync join that write, so an error still reaches a Sync.
      if (singleStatement && maxRows < 2 ** 31 - 1 && readsOnly(sql, 'postgres')) {
        query._getRows = (connection: { execute(m: { portal: string; rows: number }): void; close(m: { type: 'P'; name: string }): void; sync(): void }) => {
          connection.execute({ portal: '', rows: maxRows + 1 });
          connection.close({ type: 'P', name: '' });
          connection.sync();
        };
        query.handlePortalSuspended = () => {};
      }
      // A no-op GRANT/REVOKE, or COMMIT outside a transaction, is reported only as a WARNING notice.
      let warnings = 0, warning: string | undefined;
      const notice = (msg: { severity?: string; code?: string; message?: string }) => {
        if (msg.severity !== 'WARNING' && !/^(01|25P01$)/.test(msg.code ?? '')) return;
        warnings++;
        warning ??= msg.message;
      };
      this.c.on('notice', notice);
      const done = () => this.c.off('notice', notice);
      const noted = () => warnings ? { warnings, warning: this.utf8 && this.nonUtf8Reports === reportsAtStart ? warning : undefined } : {};
      const retained = new ResultBuffer(maxRows, maxBytes);
      let from: unknown;
      query.on('row', (row: unknown[], result: { fields: unknown[] }) => {
        if (result !== from) {
          from = result;
          retained.start(result.fields); // several statements: keep the last
        }
        onFetch?.();
        onFetch = undefined;
        retained.add(row);
      });
      query.on('error', (error: unknown) => { done(); reject(error); });
      query.on('end', (results: any) => {
        done();
        const one = Array.isArray(results) ? results.at(-1) : results;
        // ParameterStatus can arrive after DataRow and before ReadyForQuery. Keep the result private until then.
        if (one.fields.length && encodingCommand !== 'show' && (!this.utf8 || this.nonUtf8Reports !== reportsAtStart)) {
          return reject(new PostgresEncodingError("PostgreSQL completed the statement, but its result was discarded because client_encoding changed. Check its effects before running it again."));
        }
        if (!one.fields.length) {
          resolve({ fields: [], raw: [], rows: [], affected: one.rowCount ?? undefined, command: one.command, ...noted() });
          return;
        }
        if (one !== from) retained.start(one.fields);
        resolve({
          fields: retained.omitFields ? [] : one.fields.map((x: PostgresField) => x.name), raw: retained.omitFields ? [] : one.fields,
          rows: retained.rows, truncated: retained.truncated, command: one.command,
          retainedBytes: retained.retainedBytes, byteLimitReached: retained.byteLimitReached, ...noted(),
        });
      });
      this.c.query(query);
    });
  }
  async tableObjects(schema: string, table: string, kind: TableObjectKind): Promise<string[]> {
    const sql = {
      indexes: `SELECT indexname FROM pg_catalog.pg_indexes
                WHERE schemaname OPERATOR(pg_catalog.=) $1 AND tablename OPERATOR(pg_catalog.=) $2 ORDER BY indexname`,
      foreignKeys: `SELECT k.conname FROM pg_catalog.pg_constraint k
                    JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) k.conrelid
                    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
                    WHERE n.nspname OPERATOR(pg_catalog.=) $1 AND c.relname OPERATOR(pg_catalog.=) $2
                      AND k.contype OPERATOR(pg_catalog.=) 'f' ORDER BY k.conname`,
      triggers: `SELECT t.tgname FROM pg_catalog.pg_trigger t
                 JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) t.tgrelid
                 JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
                 WHERE n.nspname OPERATOR(pg_catalog.=) $1 AND c.relname OPERATOR(pg_catalog.=) $2
                   AND NOT t.tgisinternal ORDER BY t.tgname`,
    };
    return strings(await metadataQuery(this, sql[kind], [schema, table]));
  }
  async tableObjectDetails(schema: string, table: string, kind: TableObjectKind, name: string): Promise<ObjectDetail[]> {
    const params = [schema, table, name];
    switch (kind) {
      case 'indexes': {
        const { rows } = await metadataQuery(this,
          `SELECT pg_catalog.upper(am.amname), CASE WHEN i.indisunique THEN 'Yes' ELSE 'No' END,
                  pg_catalog.pg_get_indexdef(idx.oid, p.position, false)
           FROM pg_catalog.pg_index i
           JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) i.indrelid
           JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
           JOIN pg_catalog.pg_class idx ON idx.oid OPERATOR(pg_catalog.=) i.indexrelid
           JOIN pg_catalog.pg_am am ON am.oid OPERATOR(pg_catalog.=) idx.relam
           CROSS JOIN pg_catalog.generate_series(1, i.indnatts) AS p(position)
           WHERE n.nspname OPERATOR(pg_catalog.=) $1 AND c.relname OPERATOR(pg_catalog.=) $2
             AND idx.relname OPERATOR(pg_catalog.=) $3
           ORDER BY p.position`, params);
        const first = rows[0];
        return first ? [
          { label: 'Type', value: String(first[0]) },
          { label: 'Unique', value: String(first[1]) },
          { label: 'Columns', value: rows.map(row => row[2]).join(', ') },
        ] : [];
      }
      case 'foreignKeys': {
        const { rows } = await metadataQuery(this,
          `SELECT target_schema.nspname, target.relname, src_col.attname, target_col.attname,
                  k.confupdtype, k.confdeltype
           FROM pg_catalog.pg_constraint k
           JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) k.conrelid
           JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
           JOIN pg_catalog.pg_class target ON target.oid OPERATOR(pg_catalog.=) k.confrelid
           JOIN pg_catalog.pg_namespace target_schema ON target_schema.oid OPERATOR(pg_catalog.=) target.relnamespace
           CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(k.conkey), pg_catalog.unnest(k.confkey))
             WITH ORDINALITY AS cols(src_num, target_num, position)
           JOIN pg_catalog.pg_attribute src_col
             ON src_col.attrelid OPERATOR(pg_catalog.=) c.oid AND src_col.attnum OPERATOR(pg_catalog.=) cols.src_num
           JOIN pg_catalog.pg_attribute target_col
             ON target_col.attrelid OPERATOR(pg_catalog.=) target.oid AND target_col.attnum OPERATOR(pg_catalog.=) cols.target_num
           WHERE n.nspname OPERATOR(pg_catalog.=) $1 AND c.relname OPERATOR(pg_catalog.=) $2
             AND k.conname OPERATOR(pg_catalog.=) $3 AND k.contype OPERATOR(pg_catalog.=) 'f'
           ORDER BY cols.position`, params);
        const actions: Record<string, string> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };
        return foreignKeyDetails(schema, rows, rule => actions[String(rule)] ?? String(rule));
      }
      case 'triggers': {
        // pg_trigger.h defines the event and timing bits stored in tgtype.
        // pg_catalog has no &(int2, int4), so a bare & would resolve to an operator planted in public.
        const { rows } = await metadataQuery(this,
          `SELECT pg_catalog.concat_ws(', ', CASE WHEN t.tgtype OPERATOR(pg_catalog.&) 4 OPERATOR(pg_catalog.<>) 0 THEN 'INSERT' END,
                                 CASE WHEN t.tgtype OPERATOR(pg_catalog.&) 16 OPERATOR(pg_catalog.<>) 0 THEN 'UPDATE' END,
                                 CASE WHEN t.tgtype OPERATOR(pg_catalog.&) 8 OPERATOR(pg_catalog.<>) 0 THEN 'DELETE' END,
                                 CASE WHEN t.tgtype OPERATOR(pg_catalog.&) 32 OPERATOR(pg_catalog.<>) 0 THEN 'TRUNCATE' END),
                  CASE WHEN t.tgtype OPERATOR(pg_catalog.&) 2 OPERATOR(pg_catalog.<>) 0 THEN 'BEFORE'
                       WHEN t.tgtype OPERATOR(pg_catalog.&) 64 OPERATOR(pg_catalog.<>) 0 THEN 'INSTEAD OF' ELSE 'AFTER' END,
                  pg_catalog.pg_get_functiondef(t.tgfoid)
           FROM pg_catalog.pg_trigger t
           JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) t.tgrelid
           JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
           WHERE n.nspname OPERATOR(pg_catalog.=) $1 AND c.relname OPERATOR(pg_catalog.=) $2
             AND t.tgname OPERATOR(pg_catalog.=) $3 AND NOT t.tgisinternal`, params);
        return rows.length ? [
          { label: 'Event', value: String(rows[0][0]) },
          { label: 'Timing', value: String(rows[0][1]) },
          { label: 'Function Definition', value: String(rows[0][2]), code: true },
        ] : [];
      }
    }
  }
  async setSchema(name: string) {
    await this.query(`SET search_path TO ${this.quoteId(name)}`);
    if (await this.currentSchema() !== name) throw new Error(`Could not select schema "${name}".`);
  }
  async currentSchema() { return ((await this.query('SELECT pg_catalog.current_schema()')).rows[0]?.[0] ?? undefined) as string | undefined; }
  async transactionStatus(): Promise<'idle' | 'active' | 'failed'> {
    // An error is delivered before ReadyForQuery. Synchronize only when the latest status is still outstanding.
    if (!(this.c as unknown as { readyForQuery?: boolean }).readyForQuery) await this.query('');
    this.requireOpen();
    const status = this.c.getTransactionStatus();
    return status === 'T' ? 'active' : status === 'E' ? 'failed' : 'idle';
  }
  async postgresTableSnapshot({ schema, table }: { schema?: string; table: string }, verifiedAffinity: boolean): Promise<PostgresTableSnapshot | undefined> {
    const status = await this.transactionStatus();
    if (status === 'failed' || (status === 'idle' && !verifiedAffinity) ||
      (status === 'active' && !await currentCatalogSnapshot(this))) return;
    const name = schema === undefined ? this.quoteId(table) : `${this.quoteId(schema)}.${this.quoteId(table)}`;
    const savepoint = status === 'active' ? `db_client_catalog_${randomUUID().replaceAll('-', '')}` : undefined;
    if (savepoint) await this.query(`SAVEPOINT ${savepoint}`);
    let rows: unknown[][];
    try {
      ({ rows } = await this.query(`SELECT c.oid, c.xmin::pg_catalog.text, pg_catalog.current_database(), pg_catalog.pg_backend_pid()
        FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1)
          AND c.relkind OPERATOR(pg_catalog.=) 'r' AND NOT c.relhassubclass`, [name]));
    } catch (error) {
      if (savepoint && !await rollbackEditScope(this, savepoint)) throw error;
      return;
    }
    // Roll back the probe's savepoint to release catalog locks without changing the caller's transaction.
    if (savepoint && !await rollbackEditScope(this, savepoint)) return;
    const [oid, version, database, pid] = rows[0] ?? [];
    const backend = Number(pid), tableOid = Number(oid);
    if (typeof version !== 'string' || typeof database !== 'string' || !Number.isSafeInteger(backend) || !Number.isSafeInteger(tableOid)) return;
    return { oid: tableOid, version, database, backend };
  }
  async cancel() {
    if (postgresWireConnection(this.c).stream.destroyed) return 'disconnected' as const;
    const { processID, secretKey } = this.c as unknown as { processID: number; secretKey: number };
    await cancelPostgres(this.opts, processID, secretKey);
  }
  async source(raw: unknown[]): Promise<Source | undefined> {
    const f = raw as PostgresField[];
    const oid = f[0]?.tableID;
    if (!oid || f.some(x => x.tableID !== oid || !x.columnID || x.columnID < 0)) return;
    const r = await metadataQuery(this,
      `SELECT n.nspname, c.relname, a.attnum, a.attname FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
       WHERE a.attrelid OPERATOR(pg_catalog.=) $1 AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped`, [oid]);
    if (!r.rows.length) return;
    const names = new Map(r.rows.map(x => [Number(x[2]), String(x[3])]));
    const columnIds = f.map(x => x.columnID!);
    if (columnIds.some(id => !names.has(id))) return;
    return { schema: String(r.rows[0][0]), table: String(r.rows[0][1]), columns: columnIds.map(id => names.get(id)!), tableOid: oid, columnIds };
  }
  private requireOpen() {
    if (postgresWireConnection(this.c).stream.destroyed) throw new Error('The PostgreSQL session was closed.');
  }
  // The client fails the running query and emits 'error' once its socket closes.
  abort() { postgresWireConnection(this.c).stream.destroy(); }
  quoteId(name: string) { return '"' + name.replace(/"/g, '""') + '"'; }
  ph(i: number) { return '$' + i; }
  async close() {
    // end() waits for the server to close the socket, which a dropped network path never does.
    const timer = setTimeout(() => this.abort(), 3_000);
    await this.c.end().catch(() => {});
    clearTimeout(timer);
  }
}

/** Open a session. `onLost` fires if the connection drops later, so the caller can forget it. */
export async function open(cfg: ConnConfig, password: string, onLost: () => void = () => {}): Promise<Driver> {
  requireApprovedTransport(cfg);
  if (cfg.engine === 'mysql' || cfg.engine === 'mariadb') {
    const sessionId = randomUUID();
    // mysql2 sends no server name for an IP host, so Node checks the certificate against "localhost": a trusted
    // certificate for localhost would then pass for any address.
    const useSsl = effectiveSsl(cfg);
    const socketPath = cfg.host.startsWith('/') ? cfg.host : undefined;
    if (useSsl && socketPath) throw new Error('Use a TCP host name to verify TLS on a MySQL/MariaDB connection.');
    if (useSsl && isIP(cfg.host)) {
      throw new Error('SSL needs the server\'s host name, not an IP address, so its certificate can be checked. Use the host name ("localhost" for this machine).');
    }
    const ca = useSsl ? await approvedCa(cfg) : undefined;
    const ssl = useSsl ? { ca, verifyIdentity: true } : undefined;
    // Values stay as the server sent them: no Date conversion, no precision loss on BIGINT/DECIMAL or in JSON.
    const opts: mysql.ConnectionOptions = {
      host: cfg.host, port: cfg.port, socketPath, user: cfg.user, password, database: cfg.database || undefined,
      multipleStatements: false, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, jsonStrings: true,
      // Parse rows without compiling code from server-sent column metadata (the path behind past mysql2 injection CVEs).
      disableEval: true,
      // Keepalive notices a connection that died silently (failover, VPN drop) instead of waiting on it forever.
      enableKeepAlive: true, keepAliveInitialDelay: 10_000,
      connectAttributes: { dbclient_session: sessionId },
      // mysql2 checks the host name only with verifyIdentity, so without it any trusted certificate would do.
      ssl,
    };
    const core = createConnection(opts);
    limitMySqlPackets(core);
    // Same as mysql2/promise createConnection, which hides the core connection until after the handshake.
    const c = await new Promise<mysql.Connection>((resolve, reject) => {
      core.once('connect', () => resolve(core.promise()));
      core.once('error', reject);
    });
    c.on('error', onLost); // without a listener a dropped connection would crash the extension host
    try {
      const server = await mysqlBootstrapQuery(() => serverOf(c));
      // Read the static policy before user SQL so handling an error never clears its diagnostics.
      const policy = await mysqlBootstrapQuery(() => c.query<mysql.RowDataPacket[]>("SHOW GLOBAL VARIABLES LIKE 'innodb_rollback_on_timeout'")
        .then(([rows]) => (rows[0] as unknown[] | undefined)?.[1], error => {
          if (!serverError(error)) throw error;
          return undefined;
        }));
      return new MySql(c, server, cfg.engine, sessionId, policy === 'ON' ? true : policy === 'OFF' ? false : undefined);
    } catch (e) {
      closeMySqlSocket(c);
      throw e;
    }
  }
  const opts = await postgresOptions(cfg, password);
  const c = new pg.Client(opts);
  limitPostgresMessages(postgresWireConnection(c));
  let lost = false;
  c.on('error', () => {
    if (lost) return;
    lost = true;
    onLost();
  });
  // Install the Pg listener before connect so the startup ParameterStatus message is not missed.
  const driver = new Pg(c, opts);
  await c.connect();
  return driver;
}

// mysql2's destroy() ends the stream gracefully. A stalled peer also needs a hard socket close.
function closeMySqlSocket(c: mysql.Connection) {
  c.destroy();
  (c as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
}

/** Identify the server for session schema lookup through a separate metadata connection. */
const serverOf = async (c: mysql.Connection) => JSON.stringify((await c.query('SELECT @@hostname, @@port, @@server_id'))[0]);

// --- Metadata shared across engines. ---

const strings = (r: Result) => r.rows.map(x => String(x[0]));
// information_schema columns are domains, so a bare PostgreSQL = can resolve to an operator planted in public (CVE-2018-1058).
const eq = (engine: Dialect) => engine === 'postgres' ? 'OPERATOR(pg_catalog.=)' : '=';
const metadataMaxRows = 10_000;
const metadataMaxBytes = 2 * 1024 * 1024;
const metadataLimitError = 'Metadata result exceeded the internal 10,000-row/2 MiB limit; narrow the schema or object and try again.';
async function metadataQuery(d: Driver, sql: string, params: unknown[] = []): Promise<Result> {
  const result = params.length && d.queryBound
    ? await d.queryBound(sql, params, metadataMaxRows, metadataMaxBytes)
    : await d.query(sql, params, undefined, metadataMaxRows, false, metadataMaxBytes);
  if (result.truncated || result.byteLimitReached) throw new Error(metadataLimitError);
  return result;
}

// mysql2 types it decodes to a Buffer when the character set is binary (63): VARCHAR, BIT, ENUM, SET, the BLOBs, VAR_STRING, STRING.
const mysqlBinary = new Set([0x0f, 0x10, 0xf7, 0xf8, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd, 0xfe]);
/** Columns the grid must not edit as text: binary data, and VECTOR (0xf2) and GEOMETRY (0xff), which mysql2 parses
 * into objects. Decided from the result's column types, so it holds when every shown value is NULL. PostgreSQL sends
 * every value as text, which it reads back. */
export function binaryColumns(engine: Dialect, raw: unknown[]): boolean[] {
  return (raw as { columnType: number; characterSet: number }[]).map(f => engine !== 'postgres' &&
    (f.columnType === 0xf2 || f.columnType === 0xff || (f.characterSet === 63 && mysqlBinary.has(f.columnType))));
}
const yesNo = (value: unknown) => String(value).toUpperCase() === 'YES' ? 'Yes' : 'No';

function foreignKeyDetails(schema: string, rows: unknown[][], formatRule: (rule: unknown) => string): ObjectDetail[] {
  if (!rows.length) return [];
  const [targetSchema, targetName, , , update, remove] = rows[0];
  const target = targetSchema === schema ? targetName : `${targetSchema}.${targetName}`;
  const mapping = rows.map(([, , source, referenced]) => `${source} → ${referenced}`).join(', ');
  return [
    { label: 'Target', value: `${target} (${mapping})` },
    { label: 'On Update', value: formatRule(update) },
    { label: 'On Delete', value: formatRule(remove) },
  ];
}

export async function schemas(d: Driver): Promise<string[]> {
  return strings(await metadataQuery(d, 'SELECT schema_name FROM information_schema.schemata ORDER BY schema_name')).filter(n => !d.hidden.test(n));
}

export async function tables(d: Driver, schema: string): Promise<{ name: string; view: boolean }[]> {
  const r = await metadataQuery(d, `SELECT table_name, table_type FROM information_schema.tables WHERE table_schema ${eq(d.engine)} ${d.ph(1)} ORDER BY table_name`, [schema]);
  return r.rows.map(x => ({ name: String(x[0]), view: String(x[1]).includes('VIEW') }));
}

export async function columnNames(d: Driver, engine: Dialect, schema: string | undefined, table: string): Promise<string[]> {
  let schemaFilter: string;
  const params = [table];
  if (schema !== undefined) {
    params.push(schema);
    schemaFilter = d.ph(2);
  } else if (engine === 'postgres') {
    schemaFilter = `(SELECT n.nspname FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
      WHERE c.relname OPERATOR(pg_catalog.=) $1 AND pg_catalog.pg_table_is_visible(c.oid))`;
  } else {
    schemaFilter = 'DATABASE()';
  }
  return strings(await metadataQuery(d,
    `SELECT column_name FROM information_schema.columns
     WHERE table_name ${eq(engine)} ${d.ph(1)} AND table_schema ${eq(engine)} ${schemaFilter} ORDER BY ordinal_position`, params));
}

export async function tableNames(d: Driver, engine: Dialect, schema: string | undefined): Promise<string[]> {
  const schemaFilter = schema !== undefined ? d.ph(1)
    : engine === 'postgres' ? 'ANY (pg_catalog.current_schemas(false)::pg_catalog.text[])' : 'DATABASE()';
  return strings(await metadataQuery(d,
    `SELECT table_name FROM information_schema.tables WHERE table_schema ${eq(engine)} ${schemaFilter} ORDER BY table_name`,
    schema === undefined ? [] : [schema]));
}

export async function primaryKey(d: Driver, schema: string, table: string): Promise<string[]> {
  if (d.engine === 'postgres') {
    return strings(await metadataQuery(d,
      `SELECT a.attname FROM pg_catalog.pg_constraint k
       JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) k.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
       CROSS JOIN LATERAL pg_catalog.unnest(k.conkey) WITH ORDINALITY AS key(attnum, position)
       JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) c.oid
         AND a.attnum OPERATOR(pg_catalog.=) key.attnum
       WHERE k.contype OPERATOR(pg_catalog.=) 'p' AND n.nspname OPERATOR(pg_catalog.=) $1
         AND c.relname OPERATOR(pg_catalog.=) $2
         AND pg_catalog.pg_get_indexdef(k.conindid, 0, false) IS NOT NULL
       ORDER BY key.position`, [schema, table]));
  }
  return strings(await metadataQuery(d,
    `SELECT k.column_name FROM information_schema.table_constraints c
     JOIN information_schema.key_column_usage k ON k.constraint_schema = c.constraint_schema
       AND k.constraint_name = c.constraint_name AND k.table_schema = c.table_schema AND k.table_name = c.table_name
     WHERE c.constraint_type = 'PRIMARY KEY' AND c.table_schema = ${d.ph(1)} AND c.table_name = ${d.ph(2)}
     ORDER BY k.ordinal_position`, [schema, table]));
}

export async function columns(d: Driver, schema: string, table: string): Promise<Column[]> {
  const r = await metadataQuery(d,
    `SELECT column_name, ${d.typeExpr}, ${d.collationExpr} FROM information_schema.columns cols
     WHERE table_schema ${eq(d.engine)} ${d.ph(1)} AND table_name ${eq(d.engine)} ${d.ph(2)} ORDER BY ordinal_position`, [schema, table]);
  const pk = await primaryKey(d, schema, table);
  return r.rows.map(([name, type, collation]) => ({
    name: String(name), type: String(type), pk: pk.includes(String(name)),
    collation: collation == null ? null : String(collation),
  }));
}

/** Where grid edits for this result would be written, or the reason it is read-only. */
export async function editTarget(
  d: Driver, raw: unknown[], mysqlProof = false, physical?: Result['mysqlTable'], postgres?: PostgresTableSnapshot,
): Promise<EditTarget | string> {
  const src = await d.source(raw);
  if (!src) return 'Read only: the result is not made of plain columns from a single table.';
  if (new Set(src.columns).size !== src.columns.length) return 'Read only: multiple results refer to the same table column.';
  if (d.engine === 'postgres') {
    const version = await standalonePostgresVersion(d, src.tableOid);
    if (!version) return postgresInheritanceReadOnly;
    if (postgres && (postgres.oid !== src.tableOid || postgres.version !== version)) return 'Read only: the PostgreSQL catalog changed while the result was being read.';
  }
  const pk = await primaryKey(d, src.schema, src.table);
  if (!pk.length) return `Read only: ${src.table} has no primary key.`;
  if (!pk.every(k => src.columns.includes(k))) return `Read only: the result does not include the primary key (${pk.join(', ')}).`;
  // float4/float8 text can round two keys to the same digits, and the WHERE would match the other row.
  if (d.engine === 'postgres' && pk.some(k => [700, 701].includes((raw as PostgresField[])[src.columns.indexOf(k)]?.dataTypeID ?? 0))) {
    return 'Read only: a floating-point primary key cannot be matched exactly from its displayed text.';
  }
  const target: EditTarget = { ...src, pk };
  if (mysqlProof && d.engine !== 'postgres') target.mysqlGridProof = true;
  if (postgres) target.postgresTableVersion = postgres.version;
  if (d.engine === 'mysql' || d.engine === 'mariadb') {
    if (physical?.schema === src.schema && physical.table === src.table) {
      const signatures = src.columns.map(name => physical.columns.get(name));
      if (signatures.every(signature => signature !== undefined)) {
        target.mysqlTableId = physical.id;
        target.mysqlColumnSignatures = signatures;
        target.mysqlSchemaProbe = physical.probe;
      }
    }
    if (mysqlProof && !target.mysqlTableId) return unverifiedMySqlTable;
    const types = (raw as { columnType: number }[]).map(f => f.columnType);
    // The first read uses the text protocol, which can return the same rounded text for distinct FLOAT values.
    if (types.includes(0x04)) return 'Read only: the result includes FLOAT columns whose exact values cannot be checked before editing.';
    // TIMESTAMP (0x07), TIME (0x0b) and DATETIME (0x0c) come back without trailing fraction zeros.
    if (pk.some(k => types[src.columns.indexOf(k)] === 0x07)) target.timestampKey = true;
    const fraction = types.map(type => type === 0x07 || type === 0x0b || type === 0x0c);
    if (fraction.includes(true)) target.fraction = fraction;
    try { await ensureMySqlTable(d, target, false, mysqlProof); }
    catch (e) { return e instanceof Error ? e.message : String(e); }
  }
  if (await completeProjection(d, target).catch(() => false)) target.canDelete = true;
  return target;
}

/** The edit outcome cannot be confirmed. Retrying may duplicate the edits; the UI must freeze this grid. */
export class CommitOutcomeUnknownError extends Error {
  constructor(cause?: unknown, message = 'The grid edit outcome is unknown. Check the table before retrying.') {
    super(message, { cause });
    this.name = 'CommitOutcomeUnknownError';
  }
}

const deadlockRollback = 'The server rolled back the entire MySQL/MariaDB transaction after a deadlock, a full lock table or a snapshot conflict, including any earlier uncommitted work. Review the transaction before proceeding.';
const timeoutRollback = 'The lock wait timed out. The server may have rolled back the entire MySQL/MariaDB transaction, including earlier uncommitted work. Check the transaction before proceeding.';
const rollbackNotices = new WeakMap<Driver, string>();
export const transactionRollbackNotice = (d: Driver) => rollbackNotices.get(d);
export const acknowledgeRollback = (d: Driver) => rollbackNotices.delete(d);

export class UserTransactionRolledBackError extends Error {
  readonly possible: boolean;
  constructor(cause: unknown, possible = false) {
    super(`${errorText(cause)} · ${possible ? timeoutRollback : deadlockRollback}`, { cause });
    this.name = 'UserTransactionRolledBackError';
    this.possible = possible;
  }
}

function mysqlRollbackNotice(d: Driver, error: unknown) {
  if (d.engine === 'postgres') return;
  for (let cause = error; cause && typeof cause === 'object';) {
    const e = cause as { errno?: number; code?: string; cause?: unknown };
    // InnoDB rolls back the whole transaction for a deadlock, a full lock table, and a MariaDB snapshot-isolation conflict.
    if ([1213, 1206, 1020].includes(e.errno!) || ['ER_LOCK_DEADLOCK', 'ER_LOCK_TABLE_FULL', 'ER_CHECKREAD'].includes(e.code!)) return deadlockRollback;
    if ((e.errno === 1205 || e.code === 'ER_LOCK_WAIT_TIMEOUT') && d.rollbackOnLockTimeout !== false) return timeoutRollback;
    cause = e.cause;
  }
}

export function recordStatementRollback(d: Driver, error: unknown) {
  const notice = mysqlRollbackNotice(d, error);
  if (notice) rollbackNotices.set(d, notice);
  return notice;
}

type EditTable = Pick<EditTarget, 'schema' | 'table'>;

const unverifiedMySqlTable = 'Read only: the original InnoDB table identity and columns could not be verified. Use the SQL editor to review this grid write.';
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const enabled = (v: unknown) => /^(1|on|true|yes)$/i.test(String(v));
const boundQuery = (d: Driver, sql: string, params: unknown[]) =>
  d.queryBound ? d.queryBound(sql, params) : d.query(sql, params);
export const serverError = (e: unknown) => {
  if (!e || typeof e !== 'object') return false;
  const value = e as { code?: string; sqlState?: string; severity?: string; fatal?: boolean };
  if (value.fatal || value.severity === 'FATAL' || value.severity === 'PANIC') return false;
  const state = value.sqlState ?? (value.severity === 'ERROR' ? value.code : undefined);
  return !!state && /^[A-Z0-9]{5}$/.test(state) && !state.startsWith('08');
};
const lockCheckSql = (d: Driver, sql: string) =>
  // PostgreSQL otherwise waits forever; NOWAIT is statement-local and leaves the caller's lock settings alone.
  // MySQL/MariaDB keep the server's existing lock-wait behavior; Stop cancels the retained session query rather than
  // changing a user's session timeout and risking a persistent setting change.
  d.engine === 'postgres' ? sql.replace(/\bFOR UPDATE\s*$/i, 'FOR UPDATE NOWAIT') : sql;

// A rewrite rule can send the write to another table, whose row count Apply would then check.
const postgresInheritanceReadOnly = 'Read only: grid edits require an ordinary PostgreSQL table without inheritance children, partitions or rewrite rules.';
async function standalonePostgresVersion(d: Driver, oid?: number) {
  if (!oid) return;
  const { rows } = await metadataQuery(d, `SELECT xmin::pg_catalog.text FROM pg_catalog.pg_class
    WHERE oid OPERATOR(pg_catalog.=) $1 AND relkind OPERATOR(pg_catalog.=) 'r' AND NOT relhassubclass AND NOT relhasrules`, [oid]);
  // relhassubclass can remain set after a child is detached and its rows may still be in the result.
  return typeof rows[0]?.[0] === 'string' ? rows[0][0] : undefined;
}

export async function currentCatalogSnapshot(d: Driver) {
  const isolation = (await metadataQuery(d, 'SHOW transaction_isolation')).rows[0]?.[0];
  return isolation === 'read committed' || isolation === 'read uncommitted';
}

async function ensurePostgresTable(d: Driver, target: EditTarget, deleting: boolean): Promise<void> {
  const name = `${d.quoteId(target.schema)}.${d.quoteId(target.table)}`;
  const changed = () => new Error(`The table ${name} changed since the query ran. Refresh the result before editing.`);
  if (!target.tableOid || target.columnIds?.length !== target.columns.length) throw changed();
  // Prevent inheritance changes and table replacement without locking any children.
  await d.query(`LOCK TABLE ONLY ${name} IN SHARE UPDATE EXCLUSIVE MODE NOWAIT`);
  // Planning the probe below runs a swapped-in view's IMMUTABLE functions as this user, so check the name first.
  const same = await metadataQuery(d, 'SELECT 1 WHERE pg_catalog.to_regclass($1) OPERATOR(pg_catalog.=) $2::pg_catalog.oid', [name, target.tableOid]);
  if (same.rows.length !== 1) throw changed();
  if (deleting && !await completeProjection(d, target)) throw changed();
  // RowDescription uses the server's resolved relation and attributes even in a repeatable-read transaction.
  const projection = deleting ? '*' : target.columns.map(column => d.quoteId(column)).join(', ');
  const result = await d.query(`SELECT ${projection} FROM ONLY ${name} LIMIT 0`).catch((cause: unknown) => {
    if ((cause as { code?: string })?.code === '42703') throw changed();
    throw cause;
  });
  const fields = result.raw as PostgresField[];
  const names = new Map(fields.filter(field => field.tableID === target.tableOid).map(field => [field.columnID, field.name]));
  if (fields.length !== target.columns.length ||
    target.columnIds.some((id, i) => names.get(id) !== target.columns[i])) throw changed();
  const version = await standalonePostgresVersion(d, target.tableOid);
  if (!version) throw new Error(postgresInheritanceReadOnly);
  if (target.postgresTableVersion !== undefined && version !== target.postgresTableVersion) throw changed();
}

async function ensurePrimaryKey(d: Driver, target: EditTarget) {
  let keys: string[];
  if (d.engine === 'postgres') {
    // pg_get_indexdef checks the current catalog cache even when the transaction's snapshot predates a PK drop.
    keys = await primaryKey(d, target.schema, target.table);
  } else {
    const r = await d.query(`SHOW INDEX FROM ${d.quoteId(target.schema)}.${d.quoteId(target.table)}`);
    const fields = r.fields.map(field => field.toLowerCase());
    const [name, position, column] = ['key_name', 'seq_in_index', 'column_name'].map(field => fields.indexOf(field));
    keys = r.rows.filter(row => row[name] === 'PRIMARY').sort((a, b) => Number(a[position]) - Number(b[position]))
      .map(row => String(row[column]));
  }
  if (!keys.length || keys.length !== target.pk.length || keys.some((name, i) => name !== target.pk[i])) {
    throw new Error(`The primary key of ${target.schema}.${target.table} changed or could not be verified. Refresh the result before editing.`);
  }
}

/** Read-only checks do not change session settings; callers run them once inside the protected scope. */
async function ensureWritable(d: Driver, target: EditTarget): Promise<void> {
  // The drivers send edited text as UTF-8; a session switched to another character set would store it converted, without a warning.
  const converted = 'Grid edits are disabled: the session character set is not UTF-8, so edited text would be stored converted.';
  if (d.engine === 'postgres') {
    const r = await d.query('SHOW transaction_read_only');
    if (!r.rows.length) throw new Error('Grid edits are disabled: could not verify the PostgreSQL transaction read-only setting. Refusing to run a write.');
    if (enabled(r.rows[0]?.[0])) {
      throw new Error('Grid edits are disabled: this PostgreSQL transaction is read-only. Start a read-write transaction or change the role/session setting.');
    }
    if ((await d.query('SHOW client_encoding')).rows[0]?.[0] !== 'UTF8') throw new Error(`${converted} Run SET client_encoding TO 'UTF8' or use the SQL editor.`);
    // Keys are matched by their text, so it must be exact: rounded floats (also inside arrays and composites) or a
    // non-ISO DateStyle, whose zone abbreviations can repeat across a fold, can show two keys the same.
    const setting = async (name: string) => String((await d.query(`SHOW ${name}`)).rows[0]?.[0]);
    const digits = Number(await setting('extra_float_digits')), version = Number(await setting('server_version_num'));
    if (!(digits >= 3 || (digits >= 1 && version >= 120000)) || !(await setting('DateStyle')).startsWith('ISO')) {
      throw new Error('Grid edits are disabled: this session can show two different keys the same. Run SET extra_float_digits = 3 and SET DateStyle = ISO, then the query again.');
    }
    return;
  }
  if (d.engine !== 'mysql' && d.engine !== 'mariadb') return;
  const r = await d.query("SHOW VARIABLES WHERE Variable_name IN ('tx_read_only', 'transaction_read_only', 'read_only', 'super_read_only', " +
    "'character_set_client', 'character_set_connection', 'character_set_results', 'time_zone', 'system_time_zone')");
  const values = new Map(r.rows.map(row => [String(row[0]).toLowerCase(), row[1]]));
  // character_set_results matters too: lossy displayed keys (`??`) would match a different row.
  if (['character_set_client', 'character_set_connection', 'character_set_results'].some(name => values.get(name) !== 'utf8mb4')) {
    throw new Error(`${converted} Run SET NAMES utf8mb4 or use the SQL editor.`);
  }
  // Both instants of a daylight-saving fold display as the same TIMESTAMP text, so a key could match the other row.
  const zone = String(values.get('time_zone')), system = String(values.get('system_time_zone'));
  // system_time_zone is the host's current abbreviation: 'GMT' is also London's winter time, so SYSTEM needs a UTC host.
  if (target.timestampKey && !(zone === 'SYSTEM' ? /^UTC$/i.test(system) : /^([+-]\d\d:\d\d|UTC|GMT|Etc\/UTC)$/i.test(zone))) {
    throw new Error(`Grid edits are disabled: the TIMESTAMP primary key is shown in time zone ${zone === 'SYSTEM' ? system : zone}, where a daylight-saving fold shows two keys the same. Run SET time_zone = '+00:00' and the query again.`);
  }
  if (![...values.keys()].some(name => name === 'tx_read_only' || name === 'transaction_read_only' || name === 'read_only')) {
    throw new Error('Grid edits are disabled: could not verify the MySQL/MariaDB session read-only settings. Refusing to run a write.');
  }
  if (['tx_read_only', 'transaction_read_only', 'read_only', 'super_read_only']
    .some(name => enabled(values.get(name)))) {
    throw new Error('Grid edits are disabled: this MySQL/MariaDB session or server is read-only. Start a read-write transaction or change the role/session setting.');
  }
}

/**
 * MySQL's information_schema can describe the durable table while a same-name temporary table shadows it on the
 * session doing the edit. SHOW CREATE TABLE is resolved by that session, so it is the authoritative temporary-table
 * check; durable engine capability comes from the server's metadata tables.
 */
async function pinMySqlTable(d: Driver, table: EditTable): Promise<void> {
  const q = d.quoteId.bind(d);
  try { await d.query(`SELECT 1 FROM ${q(table.schema)}.${q(table.table)} LIMIT 0`); }
  catch (e) {
    throw new Error(`Grid edits are disabled: could not pin ${table.schema}.${table.table} on the retained session (${errorText(e)}). Refusing to run a write.`, { cause: e });
  }
}

/** BEGIN would silently release LOCK TABLES locks. A session holding them can only name locked tables, so a fresh alias fails. */
async function ensureNoTableLocks(d: Driver, table: EditTable): Promise<void> {
  const alias = d.quoteId(`db_client_unlocked_${randomUUID().replaceAll('-', '')}`);
  // Preparing without executing keeps swapped-in views from running code before the transaction.
  try { await d.prepareOnly!(`SELECT 1 FROM ${d.quoteId(table.schema)}.${d.quoteId(table.table)} AS ${alias}`); }
  catch (e) {
    if ((e as { errno?: number }).errno !== 1100) throw e; // ER_TABLE_NOT_LOCKED
    throw new Error('Grid edits are disabled: this session holds LOCK TABLES locks, which starting a transaction would release. Run UNLOCK TABLES first, or use the SQL editor.', { cause: e });
  }
}

/** For an idle session, reject views and temporary tables before BEGIN can release LOCK TABLES locks. */
async function ensureBaseTable(d: Driver, table: EditTable): Promise<void> {
  const { fields, rows } = await d.query(`SHOW CREATE TABLE ${d.quoteId(table.schema)}.${d.quoteId(table.table)}`);
  if (fields[0] !== 'Table' || /^\s*CREATE\s+TEMPORARY\s+TABLE\b/i.test(String(rows[0]?.[1] ?? ''))) {
    throw new Error(`Grid edits are disabled: ${table.schema}.${table.table} is now a view or a temporary table on this session. Refresh the result before editing.`);
  }
}

export const canIdentifyMySqlTable = ({ schema, table }: EditTable): boolean =>
  [schema, table].every(name => /^[A-Za-z0-9_]+$/.test(name));

async function mysqlTableId(d: Driver, table: EditTable): Promise<string | undefined> {
  // InnoDB encodes some identifier bytes and stores a separate entry for each partition.
  if (!canIdentifyMySqlTable(table)) return;
  const dictionary = d.engine === 'mariadb' ? 'INNODB_SYS_TABLES' : 'INNODB_TABLES';
  const { rows } = await metadataQuery(d, `
    SELECT CAST(TABLE_ID AS CHAR) FROM information_schema.${dictionary} WHERE BINARY NAME = ?`,
    [`${table.schema}/${table.table}`]);
  const id = rows[0]?.[0];
  if (rows.length === 1 && typeof id === 'string' && /^[1-9]\d*$/.test(id)) return id;
}

async function mysqlGridColumns(d: Driver, id: string): Promise<ReadonlyMap<string, string>> {
  const dictionary = d.engine === 'mariadb' ? 'INNODB_SYS_COLUMNS' : 'INNODB_COLUMNS';
  const { rows } = await metadataQuery(d,
    `SELECT NAME, POS, MTYPE, PRTYPE, LEN FROM information_schema.${dictionary} WHERE TABLE_ID = CAST(? AS UNSIGNED)`, [id]);
  return new Map(rows.map(([name, ...signature]) => [String(name), JSON.stringify(signature)]));
}

// MySQL and MariaDB can filter metadata by privilege. Check for an explicit grant over the whole table.
async function hasTablePrivilege(d: Driver, table: EditTable, privilege: 'SELECT' | 'TRIGGER'): Promise<boolean> {
  const grants = (await metadataQuery(d, 'SHOW GRANTS')).rows.map(row => String(row[0]));
  if (grants.some(grant => /^REVOKE\b/i.test(grant))) return false; // partial revokes can restrict a global grant
  const scopes = new Set(['*.*']);
  if (!table.schema.includes('\\')) {
    for (const quote of ['`', '"']) {
      const id = (name: string) => quote + name.replaceAll(quote, quote + quote) + quote;
      scopes.add(id(table.schema) + '.*');
      scopes.add(id(table.schema) + '.' + id(table.table));
    }
    if (/^[A-Za-z0-9_$]+$/.test(table.schema)) {
      scopes.add(table.schema + '.*');
      if (/^[A-Za-z0-9_$]+$/.test(table.table)) scopes.add(table.schema + '.' + table.table);
    }
  }
  return grants.some(grant => {
    const list = /^GRANT ([A-Z_ ,]+) ON /i.exec(grant);
    if (!list || !list[1].split(',').some(p => [privilege, 'ALL PRIVILEGES'].includes(p.trim().toUpperCase()))) return false;
    return [...scopes].some(scope => grant.startsWith(scope + ' TO ', list[0].length));
  });
}

async function completeProjection(d: Driver, target: EditTarget): Promise<boolean> {
  const names = d.engine === 'postgres'
    ? strings(await metadataQuery(d,
      `SELECT a.attname FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c
         ON c.oid OPERATOR(pg_catalog.=) a.attrelid
       WHERE c.oid OPERATOR(pg_catalog.=) $1 AND c.relkind OPERATOR(pg_catalog.=) 'r'
         AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
                         WHERE i.inhparent OPERATOR(pg_catalog.=) c.oid)`, [target.tableOid]))
    : await hasTablePrivilege(d, target, 'SELECT') ? strings(await metadataQuery(d,
      `SHOW FULL COLUMNS FROM ${d.quoteId(target.schema)}.${d.quoteId(target.table)}`)) : [];
  return names.length === target.columns.length && names.every(name => target.columns.includes(name));
}

async function ensureMySqlTable(d: Driver, table: Pick<EditTarget, 'schema' | 'table' | 'pk'>, pin: boolean, proofRequired: boolean): Promise<void> {
  try {
    await ensureBaseTable(d, table);
  } catch (e) {
    throw new Error(`Grid edits are disabled: could not verify ${table.schema}.${table.table} on this session (${errorText(e)}). Refusing to run a write.`, { cause: e });
  }
  // Resolve the table through this session and hold its metadata lock in the protected transaction. This catches a
  // same-name temporary table without trusting arbitrary text in SHOW CREATE (comments can contain ENGINE=...).
  if (pin) await pinMySqlTable(d, table);
  let e: Result;
  try {
    e = await metadataQuery(d,
      `SELECT t.ENGINE, e.TRANSACTIONS
         FROM information_schema.TABLES t
         LEFT JOIN information_schema.ENGINES e ON e.ENGINE = t.ENGINE
        WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?`, [table.schema, table.table]);
  } catch (error) {
    throw new Error(`Grid edits are disabled: could not verify the storage engine for ${table.schema}.${table.table} (${errorText(error)}). Refusing to run a write.`, { cause: error });
  }
  // `TRANSACTIONS` is the server's own capability declaration; do not assume that an engine name is transactional.
  if (e.rows.length !== 1 || String(e.rows[0]?.[1]).toUpperCase() !== 'YES') {
    const engine = e.rows[0]?.[0] == null ? 'unknown' : String(e.rows[0][0]);
    throw new Error(`Grid edits are disabled: ${table.schema}.${table.table} uses non-transactional engine ${engine}. Convert it to a transactional engine before editing.`);
  }
  // Keys are matched by their displayed text: a byte that utf8mb4 results cannot represent shows as `?`, like a real `?`.
  const charsets = await metadataQuery(d, 'SELECT COLUMN_NAME, CHARACTER_SET_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
    [table.schema, table.table]);
  const lossy = charsets.rows.find(([name, charset]) => table.pk.includes(String(name)) && charset != null &&
    !/^(utf8mb4|utf8mb3|utf8|latin1|ucs2|utf16|utf16le|utf32)$/i.test(String(charset)));
  if (lossy) throw new Error(`Read only: primary key column ${lossy[0]} uses character set ${lossy[1]}, which can show two keys the same. Use the SQL editor.`);
  let triggers: Result;
  try {
    triggers = await metadataQuery(d,
      'SELECT trigger_name FROM information_schema.triggers WHERE event_object_schema = ? AND event_object_table = ? LIMIT 1',
      [table.schema, table.table]);
  } catch (error) {
    throw new Error(`Grid edits are disabled: could not verify triggers for ${table.schema}.${table.table} (${errorText(error)}). Refusing to run a write.`, { cause: error });
  }
  if (triggers.rows.length) {
    throw new Error(`Grid edits are disabled: ${table.schema}.${table.table} has triggers whose side effects cannot be proven transactional. Use an explicit SQL transaction instead.`);
  }
  if (proofRequired && !await hasTablePrivilege(d, table, 'TRIGGER')) {
    throw new Error(`Read only: the login's grants do not establish trigger visibility for ${table.schema}.${table.table}. Use the SQL editor to review this grid write.`);
  }
}

async function rollbackEditScope(d: Driver, savepoint?: string): Promise<boolean> {
  try {
    const result = await d.query(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}`
      : d.engine === 'postgres' ? 'ROLLBACK' : 'ROLLBACK AND NO CHAIN NO RELEASE');
    // MySQL reports an incomplete rollback as an OK packet with a warning.
    if (result.warnings) return false;
    if (savepoint) await d.query(`RELEASE SAVEPOINT ${savepoint}`);
    return true;
  } catch { return false; }
}

/**
 * Apply edits on the caller's session. An idle session gets an extension-owned transaction; an existing user
 * transaction gets a private savepoint. MySQL can still roll back the entire transaction on a deadlock.
 * The result's table is checked again inside the protected scope, including for insert-only batches.
 */
export async function applyEdits(
  d: Driver, edits: Edit[], stopped: () => boolean = () => false, target: EditTarget, production = false, verify?: () => void,
  verifyDatabase?: () => Promise<void>,
): Promise<'committed' | 'pending'> {
  if (!edits.length) return 'committed';
  const pendingNotice = transactionRollbackNotice(d);
  if (pendingNotice) throw new Error(pendingNotice);
  const mysql = d.engine !== 'postgres';
  const mysqlProof = production || target.mysqlGridProof === true;
  const deleting = edits.some(edit => edit.delete);
  if (deleting && !target.canDelete) throw new Error(incompleteDeleteProjection);
  if (mysql && mysqlProof && (!target.mysqlTableId || !target.mysqlSchemaProbe || !target.mysqlColumnSignatures)) throw new Error(unverifiedMySqlTable);
  const stop = () => { if (stopped()) throw new Error('Stopped: all changes were rolled back.'); };
  const trimFraction = (v: unknown) => typeof v === 'string' ? v.replace(/\.(\d*?)0*$/, (_, digits) => digits && '.' + digits) : v;
  const compared = (row: unknown[]) => JSON.stringify(row
    .map((v, i) => target.fraction?.[i] ? trimFraction(v) : v));
  stop();

  const status = await d.transactionStatus();
  stop();
  if (status === 'failed') throw new Error('Grid edits are disabled: the retained session is in a failed transaction. Roll it back before applying edits.');

  const savepoint = status === 'active' ? `db_client_grid_${randomUUID().replaceAll('-', '')}` : undefined;
  // With autocommit off, MySQL starts the caller's implicit transaction at the first table access.
  let started = false;
  let finalizing = false;
  let result: Result;
  try {
    if (mysql) {
      // BEGIN releases LOCK TABLES, so the idle-session preflight must remain outside it. A savepoint does not
      // release those locks, but the alias check still prevents applying through a retained lock list.
      if (!savepoint) await ensureBaseTable(d, target);
      await ensureNoTableLocks(d, target);
    }
    await d.query(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN');
    started = true;
    if (!mysql && !await currentCatalogSnapshot(d)) {
      throw new Error('Grid edits cannot verify the current PostgreSQL table inheritance in this transaction snapshot. Use the SQL editor or apply the changes in a read-committed transaction.');
    }
    await verifyDatabase?.();
    await ensureWritable(d, target);
    if (mysql) {
      // Table resolution and pinning happen after BEGIN/SAVEPOINT, so a view can never execute outside the protected scope.
      await ensureMySqlTable(d, target, true, mysqlProof);
      if (target.mysqlTableId) {
        const changed = () => new Error(`The table ${target.schema}.${target.table} changed since the query ran or its columns could not be verified. Refresh the result before editing.`);
        if ((await mysqlTableId(d, target)) !== target.mysqlTableId) throw changed();
        const columns = await mysqlGridColumns(d, target.mysqlTableId);
        if (target.mysqlColumnSignatures?.length !== target.columns.length ||
            target.columns.some((name, i) => columns.get(name) !== target.mysqlColumnSignatures![i]) ||
            !target.mysqlSchemaProbe || !await d.verifyResultTable?.(target.mysqlSchemaProbe)) throw changed();
      }
      if (deleting && !await completeProjection(d, target)) {
        throw new Error(`The columns of ${target.schema}.${target.table} could not be verified. Refresh the result before deleting rows.`);
      }
    } else await ensurePostgresTable(d, target, deleting);
    await ensurePrimaryKey(d, target);

    for (const e of edits) {
      stop();
      if (e.check) {
        // Same driver conversions on both reads, so equal rows serialise identically. Values are always bound.
        const { rows } = await boundQuery(d, lockCheckSql(d, e.check.sql), e.check.params);
        if (rows.length !== 1 || compared(rows[0]) !== compared(e.check.row)) {
          throw new Error(`Rolled back: the row no longer matches the result grid. It changed since it was read, or its cells come from different rows (e.g. a self-join). Run the query again before editing.\n${e.sql}`);
        }
      }
      stop();
      verify?.();
      const { affected, warnings } = await boundQuery(d, e.sql, e.params);
      // A non-strict MySQL/MariaDB session stores a truncated or converted value and only reports a warning.
      // PostgreSQL reports conversion problems as errors; its warnings come from RAISE WARNING in server code.
      if (warnings && d.engine !== 'postgres') throw new Error(`Rolled back: the server reported ${warnings} warning(s), so a value would have been truncated or converted to fit its column.\n${e.sql}`);
      // The WHERE is a full primary key, so anything but 1 means the row vanished or its key changed.
      if (affected !== 1) throw new Error(`Rolled back: expected 1 row but ${affected ?? 0} were affected by\n${e.sql}`);
    }
    stop();
    verify?.();
    finalizing = true;
    result = await d.query(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : mysql ? 'COMMIT AND NO CHAIN NO RELEASE' : 'COMMIT');
  } catch (e) {
    const notice = savepoint && mysqlRollbackNotice(d, e);
    if (notice === deadlockRollback) {
      recordStatementRollback(d, e);
      throw new UserTransactionRolledBackError(e);
    }
    if (!started && !notice) throw e;
    if (finalizing && !serverError(e)) throw new CommitOutcomeUnknownError(e);
    if (!started || !await rollbackEditScope(d, savepoint)) {
      if (notice === timeoutRollback) {
        recordStatementRollback(d, e);
        throw new UserTransactionRolledBackError(e, true);
      }
      throw new CommitOutcomeUnknownError(e, 'The server could not confirm a complete rollback. Check the table and transaction before retrying.');
    }
    throw e;
  }
  if (result.command === 'ROLLBACK') throw new Error('The server rolled back the grid changes at COMMIT.');
  return savepoint ? 'pending' : 'committed';
}
