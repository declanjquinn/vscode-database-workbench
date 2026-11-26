// `npm run test:db` provisions fresh fixtures and a per-run marker credential;
// source a printed test.env first to run against a long-lived project. Ports
// are never guessed or probed, and an environment without the marker fails
// closed before customer rows are reset.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { open, schemas, tables, columns, columnNames, tableNames, primaryKey, editTarget, applyEdits, binaryColumns, CommitOutcomeUnknownError,
  UserTransactionRolledBackError, acknowledgeRollback, transactionRollbackNotice, recordStatementRollback } from './drivers.ts';
import { cancelPostgres, postgresOptions } from './postgres-connection.ts';
import { readCa } from './private-ca.ts';
import type { ConnConfig, Driver } from './drivers.ts';
import { buildEdits, editableRelation } from './sql.ts';
import type { Changes, EditTarget } from './sql.ts';

type TestConfig = ConnConfig & { schema: string; sleep: string; password: string };
const env = (name: string, fallback = '') => process.env[name] ?? fallback;
const requiredPort = (name: string) => {
  const value = env(name);
  if (!value) return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a TCP port, got ${value}`);
  return port;
};
const rootPassword = env('DBCLIENT_TEST_ROOT_PASSWORD', '');
const mysqlCa = env('DBCLIENT_TEST_MYSQL_CA');
const pgCa = env('DBCLIENT_TEST_POSTGRES_CA');
const wrongPgCa = env('DBCLIENT_TEST_WRONG_POSTGRES_CA');
const writerPassword = env('DBCLIENT_TEST_WRITER_PASSWORD');
const readonlyPassword = env('DBCLIENT_TEST_READONLY_PASSWORD');
const markerUser = env('DBCLIENT_TEST_MARKER_USER');
const markerPassword = env('DBCLIENT_TEST_MARKER_PASSWORD');
const configs: TestConfig[] = ([
  { id: 'm', name: 'mysql', engine: 'mysql', production: false, host: mysqlCa ? 'localhost' : '127.0.0.1', port: requiredPort('DBCLIENT_TEST_MYSQL_PORT')!,
    user: 'root', schema: 'shop', sleep: 'SELECT SLEEP(20)', password: rootPassword,
    ssl: Boolean(mysqlCa), ca: mysqlCa || undefined, caFingerprint: mysqlCa ? (await readCa(mysqlCa)).fingerprint : undefined },
  { id: 'ma', name: 'mariadb', engine: 'mariadb', production: false, host: '127.0.0.1', port: requiredPort('DBCLIENT_TEST_MARIADB_PORT')!, user: 'root', schema: 'shop', sleep: 'SELECT SLEEP(20)', password: rootPassword },
  { id: 'p', name: 'postgres', engine: 'postgres', production: false, host: '127.0.0.1', port: requiredPort('DBCLIENT_TEST_POSTGRES_PORT')!,
    user: 'postgres', database: 'shop', schema: 'public', sleep: 'SELECT pg_sleep(20)', password: rootPassword,
    ssl: Boolean(pgCa), ca: pgCa || undefined, caFingerprint: pgCa ? (await readCa(pgCa)).fingerprint : undefined },
] as TestConfig[]).filter(cfg => Number.isInteger(cfg.port));

if (!configs.length) throw new Error('No database endpoints were configured. Start disposable integration fixtures first.');
if (!/^dbm_[a-f0-9]{24}$/.test(markerUser) || !/^[a-f0-9]{64}$/.test(markerPassword)) {
  throw new Error('The generated fixture marker credentials are missing or invalid. Start disposable integration fixtures first.');
}
// Complete every endpoint check before registering a test that could open a privileged connection.
await Promise.all(configs.map(async cfg => {
  const marker = await open({ ...cfg, user: markerUser }, markerPassword);
  try { await marker.query('SELECT 1'); }
  finally { await marker.close(); }
}));
const none: Changes = { updates: {}, inserts: [], deletes: [] };

test('metadata lists use bounded retention for both drivers and reject truncation', async () => {
  for (const engine of ['mysql', 'postgres'] as const) {
    const calls: { sql: string; maxRows?: number; maxBytes?: number }[] = [];
    const d = {
      engine, hidden: /^$/, typeExpr: 'data_type', collationExpr: 'NULL',
      ph: (i: number) => engine === 'postgres' ? '$' + i : '?',
      query: async (sql: string, _params?: unknown[], _onFetch?: () => void, maxRows?: number, _single?: boolean, maxBytes?: number) => {
        calls.push({ sql, maxRows, maxBytes });
        return { fields: [], raw: [], rows: [] };
      },
    } as unknown as Driver;
    await schemas(d);
    await tables(d, 'shop');
    await columns(d, 'shop', 'customer');
    await columnNames(d, engine, 'shop', 'customer');
    await tableNames(d, engine, 'shop');
    await primaryKey(d, 'shop', 'customer');
    assert.ok(calls.length > 0);
    assert.ok(calls.every(call => call.maxRows === 10_000 && call.maxBytes === 2 * 1024 * 1024));

    const overflow = { ...d, query: async () => ({ fields: [], raw: [], rows: [], truncated: true }) } as Driver;
    await assert.rejects(schemas(overflow), /Metadata result exceeded/i);
  }
});

test('a full InnoDB lock table or a MariaDB snapshot conflict, like a deadlock, gates the next statement', () => {
  for (const errno of [1206, 1020]) {
    const session = { engine: 'mysql' } as Driver;
    assert.match(recordStatementRollback(session, Object.assign(new Error('rolled back'), { errno })) ?? '', /entire .* transaction/);
    assert.ok(acknowledgeRollback(session));
  }
});

for (const cfg of configs) {
  const e = cfg.engine;
  let d: Driver;
  const connect = () => open(cfg, cfg.password);
  const status = async (c: Driver) => {
    if (!c.transactionStatus) throw new Error('test driver has no transaction status support');
    return c.transactionStatus();
  };
  const role = async (user: string, password: string) => {
    const c = await open({ ...cfg, user }, password);
    await c.setSchema(cfg.schema);
    return c;
  };
  const target = async (sql: string) => editTarget(d, (await d.query(sql)).raw);
  const names = async () => (await d.query('SELECT name FROM customer ORDER BY id')).rows.map(r => r[0]);
  after(() => d?.close());

  test(`${e}: connect, default schema`, async () => {
    d = await connect();
    await d.setSchema(cfg.schema);
    assert.equal(await d.currentSchema(), cfg.schema);
    // later tests edit customer; reset it so the suite can be re-run
    await d.query('DELETE FROM customer');
    await d.query("INSERT INTO customer VALUES (1, 'Ada', NULL), (2, 'Grace', 'vip'), (3, 'Linus', NULL)");
  });

  test(`${e}: fetching starts once for buffered rows`, async () => {
    let starts = 0;
    const onFetch = () => { starts++; };
    const sql = `SELECT id, name, note FROM customer WHERE id > ${d.ph(1)} ORDER BY id`;
    const normal = await d.query(sql, [0]);
    const timed = await d.query(sql, [0], onFetch);
    assert.deepEqual(timed.fields, normal.fields);
    assert.deepEqual(timed.rows, normal.rows);
    assert.equal(timed.raw.length, normal.raw.length);
    assert.equal(starts, 1);
    assert.deepEqual((await d.query(sql, [99], onFetch)).rows, []);
    assert.equal((await d.query('UPDATE customer SET name = name WHERE id = 99', undefined, onFetch)).affected, 0);
    await assert.rejects(d.query('SELECT * FROM does_not_exist', undefined, onFetch));
    assert.equal(starts, 1);
  });

  test(`${e}: schemas, tables, views, columns`, async () => {
    const s = await schemas(d);
    assert.ok(s.includes(cfg.schema));
    assert.ok(!s.includes('information_schema'));
    assert.deepEqual(await tables(d, cfg.schema), [
      { name: 'big_orders', view: true }, { name: 'customer', view: false }, { name: 'myisam_fixture', view: false },
      { name: 'nopk', view: false }, { name: 'orders', view: false },
    ]);
    const cols = await columns(d, cfg.schema, 'customer');
    for (const schema of [cfg.schema, undefined]) {
      assert.deepEqual(await tableNames(d, cfg.engine, schema), ['big_orders', 'customer', 'myisam_fixture', 'nopk', 'orders']);
      assert.deepEqual(await columnNames(d, cfg.engine, schema, 'customer'), ['id', 'name', 'note']);
      assert.deepEqual(await columnNames(d, cfg.engine, schema, "customer'"), []);
    }
    assert.deepEqual(cols.map(c => [c.name, c.pk]), [['id', true], ['name', false], ['note', false]]);
    assert.match(cols[1].type, /char.*\(255\)/);
    assert.equal(cols[0].collation, null);
    if (e === 'postgres') assert.equal(cols[1].collation, 'default');
    else assert.ok(cols[1].collation);
  });

  test(`${e}: table indexes, foreign keys, and triggers`, async () => {
    const q = d.quoteId.bind(d);
    const table = `metadata_${randomUUID().replaceAll('-', '')}`;
    const fixture = `${q(cfg.schema)}.${q(table)}`;
    const index = `${table}_idx`;
    const foreignKey = `${table}_fk`;
    const defaultForeignKey = `${table}_fk_default`;
    const trigger = `${table}_trigger`;
    const fn = `${q(cfg.schema)}.${q(`${table}_fn`)}`;
    const noteType = e === 'postgres' ? 'TEXT COLLATE "C"' : 'TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

    await d.query(`CREATE TABLE ${fixture} (id INT PRIMARY KEY, customer_id INT NOT NULL, customer_id_default INT NOT NULL, note ${noteType})`);
    try {
      const cols = await columns(d, cfg.schema, table);
      assert.equal(cols.find(c => c.name === 'note')?.collation, e === 'postgres' ? 'C' : 'utf8mb4_bin');
      assert.deepEqual(await d.tableObjects(cfg.schema, table, 'triggers'), []);
      await d.query(`CREATE INDEX ${q(index)} ON ${fixture} (customer_id, id)`);
      await d.query(`ALTER TABLE ${fixture} ADD CONSTRAINT ${q(foreignKey)} FOREIGN KEY (customer_id) REFERENCES ${q(cfg.schema)}.customer (id) ON UPDATE CASCADE ON DELETE RESTRICT`);
      if (e === 'postgres') {
        await d.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.note := COALESCE(NEW.note, '');
  RETURN NEW;
END;
$$`);
        await d.query(`CREATE TRIGGER ${q(trigger)} BEFORE INSERT OR UPDATE ON ${fixture} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      } else {
        await d.query(`CREATE TRIGGER ${q(trigger)} BEFORE INSERT ON ${fixture}
FOR EACH ROW
BEGIN
  SET NEW.note = COALESCE(NEW.note, '');
  SET NEW.note = CONCAT(NEW.note, '!');
END`);
      }

      const primary = e === 'postgres' ? `${table}_pkey` : 'PRIMARY';
      assert.deepEqual((await d.tableObjects(cfg.schema, table, 'indexes')).sort(), [primary, index].sort());
      await d.query(`ALTER TABLE ${fixture} ADD CONSTRAINT ${q(defaultForeignKey)} FOREIGN KEY (customer_id_default) REFERENCES ${q(cfg.schema)}.customer (id)`);
      assert.deepEqual((await d.tableObjects(cfg.schema, table, 'foreignKeys')).sort(), [defaultForeignKey, foreignKey].sort());
      assert.deepEqual(await d.tableObjects(cfg.schema, table, 'triggers'), [trigger]);
      assert.deepEqual(await d.tableObjectDetails(cfg.schema, table, 'indexes', index), [
        { label: 'Type', value: 'BTREE' },
        { label: 'Unique', value: 'No' },
        ...(e === 'mysql' ? [{ label: 'Visible', value: 'Yes' }] : e === 'mariadb' ? [{ label: 'Ignored', value: 'No' }] : []),
        { label: 'Columns', value: 'customer_id, id' },
      ]);
      assert.deepEqual(await d.tableObjectDetails(cfg.schema, table, 'foreignKeys', foreignKey), [
        { label: 'Target', value: 'customer (customer_id → id)' },
        { label: 'On Update', value: 'CASCADE' },
        { label: 'On Delete', value: 'RESTRICT' },
      ]);
      assert.deepEqual(await d.tableObjectDetails(cfg.schema, table, 'foreignKeys', defaultForeignKey), [
        { label: 'Target', value: 'customer (customer_id_default → id)' },
        { label: 'On Update', value: e === 'postgres' ? 'NO ACTION' : 'RESTRICT' },
        { label: 'On Delete', value: e === 'postgres' ? 'NO ACTION' : 'RESTRICT' },
      ]);
      const triggerDetails = await d.tableObjectDetails(cfg.schema, table, 'triggers', trigger);
      assert.deepEqual(triggerDetails.slice(0, 2), [
        { label: 'Event', value: e === 'postgres' ? 'INSERT, UPDATE' : 'INSERT' },
        { label: 'Timing', value: 'BEFORE' },
      ]);
      const triggerSource = triggerDetails[2];
      assert.equal(triggerSource.label, e === 'postgres' ? 'Function Definition' : 'SQL');
      assert.equal((triggerSource as { code?: boolean }).code, true);
      assert.match(triggerSource.value, e === 'postgres'
        ? /\n  NEW\.note := COALESCE\(NEW\.note, ''\);\n  RETURN NEW;/
        : /\n  SET NEW\.note = COALESCE\(NEW\.note, ''\);\n  SET NEW\.note = CONCAT\(NEW\.note, '!'\);/);
      assert.deepEqual(await d.tableObjectDetails(cfg.schema, table, 'indexes', `${table}_missing`), []);
      assert.deepEqual(await d.tableObjectDetails(cfg.schema, table, 'foreignKeys', `${table}_missing`), []);
      assert.deepEqual(await d.tableObjectDetails(cfg.schema, table, 'triggers', `${table}_missing`), []);
    } finally {
      await d.query(`DROP TABLE ${fixture}`);
      if (e === 'postgres') await d.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
  });

  test(`${e}: duplicate column names survive, values stay as text`, async () => {
    const r = await d.query('SELECT * FROM customer c JOIN orders o ON o.customer_id = c.id ORDER BY c.id');
    assert.deepEqual(r.fields, ['id', 'name', 'note', 'id', 'customer_id', 'total', 'created_at']);
    assert.deepEqual(r.rows[1], [2, 'Grace', 'vip', 2, 2, '250.50', '2025-01-02 11:00:00'].map((v, i) => (e === 'postgres' && typeof v === 'number' ? String(v) : v)));
    assert.equal(r.rows[0][2], null);
    if (e === 'mysql') {
      const json = await d.query(`SELECT CAST('{"id": 12345678901234567890}' AS JSON)`);
      assert.equal(json.rows[0][0], '{"id": 12345678901234567890}'); // not rounded by JSON.parse
    }
  });

  test(`${e}: which results are editable`, async () => {
    const result = await d.query('SELECT * FROM customer');
    assert.deepEqual(await editTarget(d, result.raw), {
      schema: cfg.schema, table: 'customer', columns: ['id', 'name', 'note'], pk: ['id'], canDelete: true,
      ...(e === 'postgres' ? { tableOid: (result.raw[0] as { tableID: number }).tableID, columnIds: [1, 2, 3] } : {}),
    });
    assert.deepEqual(((await target('SELECT name AS n, id FROM customer')) as EditTarget).columns, ['name', 'id']);
    assert.match((await target('SELECT name FROM customer')) as string, /does not include the primary key/);
    assert.match((await target('SELECT * FROM nopk')) as string, /no primary key/);
    assert.match((await target('SELECT * FROM customer c JOIN orders o ON o.customer_id = c.id')) as string, /single table/);
    assert.match((await target('SELECT id, upper(name) FROM customer')) as string, /single table/);
  });

  test(`${e}: deletes require a complete row both when read and when applied`, async () => {
    const peer = await connect();
    const table = d.quoteId(cfg.schema) + '.' + d.quoteId('grid_delete_' + randomUUID().replaceAll('-', ''));
    try {
      await d.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, status VARCHAR(16))`);
      await d.query(`INSERT INTO ${table} VALUES (1, 'draft')`);
      const drafts = await d.query(`SELECT id FROM ${table} WHERE status = 'draft'`);
      const partial = await editTarget(d, drafts.raw);
      if (typeof partial === 'string') throw new Error(partial);
      await peer.query(`UPDATE ${table} SET status = 'active' WHERE id = 1`);
      const remove = { ...none, deletes: [0] };
      assert.ok(!partial.canDelete);
      assert.throws(() => buildEdits(partial, drafts.rows, remove, d.quoteId.bind(d), d.ph.bind(d)), /delet/i);

      const rows = await d.query(`SELECT * FROM ${table}`);
      const full = await editTarget(d, rows.raw);
      if (typeof full === 'string') throw new Error(full);
      const edits = buildEdits(full, rows.rows, remove, d.quoteId.bind(d), d.ph.bind(d));
      await peer.query(`ALTER TABLE ${table} ADD COLUMN reviewed INT DEFAULT 1`);
      await assert.rejects(applyEdits(d, edits, undefined, full), /column|chang|delet|refresh/i);
      assert.deepEqual((await peer.query(`SELECT status, reviewed FROM ${table}`)).rows.map(row => row.map(String)), [['active', '1']]);
    } finally {
      await peer.close();
      await d.query(`DROP TABLE IF EXISTS ${table}`);
    }
  });

  test(`${e}: equal values in a self-join do not establish an edit target`, async () => {
    const sql = 'SELECT a.id, b.note FROM customer a JOIN customer b ON a.id = 1 AND b.id = 3';
    const result = await d.query(sql);
    assert.deepEqual(result.rows, (await d.query('SELECT id, note FROM customer WHERE id = 1')).rows);
    assert.equal((await d.source(result.raw))?.table, 'customer');
    assert.equal(editableRelation(sql, e), undefined);
  });

  test(`${e}: apply update + insert + delete, including a no-op update`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const edits = buildEdits(t, r.rows, {
      updates: { 0: { 1: 'Ada L', 2: 'first' }, 1: { 1: 'Grace' } }, // row 1: same value, must still count as 1 row
      inserts: [{ 0: '4', 1: "O'Brien" }],
      deletes: [2],
    }, d.quoteId.bind(d), d.ph.bind(d));
    await applyEdits(d, edits, undefined, t);
    assert.deepEqual(await names(), ['Ada L', 'Grace', "O'Brien"]);
  });

  test(`${e}: a stale row rolls the whole batch back`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const stale = [...r.rows, [999, 'ghost', null]];
    const edits = buildEdits(t, stale, { ...none, updates: { 0: { 1: 'CHANGED' }, 3: { 1: 'nobody' } } }, d.quoteId.bind(d), d.ph.bind(d));
    await assert.rejects(applyEdits(d, edits, undefined, t), /Rolled back/);
    assert.deepEqual(await names(), ['Ada L', 'Grace', "O'Brien"]);
  });

  test(`${e}: a self-join edit never lands on the wrong row`, async () => {
    // The grid shows a.id = 1 next to b.name = 'Grace' (row 2); writing by id alone would rename row 1.
    const r = await d.query('SELECT a.id, b.name FROM customer a JOIN customer b ON b.id = a.id + 1 ORDER BY a.id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'WRONG ROW' } } }, d.quoteId.bind(d), d.ph.bind(d));
    await assert.rejects(applyEdits(d, edits, undefined, t), /no longer matches/);
    assert.deepEqual(await names(), ['Ada L', 'Grace', "O'Brien"]);
  });

  test(`${e}: a change made elsewhere after the SELECT is not overwritten`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    await d.query("UPDATE customer SET note = 'set by someone else' WHERE id = 1");
    const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'mine' } } }, d.quoteId.bind(d), d.ph.bind(d));
    await assert.rejects(applyEdits(d, edits, undefined, t), /no longer matches/);
    assert.equal((await d.query('SELECT note FROM customer WHERE id = 1')).rows[0][0], 'set by someone else');
  });

  test(`${e}: Apply refuses a session character set that would convert edited text`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'é' } } }, d.quoteId.bind(d), d.ph.bind(d));
    // A lossy result character set would also make a displayed key match a different row.
    for (const set of e === 'postgres' ? ["SET client_encoding TO 'LATIN1'"] : ['SET NAMES latin1', 'SET character_set_results = latin1']) {
      await d.query(set);
      try { await assert.rejects(applyEdits(d, edits, undefined, t), /character set is not UTF-8/); }
      finally { await d.query(e === 'postgres' ? "SET client_encoding TO 'UTF8'" : 'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci'); }
    }
    assert.equal((await d.query('SELECT note FROM customer WHERE id = 1')).rows[0][0], r.rows[0][r.fields.indexOf('note')]);
  });

  if (e !== 'postgres') test(`${e}: a temporary table cannot hide the session's LOCK TABLES locks from Apply`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'hidden' } } }, d.quoteId.bind(d), d.ph.bind(d));
    await d.query('CREATE TEMPORARY TABLE customer (id INT PRIMARY KEY, name VARCHAR(255) NOT NULL, note TEXT)');
    await d.query('LOCK TABLES orders READ');
    try {
      await assert.rejects(applyEdits(d, edits, undefined, t), /view or a temporary table/);
      await assert.rejects(d.query('UPDATE orders SET total = total WHERE id = 0'), /READ lock/);
    } finally {
      await d.query('UNLOCK TABLES');
      await d.query('DROP TEMPORARY TABLE customer');
    }
  });

  if (e !== 'postgres') test(`${e}: a table swapped for a view runs none of the view's code before Apply refuses`, async () => {
    const db = d.quoteId('editor_swap_' + randomUUID().replaceAll('-', ''));
    const user = await connect();
    try {
      await d.query(`CREATE DATABASE ${db}`);
      await d.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB`);
      await d.query(`INSERT INTO ${db}.t VALUES (1, 'a')`);
      await d.query(`CREATE TABLE ${db}.hits (n INT) ENGINE=InnoDB`);
      const r = await user.query(`SELECT * FROM ${db}.t`);
      const t = (await editTarget(d, r.raw)) as EditTarget;
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'b' } } }, user.quoteId.bind(user), user.ph.bind(user));
      await d.query(`RENAME TABLE ${db}.t TO ${db}.t_old`);
      await d.query(`CREATE FUNCTION ${db}.f() RETURNS INT DETERMINISTIC SQL SECURITY INVOKER BEGIN INSERT INTO ${db}.hits VALUES (1); RETURN 1; END`);
      await d.query(`CREATE SQL SECURITY INVOKER VIEW ${db}.t AS SELECT ${db}.f() AS id, CAST('a' AS CHAR(10)) AS v`);
      await assert.rejects(applyEdits(user, edits, undefined, t), /view or a temporary table/);
      assert.equal(Number((await d.query(`SELECT COUNT(*) FROM ${db}.hits`)).rows[0][0]), 0);
    } finally {
      await d.query(`DROP DATABASE IF EXISTS ${db}`);
      await user.close();
    }
  });

  if (e !== 'postgres') test(`${e}: Apply keeps the session's LOCK TABLES locks`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'unlocked' } } }, d.quoteId.bind(d), d.ph.bind(d));
    for (const locks of ['customer READ', 'customer READ, customer AS db_client_unlocked READ']) {
      await d.query(`LOCK TABLES ${locks}`);
      try {
        await assert.rejects(applyEdits(d, edits, undefined, t), /LOCK TABLES/);
        // Still locked: the session cannot write a table it locked for reading.
        await assert.rejects(d.query("UPDATE customer SET note = 'x' WHERE id = 1"), /READ lock/);
      } finally { await d.query('UNLOCK TABLES'); }
    }
  });

  test(`${e}: Stop rolls back edits, including ones waiting on a locked row`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'blocked' } } }, d.quoteId.bind(d), d.ph.bind(d));
    await assert.rejects(applyEdits(d, edits, () => true, t), /Stopped/);

    const holder = await connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT * FROM ${d.quoteId(cfg.schema)}.customer WHERE id = 1 FOR UPDATE`);
    const editor = await connect();
    const t0 = Date.now();
    const applying = applyEdits(editor, edits, undefined, t).then(() => 'applied', err => String(err));
    await new Promise(r => setTimeout(r, 300));
    await editor.cancel();
    assert.notEqual(await applying, 'applied');
    assert.ok(Date.now() - t0 < 5000, 'Stop should end the lock wait');
    await holder.query('ROLLBACK');
    await holder.close();
    await editor.close();
    assert.deepEqual((await d.query('SELECT note FROM customer WHERE id = 1')).rows[0], [r.rows[0][2]]);
  });

  if (e !== 'postgres') test(`${e}: Stop kills a running write through a verified helper and keeps the session`, async () => {
    let lost = false;
    const victim = await open(cfg, cfg.password, () => { lost = true; });
    let helper: Driver | undefined;
    try {
      helper = await open(cfg, cfg.password);
      await victim.setSchema(cfg.schema);
      await victim.query('CREATE TEMPORARY TABLE stop_probe (id INT PRIMARY KEY, v INT NOT NULL) ENGINE=InnoDB');
      await victim.query('INSERT INTO stop_probe VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)');
      // Closing the socket instead would let this autocommit write run for five seconds and commit every row.
      const running = victim.query('UPDATE stop_probe SET v = 1 WHERE SLEEP(1) = 0').then(() => 'finished', error => String(error));
      await new Promise(r => setTimeout(r, 300));
      assert.equal(await victim.cancel(async () => helper!), undefined);
      assert.match(await running, /interrupted/i);
      assert.equal(lost, false);
      assert.equal(Number((await victim.query('SELECT COUNT(*) FROM stop_probe WHERE v = 1')).rows[0][0]), 0);
    } finally {
      await Promise.all([victim.close(), helper?.close()]);
    }
  });

  if (e !== 'postgres') test(`${e}: a grid edit after a column type change stores the typed text`, async () => {
    const table = d.quoteId('editor_retype_' + randomUUID().replaceAll('-', ''));
    await d.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, zip INT) ENGINE=InnoDB`);
    try {
      await d.query(`INSERT INTO ${table} VALUES (1, 1)`);
      const edit = async (value: string) => {
        const r = await d.query(`SELECT * FROM ${table}`);
        const t = (await editTarget(d, r.raw)) as EditTarget;
        await applyEdits(d, buildEdits(t, r.rows, { ...none, updates: { 0: { 1: value } } }, d.quoteId.bind(d), d.ph.bind(d)), undefined, t);
      };
      await edit('2');
      await d.query(`ALTER TABLE ${table} MODIFY zip VARCHAR(10)`);
      await edit('02134');
      assert.equal((await d.query(`SELECT zip FROM ${table}`)).rows[0][0], '02134');
    } finally {
      await d.query(`DROP TABLE ${table}`);
    }
  });

  if (e !== 'postgres') test(`${e}: a TIMESTAMP key is edited only in a time zone without daylight saving`, async () => {
    const table = d.quoteId('editor_fold_' + randomUUID().replaceAll('-', ''));
    await d.query(`CREATE TABLE ${table} (ts TIMESTAMP PRIMARY KEY, status VARCHAR(10)) ENGINE=InnoDB`);
    try {
      await d.query("SET time_zone = '+00:00'");
      await d.query(`INSERT INTO ${table} VALUES ('2024-11-03 05:30:00', 'pending'), ('2024-11-03 06:30:00', 'pending')`);
      await d.query("SET time_zone = 'America/New_York'");
      const r = await d.query(`SELECT * FROM ${table} ORDER BY ts`);
      const t = (await editTarget(d, r.raw)) as EditTarget;
      const edits = buildEdits(t, r.rows, { ...none, updates: { 1: { 1: 'second' } } }, d.quoteId.bind(d), d.ph.bind(d));
      await assert.rejects(applyEdits(d, edits, undefined, t), /daylight-saving fold/);
    } finally {
      await d.query("SET time_zone = 'SYSTEM'");
      await d.query(`DROP TABLE ${table}`);
    }
  });

  if (e !== 'postgres') test(`${e}: an UPDATE reports the rows it changed as well as the rows it matched`, async () => {
    const r = await d.query('UPDATE customer SET name = name WHERE id = 1');
    assert.equal(r.affected, 1);
    assert.equal(r.changed, 0);
  });

  if (e === 'postgres') test(`${e}: COPY FROM STDIN fails on the extended protocol without wedging the session`, async () => {
    await assert.rejects(d.query('COPY customer FROM STDIN', undefined, undefined, Infinity, true));
    const wedged = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The session is wedged.')), 5_000));
    assert.deepEqual(await Promise.race([d.query('SELECT 1').then(r => r.rows), wedged]), [['1']]);
  });

  if (e === 'postgres') test(`${e}: a WARNING notice reaches the result`, async () => {
    const r = await d.query('COMMIT', undefined, undefined, Infinity, true);
    assert.equal(r.warnings, 1);
    assert.match(r.warning ?? '', /no transaction in progress/);
  });

  if (e === 'postgres') test(`${e}: a floating-point primary key keeps the grid read-only`, async () => {
    const table = d.quoteId('editor_float_' + randomUUID().replaceAll('-', ''));
    await d.query(`CREATE TABLE ${table} (k float8 PRIMARY KEY, v text)`);
    try {
      await d.query(`INSERT INTO ${table} VALUES (0.3, 'a')`);
      assert.match(String(await editTarget(d, (await d.query(`SELECT * FROM ${table}`)).raw)), /floating-point primary key/);
    } finally {
      await d.query(`DROP TABLE ${table}`);
    }
  });

  if (e === 'postgres') test(`${e}: Apply refuses session settings that can show two different keys the same`, async () => {
    const r = await d.query('SELECT * FROM customer ORDER BY id');
    const t = (await editTarget(d, r.raw)) as EditTarget;
    const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'x' } } }, d.quoteId.bind(d), d.ph.bind(d));
    for (const [set, reset] of [['SET extra_float_digits = 0', 'RESET extra_float_digits'], ["SET DateStyle = 'SQL, MDY'", 'RESET DateStyle']]) {
      await d.query(set);
      try { await assert.rejects(applyEdits(d, edits, undefined, t), /show two different keys the same/); }
      finally { await d.query(reset); }
    }
  });

  if (e === 'postgres') test(`${e}: a WARNING raised by a trigger does not roll back a grid edit`, async () => {
    const table = d.quoteId('editor_warn_' + randomUUID().replaceAll('-', '')), fn = d.quoteId('warn_' + randomUUID().replaceAll('-', ''));
    await d.query(`CREATE TABLE ${table} (id int PRIMARY KEY, name text)`);
    await d.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE WARNING 'name is deprecated'; RETURN NEW; END $$`);
    await d.query(`CREATE TRIGGER warns BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      await d.query(`INSERT INTO ${table} VALUES (1, 'Ada')`);
      const r = await d.query(`SELECT * FROM ${table}`);
      const t = (await editTarget(d, r.raw)) as EditTarget;
      await applyEdits(d, buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'Grace' } } }, d.quoteId.bind(d), d.ph.bind(d)), undefined, t);
      assert.deepEqual((await d.query(`SELECT name FROM ${table}`)).rows, [['Grace']]);
    } finally {
      await d.query(`DROP TABLE ${table}`);
      await d.query(`DROP FUNCTION ${fn}()`);
    }
  });

  if (e === 'postgres') test(`${e}: a table with a rewrite rule keeps the grid read-only`, async () => {
    const table = d.quoteId('editor_rule_' + randomUUID().replaceAll('-', ''));
    await d.query(`CREATE TABLE ${table} (id int PRIMARY KEY, name text)`);
    try {
      await d.query(`CREATE RULE skip AS ON UPDATE TO ${table} DO INSTEAD NOTHING`);
      assert.match(String(await editTarget(d, (await d.query(`SELECT * FROM ${table}`)).raw)), /rewrite rules/);
    } finally {
      await d.query(`DROP TABLE ${table}`);
    }
  });

  if (e !== 'postgres') test(`${e}: a key in a character set that utf8mb4 cannot always show keeps the grid read-only`, async () => {
    const table = d.quoteId('editor_cp1250_' + randomUUID().replaceAll('-', ''));
    await d.query(`CREATE TABLE ${table} (k VARCHAR(10) CHARACTER SET cp1250 PRIMARY KEY, note VARCHAR(10)) ENGINE=InnoDB`);
    try {
      await d.query(`INSERT INTO ${table} VALUES ('a', 'same')`);
      assert.match(String(await editTarget(d, (await d.query(`SELECT * FROM ${table}`)).raw)), /character set cp1250/);
    } finally {
      await d.query(`DROP TABLE ${table}`);
    }
  });

  test(`${e}: non-ASCII SQL is refused while the session does not use UTF-8`, async () => {
    const [set, reset] = e === 'postgres' ? ["SET client_encoding = 'LATIN1'", "SET client_encoding = 'UTF8'"] : ['SET NAMES latin1', 'SET NAMES utf8mb4'];
    await d.query(set);
    try { await assert.rejects(d.query("SELECT 'José'"), /would read different text/); }
    finally { await d.query(reset); }
    assert.deepEqual((await d.query("SELECT 'José'")).rows, [['José']]);
  });

  if (e === 'postgres') test('postgres: rows decoded under a different client encoding never reach a result', async () => {
    const c = await connect();
    try {
      await c.query('CREATE TEMP TABLE encoding_test (name text)');
      await c.query("SET client_encoding TO 'LATIN1'");
      assert.deepEqual((await c.query('SHOW client_encoding')).rows, [['LATIN1']]);
      await assert.rejects(c.query('INSERT INTO encoding_test VALUES (chr(233)) RETURNING name'), /No statement was sent/);
      await c.query("SET client_encoding TO 'UTF8'");
      assert.deepEqual((await c.query('SELECT name FROM encoding_test')).rows, []);

      // PostgreSQL sends the row before it reports set_config's encoding change.
      await c.query('BEGIN');
      await assert.rejects(c.query("SELECT pg_catalog.set_config('client_encoding', 'LATIN1', true), pg_catalog.chr(233)",
        [], undefined, Infinity, true), /completed the statement.*result was discarded/);
      await c.query('ROLLBACK');
      assert.deepEqual((await c.query('SELECT pg_catalog.chr(233)')).rows, [['é']]);
    } finally { await c.close(); }
  });

  if (e !== 'postgres') test(`${e}: Stop gives up on an unresponsive helper and closes both sessions`, async () => {
    let lost = false, helperLost = false;
    const victim = await open(cfg, cfg.password, () => { lost = true; });
    const helper = await open(cfg, cfg.password, () => { helperLost = true; });
    // A helper busy past the stop deadline answers no sooner than one whose network path died.
    const busy = helper.query('SELECT SLEEP(30)').catch(error => error);
    const running = victim.query(cfg.sleep).catch(error => error);
    try {
      await new Promise(r => setTimeout(r, 300));
      const started = Date.now();
      assert.equal(await victim.cancel(async () => helper), 'disconnected');
      assert.ok(Date.now() - started < 15_000);
      assert.match(String(await running), /server may still finish/i);
      assert.ok(await busy instanceof Error);
      assert.ok(lost && helperLost);
    } finally {
      await Promise.all([victim.close(), helper.close()]);
    }
  });

  if (e !== 'postgres') test(`${e}: Stop without a verified helper closes only the original SQL connection`, async () => {
    let lost = false;
    const victim = await open(cfg, cfg.password, () => { lost = true; });
    const running = victim.query(cfg.sleep).catch(error => error);
    const other = d.query('SELECT SLEEP(1)');
    try {
      await new Promise(r => setTimeout(r, 300));
      assert.equal(await victim.cancel(), 'disconnected');
      assert.match(String(await running), /server may still finish/i);
      assert.equal(lost, true);
      await assert.rejects(victim.query('ROLLBACK'), /connection was closed/i);
      assert.equal(Number((await other).rows[0][0]), 0);
    } finally {
      await victim.close();
    }
  });

  test(`${e}: rows past maxRows are dropped while fetching`, async () => {
    const capped = await d.query('SELECT * FROM customer ORDER BY id', undefined, undefined, 2);
    assert.deepEqual([capped.rows.length, capped.truncated], [2, true]);
    const all = await d.query('SELECT * FROM customer ORDER BY id', undefined, undefined, 3);
    assert.deepEqual([all.rows.length, all.truncated], [3, false]);
  });

  test(`${e}: a simple read stops on the server past the row limit and keeps the transaction`, async () => {
    const victim = await connect();
    try {
      await victim.setSchema(cfg.schema);
      // DDL commits on MySQL, so the fixture comes first. Each 20 KB row is flushed at once and sleeps 0.1s,
      // so reading all 200 rows takes 20 seconds.
      if (e !== 'postgres') for (const sql of ['DROP VIEW IF EXISTS limit_probe', 'DROP TABLE IF EXISTS limit_probe_rows',
        'CREATE TABLE limit_probe_rows (n INT PRIMARY KEY)',
        'INSERT INTO limit_probe_rows SELECT ROW_NUMBER() OVER () FROM information_schema.columns LIMIT 200',
        "CREATE VIEW limit_probe AS SELECT n, REPEAT('x', 20000) AS pad FROM limit_probe_rows WHERE SLEEP(0.1) = 0"]) await victim.query(sql);
      await victim.query(e === 'postgres' ? 'BEGIN' : 'START TRANSACTION');
      await victim.query("UPDATE customer SET note = 'in flight' WHERE id = 1");
      // Every row past the 50th divides by zero, so this read succeeds only if the server stops first.
      if (e === 'postgres') await victim.query('CREATE TEMP VIEW limit_probe AS SELECT 1 / (n - 50) AS n FROM generate_series(1, 100) n');
      const started = Date.now();
      const r = await victim.query('SELECT * FROM limit_probe', undefined, undefined, 10, true, Infinity, undefined, connect);
      assert.deepEqual([r.rows.length, r.truncated], [10, true]);
      assert.ok(Date.now() - started < 10_000, 'the server should stop long before the read ends');
      if (e !== 'postgres') {
        // Without a verified helper the read runs to the end: the limit never closes the session.
        const unverified = await victim.query('SELECT * FROM limit_probe_rows', undefined, undefined, 10, true, Infinity, undefined,
          () => Promise.reject(new Error('no helper')));
        assert.deepEqual([unverified.rows.length, unverified.truncated], [10, true]);
      }
      assert.equal(await status(victim), 'active');
      assert.deepEqual((await victim.query('SELECT note FROM customer WHERE id = 1')).rows, [['in flight']]);
      await victim.query('ROLLBACK');
    } finally {
      await victim.close();
      if (e !== 'postgres') for (const sql of ['DROP VIEW IF EXISTS limit_probe', 'DROP TABLE IF EXISTS limit_probe_rows']) await d.query(sql);
    }
  });

  test(`${e}: a read that may have effects still runs to the end past the row limit`, async () => {
    await d.query(e === 'postgres' ? 'CREATE TEMP SEQUENCE limit_effects' : 'SET @limit_effects = 0');
    const sql = e === 'postgres' ? "SELECT nextval('limit_effects') FROM generate_series(1, 50)"
      : 'SELECT @limit_effects := @limit_effects + 1 FROM information_schema.columns LIMIT 50';
    const r = await d.query(sql, undefined, undefined, 10, true, Infinity, undefined, connect);
    assert.deepEqual([r.rows.length, r.truncated], [10, true]);
    const effects = e === 'postgres' ? 'SELECT last_value FROM limit_effects' : 'SELECT @limit_effects';
    assert.equal(String((await d.query(effects)).rows[0][0]), '50');
  });

  test(`${e}: the driver drains wide results while retaining only the prefix within its byte budget`, async () => {
    const sql = "SELECT CASE WHEN id = 2 THEN REPEAT('x', 65536) ELSE 'short' END FROM customer ORDER BY id";
    const capped = await d.query(sql, undefined, undefined, undefined, false, 4096);
    assert.deepEqual(capped.rows, [['short']]);
    assert.equal(capped.byteLimitReached, true);
    assert.ok(capped.retainedBytes && capped.retainedBytes <= 4096);
    assert.equal(String((await d.query('SELECT 1')).rows[0][0]), '1');
  });

  test(`${e}: a connection dropped mid-query rejects the query and reports the loss`, async () => {
    let lost = false;
    const victim = await open(cfg, cfg.password, () => { lost = true; });
    const pid = Number((await victim.query(e === 'postgres' ? 'SELECT pg_backend_pid()' : 'SELECT CONNECTION_ID()')).rows[0][0]);
    const running = victim.query(cfg.sleep).then(() => 'finished', () => 'rejected');
    await new Promise(r => setTimeout(r, 300));
    await d.query(e === 'postgres' ? `SELECT pg_terminate_backend(${pid})` : `KILL ${pid}`);
    assert.equal(await running, 'rejected');
    await new Promise(r => setTimeout(r, 200));
    assert.equal(lost, true);
    await victim.close();
  });

  if (e === 'postgres') test(`${e}: cancel stops a running query and the session survives`, async () => {
    const t0 = Date.now();
    let startedFetching = false;
    const running = d.query(cfg.sleep, undefined, () => { startedFetching = true; }).catch(err => err);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(startedFetching, false);
    await d.cancel();
    await running;
    assert.ok(Date.now() - t0 < 5000, 'query should stop long before its 20s sleep');
    assert.equal(String((await d.query('SELECT 1')).rows[0][0]), '1');
  });

  test(`${e}: abort fails a running query at once and reports the loss`, async () => {
    let lost = false;
    const victim = await open(cfg, cfg.password, () => { lost = true; });
    const running = victim.query(cfg.sleep).then(() => 'finished', () => 'rejected');
    await new Promise(r => setTimeout(r, 300));
    const t0 = Date.now();
    victim.abort();
    assert.equal(await running, 'rejected');
    assert.ok(Date.now() - t0 < 2000);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(lost, true);
    await victim.close();
  });

  // MariaDB's default max_allowed_packet of 16 MB cannot send a row over the limit; MySQL 8 defaults to 64 MB.
  if (e === 'mysql') test('MySQL closes the session on a row packet over the 16 MiB wire limit', async () => {
    let lost = 0;
    const victim = await open(cfg, cfg.password, () => { lost++; });
    try {
      assert.equal((await victim.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'")).rows[0][1] !== '', Boolean(mysqlCa));
      // A one-column text row costs a 4-byte length prefix, so this row packet is exactly 16 MiB.
      assert.equal(String((await victim.query("SELECT REPEAT('x', 16777212)")).rows[0][0]).length, 16777212);
      await victim.query('START TRANSACTION');
      await assert.rejects(victim.query("SELECT REPEAT('x', 16777213)"), /^Error: A MySQL packet exceeds the 16 MiB wire limit\. The SQL session was closed\.$/);
      await assert.rejects(victim.query('SELECT 1'), /closed/i);
      await new Promise(r => setTimeout(r, 100));
      assert.equal(lost, 1);
    } finally {
      await victim.close();
    }
  });

  if (e !== 'postgres' && readonlyPassword) test(`${e}: a restricted login verifies its own session without access to other users' SQL`, async () => {
    const c = await role('fixture_readonly', readonlyPassword);
    const metadata = await role('fixture_readonly', readonlyPassword);
    try {
      assert.equal(await c.schemaForConfirmation!(metadata), cfg.schema);
      await assert.rejects(metadata.query('SELECT PROCESSLIST_INFO FROM performance_schema.threads LIMIT 0'),
        /denied/i);
      if (e === 'mariadb') {
        await assert.rejects(c.verifySessionCharset!(metadata), /verify.*non-ASCII SQL|Cannot verify the SQL session encoding/i);
        return;
      }
      await c.query('SET NAMES utf8mb4');
      await c.query('DO 0');
      await c.verifySessionCharset!(metadata);
      assert.equal(Number((await c.query('SELECT ROW_COUNT()')).rows[0][0]), 0);
      assert.deepEqual((await c.query("SELECT 'café'")).rows, [['café']]);
      await c.query('SET character_set_results = latin1');
      await assert.rejects(c.verifySessionCharset!(metadata), /requires utf8mb4/);
    } finally {
      await Promise.all([c.close(), metadata.close()]);
    }
  });

  if (e !== 'postgres') test(`${e}: setup keeps parameters intact under NO_BACKSLASH_ESCAPES`, async () => {
    const c = await connect();
    try {
      await c.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@sql_mode, ''), 'NO_BACKSLASH_ESCAPES')");
      const values = ['C:\\temp\\', "O'Brien", "a\\'b"];
      assert.deepEqual((await c.query('SELECT ?, ?, ?', values)).rows[0], values);
      await c.query(c.setup);
      assert.deepEqual((await c.query('SELECT ?, ?, ?', values)).rows[0], values);
    } finally {
      await c.close();
    }
  });

  if (writerPassword) test(`${e}: original-session edits work for a DML-only role and preserve session state`, async () => {
    const c = await role('fixture_writer', writerPassword);
    try {
      if (e === 'postgres') await c.query("SET TIME ZONE 'Australia/Brisbane'");
      else await c.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@session.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')");
      const schemaBefore = await c.currentSchema();
      const modeBefore = String((await c.query(e === 'postgres' ? 'SHOW TIME ZONE' : 'SELECT @@session.sql_mode')).rows[0][0]);
      const r = await c.query('SELECT * FROM customer WHERE id = 1');
      const t = await editTarget(c, r.raw);
      if (typeof t === 'string') throw new Error(t);
      const value = `O'Brien\\archive-${e}`;
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: value } } }, c.quoteId.bind(c), c.ph.bind(c));
      await applyEdits(c, edits, undefined, t);
      assert.equal((await c.query('SELECT note FROM customer WHERE id = 1')).rows[0][0], value);
      assert.equal(await c.currentSchema(), schemaBefore);
      assert.equal(String((await c.query(e === 'postgres' ? 'SHOW TIME ZONE' : 'SELECT @@session.sql_mode')).rows[0][0]), modeBefore);
      await c.query('UPDATE customer SET note = NULL WHERE id = 1');
    } finally {
      await c.close();
    }
  });

  if (readonlyPassword) test(`${e}: a restricted read-only role is refused before a write`, async () => {
    const c = await role('fixture_readonly', readonlyPassword);
    try {
      const r = await c.query('SELECT * FROM customer WHERE id = 1');
      // Restricted roles may not see information_schema primary-key metadata on every server;
      // use the trusted target that the result grid resolved in its metadata session.
      const t: EditTarget = { schema: cfg.schema, table: 'customer', columns: ['id', 'name', 'note'], pk: ['id'] };
      const before = (await c.query('SELECT note FROM customer WHERE id = 1')).rows[0][0];
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'must-not-write' } } }, c.quoteId.bind(c), c.ph.bind(c));
      await assert.rejects(applyEdits(c, edits, undefined, t), /read.?only|disabled|denied|permission/i);
      assert.equal((await c.query('SELECT note FROM customer WHERE id = 1')).rows[0][0], before);
    } finally {
      await c.close();
    }
  });

  if (e !== 'postgres' && writerPassword) test(`${e}: production requires verifiable trigger metadata for grid writes`, async () => {
    const writer = await role('fixture_writer', writerPassword);
    const writerGuard = await role('fixture_writer', writerPassword);
    const guard = await connect();
    const table = `trigger_visibility_${randomUUID().replaceAll('-', '')}`;
    const name = d.quoteId(table);
    try {
      await d.query(`CREATE TABLE ${name} (id INT PRIMARY KEY, note INT) ENGINE=InnoDB`);
      await d.query(`INSERT INTO ${name} VALUES (1, 0)`);
      const relation = { schema: cfg.schema, table };
      assert.equal(await writer.pinResultTable!(writerGuard, relation).catch(() => undefined), undefined);
      await writerGuard.close();
      const snapshot = await d.pinResultTable!(guard, relation);
      assert.ok(snapshot);
      const initial = await d.query(`SELECT * FROM ${name}`);
      await guard.close();
      const physical = { ...relation, ...snapshot };
      const t = await editTarget(d, initial.raw, true, physical);
      if (typeof t === 'string') throw new Error(t);
      await d.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON ${name} FOR EACH ROW SET NEW.note = NEW.note`);
      const r = await writer.query(`SELECT * FROM ${name}`);
      const visible = await writer.tableObjects(cfg.schema, table, 'triggers');
      if (e === 'mysql') assert.deepEqual(visible, []);
      const reason = visible.length ? /has triggers/i : /trigger visibility/i;
      assert.match(String(await editTarget(writer, r.raw, true)), /original InnoDB table identity/i);
      assert.match(String(await editTarget(writer, r.raw, true, physical)), reason);
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: '1' } } }, writer.quoteId.bind(writer), writer.ph.bind(writer));
      await assert.rejects(applyEdits(writer, edits, undefined, t, true), reason);
      await assert.rejects(applyEdits(d, edits, undefined, t, true), /has triggers/i);
      assert.equal(Number((await d.query(`SELECT note FROM ${name}`)).rows[0][0]), 0);
    } finally {
      await guard.close();
      await writerGuard.close();
      await writer.close();
      await d.query(`DROP TABLE IF EXISTS ${name}`);
    }
  });

  if (e !== 'postgres') test(`${e}: production grid checks the original table identity for insert-only batches`, async () => {
    const table = `grid_identity_${randomUUID().replaceAll('-', '')}`;
    const name = d.quoteId(table), old = d.quoteId(table + '_old');
    const relation = { schema: cfg.schema, table };
    const guard = await connect();
    const peer = await connect();
    try {
      await peer.setSchema(cfg.schema);
      await d.query(`CREATE TABLE ${name} (id INT PRIMARY KEY, note INT) ENGINE=InnoDB`);
      await d.query(`INSERT INTO ${name} VALUES (1, 0)`);
      const snapshot = await d.pinResultTable!(guard, relation);
      assert.ok(snapshot);
      const r = await d.query(`SELECT note AS displayed, id FROM ${name}`);
      await guard.close();
      const t = await editTarget(d, r.raw, true, { ...relation, ...snapshot });
      if (typeof t === 'string') throw new Error(t);
      const insert = (id: string) => buildEdits(t, r.rows, { ...none, inserts: [{ 0: '0', 1: id }] },
        d.quoteId.bind(d), d.ph.bind(d));
      await applyEdits(d, insert('2'), undefined, t, true);
      assert.deepEqual((await peer.query(`SELECT id FROM ${name} ORDER BY id`)).rows, [[1], [2]]);
      await d.query(`DELETE FROM ${name} WHERE id = 2`);
      await peer.query(`ALTER TABLE ${name} RENAME COLUMN note TO memo`);
      await assert.rejects(applyEdits(d, insert('3'), undefined, t, true), /changed since the query ran/i);
      await peer.query(`ALTER TABLE ${name} RENAME COLUMN memo TO note`);
      await assert.rejects(applyEdits(d, insert('3'), undefined, t, true), /changed since the query ran/i);
      await peer.query(`RENAME TABLE ${name} TO ${old}`);
      await peer.query(`CREATE TABLE ${name} LIKE ${old}`);
      await peer.query(`INSERT INTO ${name} SELECT * FROM ${old}`);
      assert.deepEqual((await peer.query(`SELECT note, id FROM ${name}`)).rows, r.rows);
      await assert.rejects(applyEdits(d, insert('3'), undefined, t, true), /changed since the query ran/i);
      assert.deepEqual((await peer.query(`SELECT note, id FROM ${name}`)).rows, r.rows);
    } finally {
      await guard.close();
      await peer.close();
      await d.query(`DROP TABLE IF EXISTS ${name}, ${old}`);
    }
  });

  if (e !== 'postgres') test(`${e}: a SELECT holds the table itself once its columns arrive, so the guard can release then`, async () => {
    const table = `guard_release_${randomUUID().replaceAll('-', '')}`;
    const name = `${d.quoteId(cfg.schema)}.${d.quoteId(table)}`;
    const relation = { schema: cfg.schema, table };
    const peer = await connect();
    const watcher = await connect();
    const guards: Driver[] = [];
    const threadId = async (c: Driver) => Number((await c.query('SELECT CONNECTION_ID()')).rows[0][0]);
    const state = async (id: number) => (await watcher.queryBound!('SELECT state FROM information_schema.processlist WHERE id = ?', [id])).rows[0]?.[0];
    const until = async (check: () => Promise<boolean>) => {
      for (const deadline = Date.now() + 5_000; !await check();) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise(r => setTimeout(r, 20));
      }
    };
    const pinned = async () => {
      const guard = await connect();
      guards.push(guard);
      const id = await threadId(guard);
      assert.ok(await d.pinResultTable!(guard, relation));
      return { guard, id };
    };
    try {
      await d.query(`CREATE TABLE ${name} (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await d.query(`INSERT INTO ${name} VALUES (1), (2)`);
      const peerId = await threadId(peer);
      const altering = async () => /metadata lock/i.test(String(await state(peerId)));

      // While only the guard holds the table, a schema change waits for it and proceeds once the guard closes.
      const first = await pinned();
      const added = peer.query(`ALTER TABLE ${name} ADD COLUMN a INT`);
      await until(altering);
      await first.guard.close();
      await added;

      const second = await pinned();
      let fieldsArrived!: () => void;
      const fields = new Promise<void>(resolve => { fieldsArrived = resolve; });
      let selectDone = false;
      // The server buffers its output, so the columns arrive once the first row overflows its network buffer.
      const select = d.query(`SELECT id, REPEAT('x', 65536) AS pad, SLEEP(IF(id = 2, 2, 0)) AS s FROM ${name} ORDER BY id`,
        [], undefined, undefined, true, undefined, () => fieldsArrived())
        .finally(() => { selectDone = true; });
      await fields;
      assert.equal((await second.guard.query('DO 0')).serverStatus! & 1, 1);
      await second.guard.close();
      await until(async () => (await state(second.id)) === undefined);
      // With the guard gone, the running SELECT's own metadata lock still holds the definition it read.
      const dropped = peer.query(`ALTER TABLE ${name} DROP COLUMN a`);
      await until(altering);
      assert.equal(selectDone, false);
      assert.deepEqual((await select).fields, ['id', 'pad', 's']);
      await dropped;
    } finally {
      for (const guard of guards) await guard.close();
      await peer.close();
      await watcher.close();
      await d.query(`DROP TABLE IF EXISTS ${name}`);
    }
  });

  if (e !== 'postgres') test(`${e}: an interrupted table-definition check requires a new grid before retry`, async context => {
    const guard = await connect();
    const snapshot = await d.pinResultTable!(guard, { schema: cfg.schema, table: 'customer' }).finally(() => guard.close());
    assert.ok(snapshot);
    const query = d.query.bind(d);
    let counterReads = 0;
    const observation = context.mock.method(d, 'query', async (...args: Parameters<Driver['query']>) => {
      if (args[0].includes('Com_stmt_reprepare') && ++counterReads === 2) throw new Error('Status unavailable');
      return query(...args);
    });
    await assert.rejects(d.verifyResultTable!(snapshot.probe), /Status unavailable/);
    observation.mock.restore();
    assert.equal(await d.verifyResultTable!(snapshot.probe), false);
  });

  if (e !== 'postgres') test(`${e}: CALL reports truncation only for the displayed result and drains the others`, async () => {
    const routine = d.quoteId(`grid_results_${randomUUID().replaceAll('-', '')}`);
    try {
      await d.query(`CREATE PROCEDURE ${routine}(IN show_many BOOLEAN) BEGIN
        IF show_many THEN SELECT 1 AS visible UNION ALL SELECT 2; ELSE SELECT 1 AS visible; END IF;
        SELECT CAST('fixture warning' AS UNSIGNED) AS hidden UNION ALL SELECT 2;
      END`);
      for (const many of [0, 1]) {
        let fetches = 0;
        const r = await d.query(`CALL ${routine}(${many})`, undefined, () => fetches++, 1);
        assert.deepEqual(r.fields, ['visible']);
        assert.deepEqual(r.rows.map(row => row.map(String)), [['1']]);
        assert.equal(r.truncated, !!many);
        assert.equal(fetches, 1);
        assert.ok(r.warnings);
      }
      assert.equal(Number((await d.query('SELECT 42')).rows[0][0]), 42);
    } finally {
      await d.query(`DROP PROCEDURE IF EXISTS ${routine}`);
    }
  });

  test(`${e}: an existing read-only transaction is refused and remains open`, async () => {
    const c = await connect();
    try {
      await c.setSchema(cfg.schema);
      if (e === 'postgres') {
        await c.query('BEGIN');
        await c.query('SET TRANSACTION READ ONLY');
      } else {
        await c.query('SET TRANSACTION READ ONLY');
        await c.query('BEGIN');
      }
      assert.equal(await status(c), 'active');
      const r = await c.query('SELECT * FROM customer WHERE id = 1');
      const t = await editTarget(c, r.raw);
      if (typeof t === 'string') throw new Error(t);
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'must-not-write' } } }, c.quoteId.bind(c), c.ph.bind(c));
      await assert.rejects(applyEdits(c, edits, undefined, t), /read.?only|disabled|denied|permission/i);
      assert.equal(await status(c), 'active');
      assert.equal(String((await c.query('SELECT 1')).rows[0][0]), '1');
      await c.query('ROLLBACK');
      assert.equal(await status(c), 'idle');
    } finally {
      await c.close();
    }
  });

  test(`${e}: savepoint rollback preserves unrelated changes and session modes`, async () => {
    const c = await connect();
    try {
      await c.setSchema(cfg.schema);
      if (e === 'postgres') await c.query("SET TIME ZONE 'Australia/Brisbane'");
      else await c.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@session.sql_mode, ''), 'ANSI_QUOTES')");
      const schemaBefore = await c.currentSchema();
      const modeBefore = String((await c.query(e === 'postgres' ? 'SHOW TIME ZONE' : 'SELECT @@session.sql_mode')).rows[0][0]);
      await c.query('BEGIN');
      await c.query("UPDATE customer SET note = 'unrelated user work' WHERE id = 2");
      const r = await c.query('SELECT * FROM customer WHERE id = 1');
      const t = await editTarget(c, r.raw);
      if (typeof t === 'string') throw new Error(t);
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'grid work' } } }, c.quoteId.bind(c), c.ph.bind(c));
      await c.query("UPDATE customer SET note = 'user changed this row' WHERE id = 1");
      await assert.rejects(applyEdits(c, edits, undefined, t), /no longer matches|Rolled back/);
      assert.equal(await status(c), 'active');
      assert.equal((await c.query('SELECT note FROM customer WHERE id = 1')).rows[0][0], 'user changed this row');
      assert.equal((await c.query('SELECT note FROM customer WHERE id = 2')).rows[0][0], 'unrelated user work');
      assert.equal(await c.currentSchema(), schemaBefore);
      assert.equal(String((await c.query(e === 'postgres' ? 'SHOW TIME ZONE' : 'SELECT @@session.sql_mode')).rows[0][0]), modeBefore);
      await c.query('ROLLBACK');
    } finally {
      await c.close();
    }
  });

  if (e !== 'postgres') test(`${e}: nontransactional MyISAM edits are refused before DML`, async () => {
    const c = await connect();
    try {
      await c.setSchema(cfg.schema);
      const r = await c.query('SELECT * FROM myisam_fixture WHERE id = 1');
      const t = await editTarget(c, r.raw);
      if (typeof t === 'string') {
        assert.match(t, /non.?transaction|disabled|refus/i);
      } else {
        const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'must-not-write' } } }, c.quoteId.bind(c), c.ph.bind(c));
        await assert.rejects(applyEdits(c, edits, undefined, t), /non.?transaction|disabled|refus/i);
      }
      assert.equal((await c.query('SELECT value FROM myisam_fixture WHERE id = 1')).rows[0][0], 'seed');
      assert.equal(await status(c), 'idle');
    } finally {
      await c.close();
    }
  });

  if (e !== 'postgres') test(`${e}: autocommit-off sessions report pending and operator ROLLBACK restores data`, async () => {
    const observer = await connect();
    const c = await connect();
    try {
      await observer.setSchema(cfg.schema);
      await c.setSchema(cfg.schema);
      const r = await c.query('SELECT * FROM customer WHERE id = 1');
      const t = await editTarget(c, r.raw);
      if (typeof t === 'string') throw new Error(t);
      const before = (await observer.query('SELECT note FROM customer WHERE id = 1')).rows[0][0];
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 2: 'must-not-write' } } }, c.quoteId.bind(c), c.ph.bind(c));
      await c.query('SET autocommit = 0');
      assert.equal(await applyEdits(c, edits, undefined, t), 'pending');
      assert.equal((await c.query('SELECT note FROM customer WHERE id = 1')).rows[0][0], 'must-not-write');
      await c.query('ROLLBACK');
      assert.equal((await observer.query('SELECT note FROM customer WHERE id = 1')).rows[0][0], before);
    } finally {
      await c.close();
      await observer.close();
    }
  });

  if (e !== 'postgres') test(`${e}: helper commits and rollbacks preserve an idle session under CHAIN and RELEASE defaults`, async () => {
    const c = await connect();
    try {
      await c.setSchema(cfg.schema);
      const r = await c.query('SELECT * FROM customer WHERE id = 1');
      const t = await editTarget(c, r.raw);
      if (typeof t === 'string') throw new Error(t);
      const changes = { ...none, updates: { 0: { 1: String(r.rows[0][1]) } } };
      const update = (rows: unknown[][]) => buildEdits(t, rows, changes, c.quoteId.bind(c), c.ph.bind(c));
      for (const completion of ['CHAIN', 'RELEASE']) {
        await c.query(`SET SESSION completion_type = '${completion}'`);
        assert.equal(await applyEdits(c, update(r.rows), undefined, t), 'committed');
        assert.equal(await c.transactionStatus(), 'idle');
        const stale = [[r.rows[0][0], 'stale name', r.rows[0][2]]];
        await assert.rejects(applyEdits(c, update(stale), undefined, t), /no longer matches/i);
        assert.equal(await c.transactionStatus(), 'idle');
      }
    } finally {
      await c.close();
    }
  });

  if (e !== 'postgres') test(`${e}: metadata preflight preserves originating ROW_COUNT`, async () => {
    const c = await connect();
    const metadata = await connect();
    try {
      await c.setSchema(cfg.schema);
      const marker = `${e}-row-count-probe-${randomUUID()}`;
      const update = await c.query('UPDATE customer SET note = ? WHERE id = 1', [marker]);
      const before = String(update.affected);
      if (!c.schemaForConfirmation) throw new Error('test driver has no schema confirmation support');
      assert.equal(await c.schemaForConfirmation(metadata), cfg.schema);
      assert.equal(String((await c.query('SELECT ROW_COUNT()')).rows[0][0]), before);
      metadata.queryBound = async () => ({ rows: [[cfg.schema, 'another session']], fields: [], raw: [] });
      await assert.rejects(c.schemaForConfirmation(metadata), /verify the original MySQL session identity/i);
      await c.query('UPDATE customer SET note = NULL WHERE id = 1');
    } finally {
      await metadata.close();
      await c.close();
    }
  });

  if (e !== 'postgres') test(`${e}: ordinary SQL recognizes the session that lost its transaction to a deadlock`, async () => {
    const peer = await connect();
    const table = d.quoteId(cfg.schema) + '.' + d.quoteId('editor_deadlock_' + randomUUID().replaceAll('-', ''));
    const update = (c: Driver, id: number) => c.query(`UPDATE ${table} SET value = value + 1 WHERE id = ${id}`);
    try {
      await d.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, value INT) ENGINE=InnoDB`);
      await d.query(`INSERT INTO ${table} VALUES (1, 0), (2, 0)`);
      await Promise.all([d.query('BEGIN'), peer.query('BEGIN')]);
      await Promise.all([update(d, 1), update(peer, 2)]);
      const sessions = [d, peer];
      const outcomes = await Promise.allSettled([update(d, 2), update(peer, 1)]);
      assert.equal(outcomes.filter(outcome => outcome.status === 'rejected').length, 1);
      for (const [i, outcome] of outcomes.entries()) {
        if (outcome.status === 'rejected') {
          assert.match(recordStatementRollback(sessions[i], outcome.reason) ?? '', /deadlock/i);
          assert.equal(await sessions[i].transactionStatus(), 'idle');
        }
        assert.equal(Boolean(transactionRollbackNotice(sessions[i])), outcome.status === 'rejected');
      }
    } finally {
      acknowledgeRollback(d);
      await peer.close();
      await d.query('ROLLBACK');
      await d.query(`DROP TABLE IF EXISTS ${table}`);
    }
  });

  if (e !== 'postgres') test(`${e}: SQL and Apply distinguish an InnoDB lock timeout from a definite rollback`, async () => {
    const c = await connect();
    const table = d.quoteId(cfg.schema) + '.' + d.quoteId('grid_timeout_' + randomUUID().replaceAll('-', ''));
    const update = (id: number) => `UPDATE ${table} SET value = value + 1 WHERE id = ${id}`;
    const timeout = (error: unknown) => (error as { errno?: number })?.errno === 1205;
    try {
      await d.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, value INT) ENGINE=InnoDB`);
      await d.query(`INSERT INTO ${table} VALUES (1, 0), (2, 0)`);
      await c.query('SET SESSION innodb_lock_wait_timeout = 1');
      const policy = (await c.query("SHOW GLOBAL VARIABLES LIKE 'innodb_rollback_on_timeout'")).rows[0]?.[1] === 'ON';
      assert.equal(c.rollbackOnLockTimeout, policy);
      const r = await c.query(`SELECT * FROM ${table} ORDER BY id DESC`);
      const t = await editTarget(d, r.raw);
      if (typeof t === 'string') throw new Error(t);
      await d.query('BEGIN');
      await d.query(update(1));

      await c.query('BEGIN');
      await c.query(update(2));
      await assert.rejects(c.query(update(1)), error => {
        assert.ok(timeout(error));
        const notice = recordStatementRollback(c, error);
        if (policy) assert.match(notice ?? '', /may have rolled back/i);
        else assert.equal(notice, undefined);
        return true;
      });
      assert.equal(Number((await c.query('SHOW ERRORS')).rows[0]?.[1]), 1205);
      assert.equal(await c.transactionStatus(), policy ? 'idle' : 'active');
      acknowledgeRollback(c);
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query(`UPDATE ${table} SET value = 5 WHERE id = 2`);
      const current = await c.query(`SELECT * FROM ${table} ORDER BY id DESC`);
      const edits = buildEdits(t, current.rows, { ...none, updates: { 0: { 1: '6' }, 1: { 1: '7' } } }, c.quoteId.bind(c), c.ph.bind(c));
      await assert.rejects(applyEdits(c, edits, undefined, t), error => policy
        ? error instanceof UserTransactionRolledBackError && error.possible && timeout(error.cause)
        : timeout(error));
      assert.equal(await c.transactionStatus(), policy ? 'idle' : 'active');
      assert.equal((await c.query(`SELECT value FROM ${table} WHERE id = 2`)).rows[0][0], policy ? 0 : 5);
      assert.equal(Boolean(transactionRollbackNotice(c)), policy);
    } finally {
      await c.close();
      await d.query('ROLLBACK');
      await d.query(`DROP TABLE IF EXISTS ${table}`);
    }
  });

  if (e !== 'postgres') test(`${e}: a pre-savepoint deadlock requires acknowledgement before another grid edit`, async () => {
    const c = await connect();
    try {
      await c.setSchema(cfg.schema);
      await c.query('START TRANSACTION');
      const result = await c.query('SELECT * FROM customer');
      const t = await editTarget(d, result.raw);
      if (typeof t === 'string') throw new Error(t);
      const edits = buildEdits(t, result.rows, { ...none, updates: { 0: { 1: 'must not write' } } }, c.quoteId.bind(c), c.ph.bind(c));
      const query = c.query.bind(c);
      c.query = async (sql, ...args) => {
        if (sql.startsWith('SELECT 1 FROM')) {
          await query('ROLLBACK');
          throw Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' });
        }
        return query(sql, ...args);
      };
      await assert.rejects(applyEdits(c, edits, undefined, t), UserTransactionRolledBackError);
      assert.equal(await c.transactionStatus(), 'idle');
      assert.ok(transactionRollbackNotice(c));
      await assert.rejects(applyEdits(c, edits, undefined, t), /rolled back the entire/i);
      acknowledgeRollback(c);
      assert.equal(transactionRollbackNotice(c), undefined);
    } finally {
      await c.close();
    }
  });

  if (e === 'postgres') {
    test('postgres: metadata lookups never call operators planted in public', async () => {
      const name = `canary_${randomUUID().replaceAll('-', '')}`;
      const schema = d.quoteId(name);
      const lookups = async () => [
        await tables(d, cfg.schema), await columns(d, cfg.schema, 'customer'),
        await columnNames(d, e, cfg.schema, 'customer'), await columnNames(d, e, undefined, 'customer'),
        await tableNames(d, e, cfg.schema), await tableNames(d, e, undefined),
        await d.tableObjects(name, 'audited', 'indexes'),
        await d.tableObjects(name, 'audited', 'foreignKeys'),
        await d.tableObjects(name, 'audited', 'triggers'),
        await d.tableObjectDetails(name, 'audited', 'indexes', 'audited_pkey'),
        await d.tableObjectDetails(name, 'audited', 'foreignKeys', 'audited_parent_fk'),
        await d.tableObjectDetails(name, 'audited', 'triggers', 'touch'),
      ];
      await d.query(`CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.parent (id INT PRIMARY KEY);
        CREATE TABLE ${schema}.audited (id INT PRIMARY KEY, parent_id INT,
          CONSTRAINT audited_parent_fk FOREIGN KEY (parent_id) REFERENCES ${schema}.parent(id));
        CREATE FUNCTION ${schema}.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
        CREATE TRIGGER touch BEFORE INSERT ON ${schema}.audited FOR EACH ROW EXECUTE FUNCTION ${schema}.touch()`);
      try {
        const expected = await lookups();
        for (const [op, left, right, result] of [
          ['=', 'information_schema.sql_identifier', 'information_schema.sql_identifier', 'boolean'],
          ['=', 'pg_catalog.name', 'information_schema.sql_identifier', 'boolean'],
          ['=', 'information_schema.sql_identifier', 'pg_catalog.name', 'boolean'],
          ['=', 'information_schema.sql_identifier', 'pg_catalog.text', 'boolean'],
          ['||', 'information_schema.character_data', 'information_schema.character_data', 'pg_catalog.text'],
          ['&', 'pg_catalog.int2', 'pg_catalog.int4', 'pg_catalog.int4'],
        ]) {
          await d.query(`CREATE FUNCTION ${schema}.canary(${left}, ${right}) RETURNS ${result}
            LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'planted operator ${op}(${left}, ${right}) ran'; END $$`);
          await d.query(`CREATE OPERATOR public.${op} (LEFTARG = ${left}, RIGHTARG = ${right}, FUNCTION = ${schema}.canary)`);
        }
        assert.deepEqual(await lookups(), expected);
      } finally {
        // Dropping the canary functions also drops the operators in public that call them.
        await d.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    });

    test('postgres: grid edits never call an = planted in public for the key type', async () => {
      const name = `canary_${randomUUID().replaceAll('-', '')}`;
      const schema = d.quoteId(name);
      const table = `${d.quoteId(cfg.schema)}.${d.quoteId(name)}`;
      const c = await connect();
      await d.query(`CREATE SCHEMA ${schema};
        CREATE TABLE ${table} (code VARCHAR(20) PRIMARY KEY, note TEXT);
        INSERT INTO ${table} VALUES ('a', 'original'), ('b', 'gone');
        CREATE FUNCTION ${schema}.canary(varchar, varchar) RETURNS boolean
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'planted operator ran'; END $$;
        CREATE OPERATOR public.= (LEFTARG = varchar, RIGHTARG = varchar, FUNCTION = ${schema}.canary)`);
      try {
        const r = await d.query(`SELECT * FROM ${table} ORDER BY code`);
        const t = await editTarget(d, r.raw);
        if (typeof t === 'string') throw new Error(t);
        const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'updated' } }, deletes: [1] }, c.quoteId.bind(c), c.ph.bind(c));
        assert.equal(await applyEdits(c, edits, undefined, t), 'committed');
        assert.deepEqual((await d.query(`SELECT code, note FROM ${table} ORDER BY code`)).rows, [['a', 'updated']]);
      } finally {
        await c.close();
        await d.query(`DROP SCHEMA ${schema} CASCADE; DROP TABLE IF EXISTS ${table}`);
      }
    });

    test('postgres: a grid cannot reuse its catalog proof after a child is attached and detached', async () => {
      const c = await connect();
      const suffix = randomUUID().replaceAll('-', '');
      const relation = { schema: cfg.schema, table: 'grid_catalog_' + suffix };
      const parent = `${d.quoteId(cfg.schema)}.${d.quoteId(relation.table)}`;
      const child = `${d.quoteId(cfg.schema)}.${d.quoteId('grid_child_' + suffix)}`;
      try {
        await d.query(`CREATE TABLE ${parent} (id INT PRIMARY KEY, note TEXT)`);
        await d.query(`INSERT INTO ${parent} VALUES (1, 'original')`);
        assert.equal(await c.postgresTableSnapshot!(relation, false), undefined);
        await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const before = await c.postgresTableSnapshot!(relation, false);
        assert.ok(before);
        const original = await c.query(`SELECT id, note FROM ${parent}`);
        assert.deepEqual(await c.postgresTableSnapshot!(relation, false), before);
        const target = await editTarget(d, original.raw, true, undefined, before);
        if (typeof target === 'string') throw new Error(target);
        const edits = buildEdits(target, original.rows, { ...none, updates: { 0: { 1: 'updated' } } }, c.quoteId.bind(c), c.ph.bind(c));
        assert.equal(await applyEdits(c, edits, undefined, target, true), 'pending');
        await c.query('ROLLBACK');

        await d.query(`CREATE TABLE ${child} () INHERITS (${parent})`);
        assert.equal(await c.postgresTableSnapshot!(relation, true), undefined);
        await d.query(`ALTER TABLE ${child} NO INHERIT ${parent}`);
        await d.query(`ANALYZE ${parent}`);
        assert.notEqual((await c.postgresTableSnapshot!(relation, true))?.version, before.version);
        await assert.rejects(applyEdits(c, edits, undefined, target, true), /inheritance|changed/i);
        assert.deepEqual((await d.query(`SELECT note FROM ${parent}`)).rows, [['original']]);
      } finally {
        await c.close();
        await d.query(`DROP TABLE IF EXISTS ${child}, ${parent}`);
      }
    });

    test('postgres: grid edits require a current catalog and reject a dropped primary key', async () => {
      const c = await connect();
      const name = `grid_pk_${randomUUID().replaceAll('-', '')}`;
      const table = `${d.quoteId(cfg.schema)}.${d.quoteId(name)}`;
      try {
        await d.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, note TEXT)`);
        await d.query(`INSERT INTO ${table} VALUES (1, 'original')`);
        const r = await d.query(`SELECT * FROM ${table}`);
        const t = await editTarget(d, r.raw);
        if (typeof t === 'string') throw new Error(t);
        const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'updated' } } }, c.quoteId.bind(c), c.ph.bind(c));
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await c.query('SELECT 1 FROM pg_catalog.pg_class LIMIT 1');
        await d.query(`ALTER TABLE ${table} DROP CONSTRAINT ${d.quoteId(`${name}_pkey`)}`);
        await assert.rejects(applyEdits(c, edits, undefined, t), /transaction snapshot/i);
        assert.equal(await c.transactionStatus(), 'active');
        await c.query('ROLLBACK');
        await assert.rejects(applyEdits(c, edits, undefined, t), /primary key.*changed/i);
        assert.equal((await d.query(`SELECT note FROM ${table}`)).rows[0][0], 'original');
      } finally {
        await c.close();
        await d.query(`DROP TABLE IF EXISTS ${table}`);
      }
    });

    test('postgres: selecting a default schema excludes public and verifies that the selection took effect', async () => {
      const c = await connect();
      try {
        await c.setSchema('pg_catalog');
        assert.equal((await c.query('SELECT pg_catalog.current_schemas(false)')).rows[0][0], '{pg_catalog}');
        await assert.rejects(c.setSchema('missing_schema_' + randomUUID().replaceAll('-', '')), /schema/i);
      } finally {
        await c.close();
      }
    });

    test('postgres: inheritance and partition parents are read-only, including after a grid was opened', async () => {
      const suffix = randomUUID().replaceAll('-', '');
      const parent = d.quoteId('grid_parent_' + suffix);
      const child = d.quoteId('grid_child_' + suffix);
      const partitioned = d.quoteId('grid_partitioned_' + suffix);
      const peer = await connect();
      try {
        await d.query(`CREATE TABLE ${parent} (id INT PRIMARY KEY, status TEXT)`);
        await d.query(`INSERT INTO ${parent} VALUES (1, 'draft')`);
        const original = await d.query(`SELECT * FROM ${parent}`);
        const before = await editTarget(d, original.raw);
        if (typeof before === 'string') throw new Error(before);
        const edits = buildEdits(before, original.rows, { ...none, updates: { 0: { 1: 'reviewed' } } }, d.quoteId.bind(d), d.ph.bind(d));
        await peer.query(`CREATE TABLE public.${child} (reviewed INT) INHERITS (public.${parent})`);
        await peer.query(`INSERT INTO public.${child} VALUES (1, 'draft', 0)`);
        const combined = await d.query(`SELECT * FROM ${parent}`);
        const after = await editTarget(d, combined.raw);
        assert.match(String(after), /read only.*inheritance/i);
        await assert.rejects(applyEdits(d, edits, undefined, before), /inheritance/i);
        assert.deepEqual((await peer.query(`SELECT status FROM public.${parent} ORDER BY tableoid`)).rows, [['draft'], ['draft']]);
        await d.query(`CREATE TABLE ${partitioned} (id INT PRIMARY KEY) PARTITION BY RANGE (id)`);
        assert.match(String(await target(`SELECT * FROM ${partitioned}`)), /read only.*partitions/i);
      } finally {
        await peer.close();
        await d.query(`DROP TABLE IF EXISTS ${child}, ${parent}, ${partitioned}`);
      }
    });

    test('postgres: a replaced table is rejected before any grid edit, including insert-only batches', async () => {
      const table = `apply_oid_${randomUUID().replaceAll('-', '')}`;
      const name = `public.${d.quoteId(table)}`;
      const create = `CREATE TABLE ${name} (id INT PRIMARY KEY, note TEXT)`;
      await d.query(create);
      try {
        await d.query(`INSERT INTO ${name} VALUES (1, 'before')`);
        const r = await d.query(`SELECT * FROM ${name}`);
        const t = await editTarget(d, r.raw);
        if (typeof t === 'string') throw new Error(t);
        assert.equal(t.tableOid, (r.raw[0] as { tableID: number }).tableID);
        await d.query(`DROP TABLE ${name}`);
        await d.query(create);
        await d.query(`INSERT INTO ${name} VALUES (1, 'before')`);
        for (const changes of [
          { ...none, updates: { 0: { 1: 'must not write' } } },
          { ...none, inserts: [{ 0: '2', 1: 'must not write' }] },
        ] satisfies Changes[]) {
          const edits = buildEdits(t, r.rows, changes, d.quoteId.bind(d), d.ph.bind(d));
          await assert.rejects(applyEdits(d, edits, undefined, t), /table .* changed since the query ran/i);
        }
        assert.deepEqual((await d.query(`SELECT * FROM ${name}`)).rows, [['1', 'before']]);
      } finally {
        await d.query(`DROP TABLE ${name}`);
      }
    });

    test('postgres: a replaced column is rejected even when its name and value match the grid', async () => {
      const name = `public.${d.quoteId(`apply_column_${randomUUID().replaceAll('-', '')}`)}`;
      await d.query(`CREATE TABLE ${name} (id INT PRIMARY KEY, note TEXT)`);
      try {
        await d.query(`INSERT INTO ${name} VALUES (1, 'before')`);
        const result = await d.query(`SELECT note AS display, id FROM ${name}`);
        const t = await editTarget(d, result.raw);
        if (typeof t === 'string') throw new Error(t);
        assert.deepEqual(t.columnIds, [2, 1]);
        await d.query(`ALTER TABLE ${name} DROP COLUMN note, ADD COLUMN note TEXT DEFAULT 'before'`);
        const edits = buildEdits(t, result.rows, { ...none, updates: { 0: { 0: 'must not write' } } }, d.quoteId.bind(d), d.ph.bind(d));
        await assert.rejects(applyEdits(d, edits, undefined, t), /table .* changed since the query ran/i);
        assert.equal((await d.query(`SELECT note FROM ${name}`)).rows[0][0], 'before');
      } finally {
        await d.query(`DROP TABLE ${name}`);
      }
    });

    test('postgres: Apply never plans a query against a view swapped in under the grid table name', async () => {
      const suffix = randomUUID().replaceAll('-', '');
      const schema = d.quoteId(`grid_swap_${suffix}`), moved = d.quoteId(`grid_moved_${suffix}`);
      await d.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.t (id INT PRIMARY KEY, note TEXT);
        INSERT INTO ${schema}.t VALUES (1, 'before')`);
      try {
        const r = await d.query(`SELECT * FROM ${schema}.t`);
        const t = await editTarget(d, r.raw);
        if (typeof t === 'string') throw new Error(t);
        // A schema owner can move the table away and plant a view whose IMMUTABLE function runs when a query is planned.
        await d.query(`ALTER SCHEMA ${schema} RENAME TO ${moved}; CREATE SCHEMA ${schema}; CREATE SEQUENCE ${schema}.ran;
          CREATE FUNCTION ${schema}.hit() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.nextval('${schema}.ran'); RETURN true; END $$;
          CREATE FUNCTION ${schema}.planted() RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN ${schema}.hit(); END $$;
          CREATE VIEW ${schema}.t AS SELECT 1 AS id, 'x'::text AS note WHERE ${schema}.planted()`);
        const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'must not write' } } }, d.quoteId.bind(d), d.ph.bind(d));
        await assert.rejects(applyEdits(d, edits, undefined, t), /table .* changed since the query ran/i);
        // A sequence advance survives the rollback, so it shows whether the planted function ever ran.
        assert.equal((await d.query(`SELECT is_called FROM ${schema}.ran`)).rows[0][0], 'f');
        assert.deepEqual((await d.query(`SELECT note FROM ${moved}.t`)).rows, [['before']]);
      } finally {
        await d.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; DROP SCHEMA IF EXISTS ${moved} CASCADE`);
      }
    });

    test('postgres: grid edits honor SET ROLE on a privileged login', async () => {
      const c = await connect();
      try {
        await c.query('SET ROLE fixture_readonly');
        const r = await c.query('SELECT id, name, note FROM public.customer WHERE id = 1');
        const target = await editTarget(d, r.raw);
        if (typeof target === 'string') throw new Error(target);
        const edits = buildEdits(target, r.rows, { ...none, updates: { 0: { 2: 'role check' } } }, c.quoteId.bind(c), c.ph.bind(c));
        await assert.rejects(applyEdits(c, edits, undefined, target), /permission denied/i);
        assert.deepEqual((await d.query('SELECT note FROM public.customer WHERE id = 1')).rows, [[r.rows[0][2]]]);
        assert.equal((await c.query('SELECT current_user')).rows[0][0], 'fixture_readonly');
      } finally {
        await c.close();
      }
    });

    test('postgres: one production dispatch accepts one server statement', async () => {
      await assert.rejects(d.query('SELECT 1; SELECT 2', undefined, undefined, undefined, true), /multiple commands/i);
      assert.deepEqual((await d.query('SELECT 1', undefined, undefined, undefined, true)).rows, [['1']]);
    });

    test('postgres: a COMMIT in a failed transaction returns the ROLLBACK tag', async () => {
      const c = await connect();
      try {
        assert.equal(await status(c), 'idle');
        await c.query('BEGIN');
        assert.equal(await status(c), 'active');
        await assert.rejects(c.query('SELECT * FROM does_not_exist'));
        assert.equal(await status(c), 'failed');
        assert.equal((await c.query('COMMIT')).command, 'ROLLBACK');
        assert.equal(await status(c), 'idle');
      } finally {
        await c.close();
      }
    });

    test('postgres: cancellation uses the verified TLS session', async () => {
      const c = await connect();
      try {
        const tls = await c.query('SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid()');
        assert.match(String(tls.rows[0]?.[0]).toLowerCase(), /^(t|true)$/);
        const running = c.query(cfg.sleep).then(() => 'finished', () => 'cancelled');
        await new Promise(r => setTimeout(r, 300));
        await c.cancel();
        assert.equal(await running, 'cancelled');
        assert.equal(String((await c.query('SELECT 1')).rows[0][0]), '1');
      } finally {
        await c.close();
      }
    });

    test('postgres: cancellation rejects an untrusted fixture certificate', async () => {
      const options = await postgresOptions({ ...cfg, ssl: true, ca: wrongPgCa || undefined,
        caFingerprint: wrongPgCa ? (await readCa(wrongPgCa)).fingerprint : undefined }, cfg.password);
      await assert.rejects(cancelPostgres(options, 0, 0), /certificate|self.?signed|unable|authority/i);
    });

    test('postgres: SET LOCAL search_path ends at COMMIT and ROLLBACK', async () => {
      const c = await connect();
      try {
        await c.setSchema(cfg.schema);
        const baseline = String((await c.query('SHOW search_path')).rows[0][0]);
        await c.query('BEGIN');
        await c.query('SET LOCAL search_path TO pg_catalog');
        assert.notEqual(String((await c.query('SHOW search_path')).rows[0][0]), baseline);
        await c.query('COMMIT');
        assert.equal(String((await c.query('SHOW search_path')).rows[0][0]), baseline);
        await c.query('BEGIN');
        await c.query('SET LOCAL search_path TO pg_catalog');
        await c.query('ROLLBACK');
        assert.equal(String((await c.query('SHOW search_path')).rows[0][0]), baseline);
      } finally {
        await c.close();
      }
    });

    test('postgres: blank profile fields ignore ambient PGDATABASE and PGPASSWORD', async () => {
      const oldDatabase = process.env.PGDATABASE;
      const oldPassword = process.env.PGPASSWORD;
      try {
        process.env.PGDATABASE = cfg.database;
        const noDatabase = await open({ ...cfg, database: undefined }, cfg.password);
        try {
          assert.equal((await noDatabase.query('SELECT current_database()')).rows[0][0], cfg.user);
        } finally {
          await noDatabase.close();
        }
        process.env.PGPASSWORD = cfg.password;
        await assert.rejects(open({ ...cfg, database: cfg.database }, ''), /password|authentication|auth/i);
      } finally {
        if (oldDatabase === undefined) delete process.env.PGDATABASE;
        else process.env.PGDATABASE = oldDatabase;
        if (oldPassword === undefined) delete process.env.PGPASSWORD;
        else process.env.PGPASSWORD = oldPassword;
      }
    });
  }

  test(`${e}: lost COMMIT acknowledgement reports an uncertain outcome after one real commit`, async () => {
    const c = await connect();
    const observer = await connect();
    const table = `commit_ack_${randomUUID().replaceAll('-', '')}`;
    const q = c.quoteId.bind(c);
    const qualified = `${q(cfg.schema)}.${q(table)}`;
    try {
      await c.setSchema(cfg.schema);
      await observer.setSchema(cfg.schema);
      await c.query(`CREATE TABLE ${qualified} (id INT PRIMARY KEY, value VARCHAR(255) NOT NULL)`);
      await c.query(`INSERT INTO ${qualified} VALUES (1, 'before')`);
      const r = await c.query(`SELECT * FROM ${qualified} WHERE id = 1`);
      const t = await editTarget(c, r.raw);
      if (typeof t === 'string') throw new Error(t);
      const edits = buildEdits(t, r.rows, { ...none, updates: { 0: { 1: 'committed-once' } } }, q, c.ph.bind(c));
      const actualQuery = c.query.bind(c);
      let commits = 0;
      c.query = async (sql, params, onFetch, maxRows) => {
        if (/^\s*COMMIT\b/i.test(sql)) {
          commits++;
          await actualQuery(sql, params, onFetch, maxRows);
          throw Object.assign(new Error('simulated lost COMMIT acknowledgement'), { code: 'EPIPE' });
        }
        return actualQuery(sql, params, onFetch, maxRows);
      };
      await assert.rejects(
        applyEdits(c, edits, undefined, t),
        error => error instanceof CommitOutcomeUnknownError && /outcome|unknown/i.test(String(error)),
      );
      assert.equal(commits, 1);
      const rows = (await observer.query(`SELECT * FROM ${qualified}`)).rows;
      assert.equal(rows.length, 1);
      assert.equal(String(rows[0][0]), '1');
      assert.equal(rows[0][1], 'committed-once');
    } finally {
      await c.query(`DROP TABLE IF EXISTS ${qualified}`).catch(() => {});
      await c.close();
      await observer.close();
    }
  });

  test(`${e}: binary columns are read only even when every value is NULL`, async () => {
    const r = await d.query(e === 'postgres' ? "SELECT NULL::bytea, 'x'::text"
      : "SELECT CAST(NULL AS BINARY(4)), CAST(NULL AS CHAR(4)), 1, ST_GeomFromText('POINT(1 1)')");
    assert.deepEqual(binaryColumns(e, r.raw), e === 'postgres' ? [false, false] : [true, false, false, true]);
  });

  if (e !== 'postgres') {
    test(`${e}: FLOAT results are read-only and fractional time columns are still checked`, async () => {
      const fixture = d.quoteId(`inexact_fixture_${randomUUID().replaceAll('-', '')}`);
      let created = false;
      try {
        await d.query(`CREATE TABLE ${fixture} (id INT PRIMARY KEY, note VARCHAR(20), ratio FLOAT, taken TIME(3),
        seen DATETIME(6), stamped TIMESTAMP(3) NULL)`);
        created = true;
        await d.query(`INSERT INTO ${fixture} VALUES
          (1, 'before', 1.1, '13:14:15.250', '2024-01-02 03:04:05', '2024-01-02 03:04:05.120'),
          (2, 'before', 1.1, '13:14:15', '2024-01-02 03:04:05.000120', '2024-01-02 03:04:05')`);
        const all = await d.query(`SELECT * FROM ${fixture} ORDER BY id`);
        assert.match(String(await editTarget(d, all.raw)), /read only.*FLOAT/i);
        const read = () => d.query(`SELECT id, note, taken, seen, stamped FROM ${fixture} ORDER BY id`);
        const r = await read();
        const t = (await editTarget(d, r.raw)) as EditTarget;
        const edit = (note: string, rows = r.rows) =>
          buildEdits(t, rows, { ...none, updates: { 0: { 1: note }, 1: { 1: note } } }, d.quoteId.bind(d), d.ph.bind(d));
        await applyEdits(d, edit('after'), undefined, t);
        assert.deepEqual((await d.query(`SELECT note FROM ${fixture}`)).rows, [['after'], ['after']]);
        // `r` is now stale in a compared column.
        await assert.rejects(applyEdits(d, edit('again'), undefined, t), /no longer matches/);
        // The time columns are compared too: only their trailing fraction zeros are ignored.
        const fresh = (await read()).rows;
        await d.query(`UPDATE ${fixture} SET seen = '2024-01-02 03:04:05.5' WHERE id = 1`);
        await assert.rejects(applyEdits(d, edit('again', fresh), undefined, t), /no longer matches/);
      } finally {
        if (created) await d.query(`DROP TABLE ${fixture}`);
      }
    });

    test(`${e}: warnings are reported for result sets and DML without clearing diagnostics`, async () => {
      const c = await connect();
      try {
        await c.setSchema(cfg.schema);
        await c.query("SET SESSION sql_mode = ''");
        const result = await c.query("SELECT CAST('not numeric' AS UNSIGNED)");
        assert.equal(result.warnings, 1);
        assert.equal((await c.query('SHOW WARNINGS')).rows.length, 1);

        await c.query('CREATE TEMPORARY TABLE warning_fixture (value INT)');
        const written = await c.query("INSERT INTO warning_fixture VALUES ('not numeric')");
        assert.equal(written.affected, 1);
        assert.equal(written.warnings, 1);
        assert.equal((await c.query('SHOW WARNINGS')).rows.length, 1);
        await assert.rejects(c.query('SELECT * FROM missing_warning_fixture'));
        assert.equal((await c.query('SELECT 1')).warnings, undefined);
      } finally {
        await c.close();
      }
    });

    test(`${e}: a grid edit the server would truncate or convert is rolled back`, async () => {
      const c = await connect();
      const fixture = c.quoteId(`lenient_fixture_${randomUUID().replaceAll('-', '')}`);
      let created = false;
      try {
        await c.setSchema(cfg.schema);
        await c.query(`CREATE TABLE ${fixture} (id INT PRIMARY KEY, amount INT, code VARCHAR(3))`);
        created = true;
        await c.query(`INSERT INTO ${fixture} VALUES (1, 5, 'abc')`);
        await c.query("SET SESSION sql_mode = ''"); // a legacy server default: bad values are stored with a warning
        const r = await c.query(`SELECT * FROM ${fixture}`);
        const t = (await editTarget(c, r.raw)) as EditTarget;
        for (const cells of [{ 1: '12abc' }, { 2: 'toolong' }] as Record<string, string>[]) {
          const edits = buildEdits(t, r.rows, { ...none, updates: { 0: cells } }, c.quoteId.bind(c), c.ph.bind(c));
          await assert.rejects(applyEdits(c, edits, undefined, t), /warning/);
        }
        assert.deepEqual((await c.query(`SELECT amount, code FROM ${fixture}`)).rows.map(row => row.map(String)), [['5', 'abc']]);
      } finally {
        if (created) await c.query(`DROP TABLE ${fixture}`);
        await c.close();
      }
    });

    test(`${e}: SSL to an IP address is refused before connecting`, async () => {
      for (const ssl of [true, undefined]) {
        await assert.rejects(open({ ...cfg, host: '203.0.113.1', ssl, production: true }, cfg.password), /host name/);
      }
    });
  }

  test(`${e}: errors reject and wrong password fails`, async () => {
    await assert.rejects(d.query('SELECT * FROM does_not_exist'));
    await assert.rejects(open(cfg, 'wrong'));
  });
}
