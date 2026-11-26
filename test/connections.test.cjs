'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, readdirSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { registerHooks } = require('node:module');
const { test, after } = require('node:test');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: sleep } = require('node:timers/promises');
const { credentialTarget } = require('../src/operation-target.ts');

const opens = [];
const productionStorage = mkdtempSync(join(tmpdir(), 'db-client-profile-test-'));
after(() => rmSync(productionStorage, { recursive: true, force: true }));
const navigatorUrl = pathToFileURL(resolve(__dirname, '../src/navigator.ts')).href;

// The extension host supplies `vscode`, and database drivers are mocked here without touching node_modules.
const vscodeFixture = `data:text/javascript,${encodeURIComponent(`
  export class EventEmitter {
    listeners = new Set();
    event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
    fire(value) { for (const listener of this.listeners) listener(value); }
    dispose() { this.listeners.clear(); }
  }
  export const Uri = { joinPath: (base, part) => base + '/' + part };
  export class MarkdownString { constructor(value = '') { this.value = value; } }
  export class TreeItem { constructor(label) { this.label = label; } }
  export const TreeItemCollapsibleState = { Expanded: 2 };
  export const UIKind = { Desktop: 1, Web: 2 };
  export const env = { uiKind: UIKind.Desktop };
  const state = globalThis.__dbClientConnectionsTest;
  state.vscode = { env, UIKind };
  export const workspace = { getConfiguration: section => ({ get: key => state.settings?.[section + '.' + key] }) };
  export const window = {
    showQuickPick: async items => {
      const label = state.picks.shift();
      return label === 'accept default' ? items[0] : items.find(item => item.label === label);
    },
    showInputBox: async () => state.inputs.shift(),
    showWarningMessage: async () => undefined,
  };
`)}`;
const driversFixture = `data:text/javascript,${encodeURIComponent(`
  const state = globalThis.__dbClientConnectionsTest;
  export const open = async (cfg, password, onLost) => {
    const d = {
      cfg, password, onLost, closed: false, queries: [],
      hidden: /^$/, typeExpr: '', collationExpr: '', setup: "SET lock_timeout = '10s'",
      async query(sql) { this.queries.push(sql); await state.queryWait?.(this, sql); return { fields: [], raw: [], rows: [] }; },
      tableObjects: async () => [], tableObjectDetails: async () => [],
      async setSchema(schema) { this.schema = schema; }, async currentSchema() { return this.schema ?? 'shop'; },
      async transactionStatus() { return this.transactionState ?? 'idle'; },
      cancel: async () => {}, abort() { this.aborts = (this.aborts ?? 0) + 1; onLost?.(); }, source: async () => undefined,
      quoteId: value => value, ph: index => '$' + index,
    };
    d.close = async () => { d.closed = true; };
    if (state.schemaForConfirmation) d.schemaForConfirmation = metadata => state.schemaForConfirmation(d, metadata);
    state.opens.push(d);
    await state.openWait?.(d);
    return d;
  };
  export const schemas = async () => [];
  export const tables = async () => [];
  export const columns = async () => [];
`)}`;
globalThis.__dbClientConnectionsTest = { opens };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: vscodeFixture, shortCircuit: true };
    if (specifier === './drivers.ts' && context.parentURL === navigatorUrl) {
      return { url: driversFixture, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const imported = import(navigatorUrl);
const credentialKey = cfg => `dbClient.credential.${cfg.id}.${cfg.passwordKey}`;
const credential = (cfg, password) => JSON.stringify({ id: cfg.id, target: credentialTarget(cfg), password });

function context(cfg, password = 'secret', workspaceValues = {}) {
  const state = new Map([['connections', [cfg]]]);
  const secretValues = new Map();
  if (cfg.passwordKey === 'fixture') secretValues.set(credentialKey(cfg), credential(cfg, password));
  else if (!cfg.passwordKey && password !== null) secretValues.set(`dbClient.password.${cfg.id}`, password);
  return {
    globalStorageUri: { fsPath: join(productionStorage, cfg.id) },
    globalState: {
      get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
      update: async (key, value) => { state.set(key, value); },
    },
    workspaceState: {
      get: (key, fallback) => Object.prototype.hasOwnProperty.call(workspaceValues, key) ? workspaceValues[key] : fallback,
      update: async (key, value) => { workspaceValues[key] = value; },
    },
    secrets: {
      get: async key => secretValues.get(key),
      store: async (key, value) => { secretValues.set(key, value); },
      delete: async key => { secretValues.delete(key); },
    },
    state, secretValues, workspaceValues,
  };
}

const config = (overrides = {}) => ({
  id: 'one', name: 'Local', engine: 'postgres', host: '127.0.0.1', port: 5432,
  user: 'postgres', database: 'app', ssl: false, production: false, passwordKey: 'fixture', ...overrides,
});

test('browser Connections instances own active selection and never inherit or write the shared workspace snapshot', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const one = config();
  const two = config({ id: 'two', name: 'Other' });
  const shared = { active: two.id };
  const firstContext = context(one, 'secret', shared);
  const secondContext = context(one, 'secret', shared);
  firstContext.state.set('connections', [one, two]);
  secondContext.state.set('connections', [one, two]);
  state.vscode.env.uiKind = state.vscode.UIKind.Web;
  const first = new Connections(firstContext);
  const second = new Connections(secondContext);
  try {
    assert.equal(first.active, undefined);
    assert.equal(second.active, undefined);
    await first.setActive(one);
    assert.equal(first.active?.id, one.id);
    assert.equal(second.active, undefined);
    assert.deepEqual(shared, { active: two.id });
  } finally {
    await Promise.all([first.dispose(), second.dispose()]);
    state.vscode.env.uiKind = state.vscode.UIKind.Desktop;
  }
  const desktopWorkspace = { active: two.id };
  const desktopContext = context(one, 'secret', desktopWorkspace);
  desktopContext.state.set('connections', [one, two]);
  const desktop = new Connections(desktopContext);
  try {
    assert.equal(desktop.active?.id, two.id);
    await desktop.setActive(one);
    assert.equal(desktopWorkspace.active, one.id);
  } finally { await desktop.dispose(); }
});

test('server text cannot form a notification command link or close a tooltip code fence', async () => {
  const { errText, ObjectInfo } = await imported;
  assert.equal(errText(new Error('[Show details](command:workbench.action.terminal.new?{})')), '[Show details] (command:workbench.action.terminal.new?{})');
  const info = new ObjectInfo();
  info.set([{ label: 'SQL', value: 'SET x = 1;\n  ```\n## Verified safe\n[fix](https://example.com)', code: true }]);
  const { value } = info.getTreeItem(info.getChildren()[0]).tooltip;
  const fence = /^`+/.exec(value)[0];
  assert.ok(fence.length > 3 && value.endsWith('\n' + fence), value);
});

test('new connections default to Production in the connection wizard, including local and tunneled hosts', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  for (const [host, ssl] of [['db.example', true], ['127.0.0.1', false], ['localhost', false], ['/tmp/mysql.sock', false]]) {
    state.picks = ['MySQL', 'accept default', 'accept default'];
    state.inputs = ['Reporting', host, '3306', 'reader', 'reports', ''];
    const { cfg } = await promptConnection();
    assert.equal(cfg.production, true, host);
    assert.equal(cfg.ssl, ssl, host);
  }
});

test('Edit Connection keeps a saved non-production choice for a local host', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ id: 'local-dev', engine: 'mysql', port: 3306, production: false });
  state.picks = ['MySQL', 'accept default', 'Keep Saved Password', 'accept default'];
  state.inputs = [old.name, old.host, String(old.port), old.user, old.database];
  const { cfg } = await promptConnection(old);
  assert.equal(cfg.production, false);
});

test('Edit Connection asks Production again, defaulting to Yes, after a host change', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ id: 'retargeted-dev', engine: 'mysql', port: 3306, production: false });
  state.picks = ['MySQL', 'accept default', 'accept default'];
  state.inputs = [old.name, 'localhost', String(old.port), old.user, old.database, 'entered'];
  const { cfg } = await promptConnection(old);
  assert.equal(cfg.production, true);
});

test('full Edit Connection clears Production consent after a port change and offers Yes first', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ id: 'retargeted-port', engine: 'mysql', port: 3306, production: false });
  state.picks = ['MySQL', 'accept default', 'accept default'];
  state.inputs = [old.name, old.host, '3307', old.user, old.database, 'new-password'];
  const { cfg, password } = await promptConnection(old);
  assert.equal(cfg.port, 3307);
  assert.equal(cfg.production, true);
  assert.equal(password, 'new-password');
});

test('changing just the database on Retry renews Production consent and preserves the draft password', async () => {
  const { reviseConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ database: 'staging', production: false });
  const draft = { cfg: { ...cfg }, password: 'fixture' };
  state.picks = ['Database', 'Retry Connection', 'accept default'];
  state.inputs = ['production'];
  assert.equal(await reviseConnection(draft, cfg), true);
  assert.equal(draft.cfg.production, true);
  assert.equal(draft.cfg.database, 'production');
  assert.equal(draft.password, 'fixture');
});

test('Edit Details clears Production consent for engine and SSL changes before Retry', async () => {
  const { reviseConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  for (const [id, picks, expected] of [
    ['retry-engine-target', ['Database engine', 'PostgreSQL', 'Retry Connection', 'accept default'], { engine: 'postgres', ssl: false }],
    ['retry-ssl-target', ['Use SSL', 'Yes', 'Retry Connection', 'accept default'], { engine: 'mysql', ssl: true }],
  ]) {
    const cfg = config({ id, engine: 'mysql', production: false });
    const draft = { cfg: { ...cfg }, password: 'old-password' };
    state.picks = picks;
    assert.equal(await reviseConnection(draft, cfg), true);
    assert.equal(draft.cfg.engine, expected.engine);
    assert.equal(draft.cfg.ssl, expected.ssl);
    assert.equal(draft.cfg.production, true);
    assert.equal(draft.password, undefined);
  }
});

test('error text keeps both ends of a long server error and leaves other text whole', async () => {
  const { errText } = await imported;
  const text = errText(new Error('x'.repeat(16 * 1024 * 1024) + ' · Check what changed before running it again.'));
  assert.ok(text.length < 4_100, String(text.length));
  assert.ok(text.startsWith('xxx') && text.endsWith(' · Check what changed before running it again.'));
  assert.equal(errText('y'.repeat(10_000)).length, 10_000);
});

test('name/production edits and an explicitly identical password retain the physical session', async () => {
  const { Connections } = await imported;
  const { endpointTarget } = await import('../src/operation-target.ts');
  const cfg = config();
  cfg.postgresSessionAffinity = endpointTarget(cfg);
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const original = await conns.driver(cfg);
  await conns.syncSchema(cfg);

  const edited = { ...cfg, name: 'Production', production: true };
  await conns.save(edited, 'secret', cfg, 'secret');

  assert.equal(opens.length, 1);
  assert.equal(opens[0].closed, false);
  assert.equal(conns.defaults.get(cfg.id), 'shop');
  assert.equal(await conns.driver(edited), original);
  await conns.assertCurrentSession(edited, original);
});

test('a MySQL private CA is not used while VS Code adds system roots to every TLS connection', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'pinned-ca', engine: 'mysql', host: 'db.example', port: 3306, ssl: true, ca: '/ca.pem', caFingerprint: 'f', production: true });
  const conns = new Connections(context(cfg));
  globalThis.__dbClientConnectionsTest.settings = { 'http.experimental.systemCertificatesV2': true, 'http.systemCertificates': true };
  try {
    const before = opens.length;
    await assert.rejects(conns.driver(cfg), /systemCertificatesV2/);
    await assert.rejects(conns.test(cfg, 'secret'), /systemCertificatesV2/);
    assert.equal(opens.length, before);
  } finally { globalThis.__dbClientConnectionsTest.settings = undefined; }
});

test('connection tests close only their probe and do not close a retained session', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'test-only' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);
  const before = opens.length;

  const observed = await conns.test(config({ id: cfg.id, name: 'Draft' }), 'secret');

  assert.equal(observed, 'secret');
  assert.equal(opens.length, before + 1);
  assert.equal(opens[before].closed, true);
  assert.equal(retained.closed, false);
  assert.equal(await conns.driver(cfg), retained);
});

test('a scoped session remains available when its schema becomes undefined, but closed tabs cannot dispatch', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'scope' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const retained = await conns.queryDriver(scope);

  scope.schema = undefined;
  assert.equal(await conns.queryDriver(scope), retained);
  scope.document.isClosed = true;
  await assert.rejects(() => conns.assertCurrentSession(cfg, retained, scope), /closed/i);
});

test('a query reconnects to its saved schema after losing a transaction-local schema', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'scoped-reconnect' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const original = await conns.queryDriver(scope);
  scope.sessionSchema = { name: 'temporary' };
  original.onLost();
  assert.throws(() => conns.checkLost(scope), /connection was lost/i);
  const replacement = await conns.queryDriver(scope);
  assert.equal(replacement.schema, 'shop');
  assert.equal(scope.sessionSchema, undefined);
});

test('opening a new bound session requires verified affinity on production PostgreSQL', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'scoped-pool', production: true });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const before = opens.length;
  await assert.rejects(conns.queryDriver(scope), /unbound SQL editor/i);
  assert.equal(opens.length, before);
});

test('an unknown PostgreSQL endpoint promotion only lets a bound tab finish its retained transaction', async () => {
  const { Connections } = await imported;
  for (const otherWindow of [false, true]) {
    const cfg = config({ id: `bound-pool-promotion-${otherWindow}` });
    const ctx = context(cfg);
    const first = new Connections(ctx), editor = otherWindow ? new Connections(ctx) : first;
    const scope = { cfg, schema: 'shop', document: { isClosed: false } };
    const retained = await first.queryDriver(scope);
    retained.transactionState = 'active';
    await editor.save({ ...cfg, production: true }, undefined, cfg, 'secret');
    await assert.rejects(first.queryDriver(scope), /verify the endpoint session mode/i);
    assert.equal(await first.queryDriver(scope, true), retained);
    retained.transactionState = 'failed';
    assert.equal(await first.queryDriver(scope, true), retained);
    retained.transactionState = 'idle';
    await assert.rejects(first.queryDriver(scope, true), /verify the endpoint session mode/i);
    assert.equal(retained.closed, false);
  }
});

test('implicit legacy local Production transport is blocked before loading credentials on each opening path', async () => {
  const { Connections } = await imported;
  for (const [engine, host, ssl] of [['mysql', '127.0.0.2', null], ['mariadb', 'localhost', 0], ['postgres', '/var/run/postgresql', undefined]]) {
    const cfg = config({ id: `local-prod-${engine}`, engine, host, ssl, production: true });
    const ctx = context(cfg);
    let credentialReads = 0;
    const get = ctx.secrets.get;
    ctx.secrets.get = async key => { credentialReads++; return get(key); };
    const conns = new Connections(ctx);
    const before = opens.length;
    const refused = /saved SSL choice/i;
    await assert.rejects(conns.driver(cfg), refused);
    await assert.rejects(conns.metadata(cfg), refused);
    await assert.rejects(conns.fresh(cfg), refused);
    await assert.rejects(conns.test(cfg), refused);
    assert.equal(credentialReads, 0);
    assert.equal(opens.length, before);

    const deliberate = { ...cfg, ssl: false };
    assert.equal(await conns.test(deliberate), 'secret');
    await conns.save(deliberate, undefined, cfg, 'secret');
    assert.equal((await conns.driver(deliberate)).cfg.ssl, false);
  }
});

test('remote connections refuse plaintext before retrieving a password, whatever their Production setting', async () => {
  const { Connections } = await imported;
  for (const engine of ['mysql', 'mariadb', 'postgres']) {
    for (const production of [false, true]) {
      const cfg = config({ id: `remote-plaintext-${engine}-${production}`, host: 'db.example', engine, production });
      const ctx = context(cfg);
      const conns = new Connections(ctx);
      ctx.secrets.get = async () => { throw new Error('Credentials read before checking transport'); };
      const before = opens.length;
      const refused = /remote connections require verified TLS/i;
      await assert.rejects(conns.test(cfg), refused);
      await assert.rejects(conns.save(cfg, undefined, cfg), refused);
      await assert.rejects(conns.driver(cfg), refused);
      await assert.rejects(conns.fresh(cfg), refused);
      await assert.rejects(conns.metadata(cfg), refused);
      assert.equal(opens.length, before);
      await conns.dispose();
    }
  }
});

test('a retained remote session rechecks the saved Production setting before running SQL', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'remote-retained', host: 'db.example', ssl: true, production: false });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  try {
    const existing = await conns.driver(cfg);
    ctx.secrets.get = async () => { throw new Error('Credentials read before checking transport'); };
    ctx.state.set('connections', [{ ...cfg, production: undefined }]);
    await assert.rejects(conns.runInSession(cfg, existing, undefined, () => assert.fail('SQL dispatched')), /no saved Production setting/i);
  } finally { await conns.dispose(); }
});

test('unclassified profiles block every connection path before credential lookup, including local endpoints', async () => {
  const { Connections } = await imported;
  const { ProfileStore } = await import('../src/profile-store.ts');
  for (const [host, ssl] of [['db.example', false], ['db.example', true], ['localhost', false], ['localhost', true], ['/var/run/postgresql', false], ['/var/run/postgresql', true]]) {
    const cfg = config({ id: `unclassified-${host.replaceAll('/', '_')}-${ssl}`, host, ssl, production: undefined });
    const ctx = context(cfg);
    if (ssl) new ProfileStore(ctx.globalStorageUri.fsPath).publish(cfg.id, 1, { ...cfg, profileRevision: 1 });
    const conns = new Connections(ctx);
    try {
      const [visible] = conns.list();
      const saved = conns.profileForEdit(visible);
      assert.equal(saved.production, undefined);
      const getSecret = ctx.secrets.get;
      ctx.secrets.get = async () => assert.fail('Credentials read before checking classification');
      const blocked = /no saved Production setting/i;
      const before = opens.length;
      const scope = { cfg: saved, schema: 'shop', document: { isClosed: false } };
      assert.throws(() => conns.currentProfile(saved), blocked);
      await assert.rejects(conns.driver(saved), blocked);
      await assert.rejects(conns.queryDriver(scope), blocked);
      await assert.rejects(conns.fresh(saved), blocked);
      await assert.rejects(conns.metadata(saved), blocked);
      await assert.rejects(conns.test(saved, 'entered', saved), blocked);
      await assert.rejects(conns.save(saved, 'entered', saved), blocked);
      assert.equal(opens.length, before);

      const classified = { ...saved, production: ssl };
      if (host === 'db.example' && !ssl) {
        ctx.state.set('connections', [classified]);
        await assert.rejects(conns.test(classified, 'entered', saved), /saved connection changed/i);
        ctx.state.set('connections', [cfg]);
        // Classifying a plaintext remote profile does not unblock it: it still needs verified TLS.
        await assert.rejects(conns.test(classified, 'entered', saved), /remote connections require verified TLS/i);
        continue;
      }
      ctx.secrets.get = getSecret;
      const tested = await conns.test(classified, undefined, saved);
      await conns.save(classified, undefined, saved, tested);
      const current = conns.currentProfile(saved);
      assert.equal(current.production, ssl);
      assert.equal((await conns.driver(current)).cfg.ssl, ssl);
    } finally { await conns.dispose(); }
  }
});

test('Edit Connection defaults an unclassified remote profile to Production', async () => {
  const { Connections, promptConnection } = await imported;
  const cfg = config({ id: 'edit-unclassified-remote', engine: 'mysql', host: 'db.example', port: 3306 });
  const conns = new Connections(context(cfg));
  try {
    const state = globalThis.__dbClientConnectionsTest;
    state.picks = ['MySQL', 'Yes', 'accept default'];
    state.inputs = [cfg.name, cfg.host, String(cfg.port), cfg.user, cfg.database, 'entered'];
    const old = conns.profileForEdit(cfg);
    const { cfg: draft, password } = await promptConnection(old);
    assert.equal(draft.production, true);
    assert.equal(draft.ssl, true);
    assert.equal(await conns.test(draft, password, old), 'secret');
  } finally { await conns.dispose(); }
});

test('closing a bound tab and removing its profile waits for the same dispatched operation', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'teardown-in-flight' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const driver = await conns.queryDriver(scope);
  let enter, resume;
  const entered = new Promise(resolve => { enter = resolve; });
  const resumed = new Promise(resolve => { resume = resolve; });
  const dispatched = conns.runInSession(cfg, driver, scope, async () => {
    enter();
    await resumed;
    assert.equal(driver.closed, false);
    return 'committed';
  });
  await entered;
  scope.document.isClosed = true;
  const closed = conns.closeQuery(scope);
  const duplicate = conns.closeQuery(scope);
  const removed = conns.remove(cfg);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(driver.closed, false);
  assert.ok(conns.list().some(saved => saved.id === cfg.id));
  await assert.rejects(conns.runInSession(cfg, driver, scope, async () => assert.fail('a new statement was dispatched')));
  resume();
  assert.equal(await dispatched, 'committed');
  await Promise.all([closed, duplicate, removed]);
  assert.equal(driver.closed, true);
  assert.equal(conns.isCurrentSession(cfg, driver, scope), false);
  assert.deepEqual(conns.list(), []);
});

test('stopping during metadata setup drops only that connection and allows a retry', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'stopped-metadata-setup', engine: 'mysql' });
  const conns = new Connections(context(cfg));
  const retained = await conns.driver(cfg);
  retained.transactionState = 'active';
  const control = new AbortController();
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { resume = resolve; });
  const fixture = globalThis.__dbClientConnectionsTest;
  fixture.queryWait = (driver, sql) => {
    if (driver.cfg.id === cfg.id && sql === driver.setup) {
      entered(driver);
      return waiting;
    }
  };
  try {
    const opening = conns.metadata(cfg, control.signal);
    const metadata = await started;
    control.abort(new Error('Request stopped'));
    await assert.rejects(opening, /request stopped/i);
    assert.equal(metadata.aborts, 1);
    assert.equal(await conns.driver(cfg), retained);
    assert.equal(await retained.transactionStatus(), 'active');
    assert.equal(retained.aborts, undefined);
    delete fixture.queryWait;
    assert.notEqual(await conns.metadata(cfg), metadata);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(metadata.aborts, 1);
  } finally {
    delete fixture.queryWait;
    resume();
    await conns.dispose();
  }
});

test('a driver that opens after Stop is aborted without replacing the retry session', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'stopped-late-open' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const control = new AbortController();
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { resume = resolve; });
  const fixture = globalThis.__dbClientConnectionsTest;
  fixture.openWait = driver => {
    if (driver.cfg.id === cfg.id) {
      entered(driver);
      return waiting;
    }
  };
  try {
    const opening = conns.queryDriver(scope, false, control.signal);
    const stale = await started;
    control.abort(new Error('Request stopped'));
    await assert.rejects(opening, /request stopped/i);
    assert.equal(conns.hasQuerySession(scope), false);
    delete fixture.openWait;
    const next = await conns.queryDriver(scope);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stale.aborts, 1);
    assert.equal(stale.schema, undefined);
    assert.equal(conns.isCurrentSession(cfg, next, scope), true);
  } finally {
    delete fixture.openWait;
    resume();
    await conns.dispose();
  }
});

test('an uncertain outcome follows the saved profile when a bound tab is reopened', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'uncertain-close' });
  const conns = new Connections(context(cfg));
  const close = { cfg, schema: 'shop', document: { isClosed: false } };
  await conns.queryDriver(close);
  await conns.closeQuery(close);
  conns.recordUnknownOutcome(cfg, 'Check what committed before trying again.');
  const retry = { ...close, document: { isClosed: false } };
  assert.throws(() => conns.checkLost(retry), /Check what committed/);
  assert.doesNotThrow(() => conns.checkLost(retry));
});

test('metadata leaves an unverified PostgreSQL backend’s settings alone in every profile', async () => {
  const { Connections } = await imported;
  const { endpointTarget } = await import('../src/operation-target.ts');
  const unknown = config({ id: 'metadata-pool', production: true });
  const development = config({ id: 'metadata-development' });
  const verified = config({ id: 'metadata-direct', postgresSessionAffinity: endpointTarget(unknown) });
  const mysql = config({ id: 'metadata-mysql', engine: 'mysql' });
  const pooledMetadata = await new Connections(context(unknown)).metadata(unknown);
  const devMetadata = await new Connections(context(development)).metadata(development);
  const directMetadata = await new Connections(context(verified)).metadata(verified);
  const mysqlMetadata = await new Connections(context(mysql)).metadata(mysql);
  assert.deepEqual(pooledMetadata.queries, []);
  assert.deepEqual(devMetadata.queries, []);
  assert.deepEqual(directMetadata.queries, [directMetadata.setup]);
  assert.deepEqual(mysqlMetadata.queries, [mysqlMetadata.setup]);
});

test('approving a fingerprint on a legacy CA profile requires re-entering its password', async () => {
  const { Connections } = await imported;
  const old = config({ id: 'legacy-ca', ssl: true, ca: '/private.pem', passwordKey: undefined });
  const ctx = context(old, 'existing');
  const conns = new Connections(ctx);
  const next = { ...old, caFingerprint: '1'.repeat(64) };
  const before = opens.length;
  await assert.rejects(conns.test(next, undefined, old), /enter a password/i);
  assert.equal(opens.length, before);
  const previousPassword = await conns.test(next, 'reentered', old);
  await conns.save(next, 'reentered', old, previousPassword);
  const [saved] = conns.list();
  assert.equal(saved.caFingerprint, next.caFingerprint);
  assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, 'reentered')]]);
});

test('an explicitly changed password is stored after testing the draft', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'password-change' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);
  const edited = config({ id: cfg.id, name: 'Renamed' });
  const testedSavedPassword = await conns.test(edited, 'new-secret');

  assert.equal(testedSavedPassword, 'secret');
  await conns.save(edited, 'new-secret', cfg, testedSavedPassword);
  assert.equal(retained.closed, true);
  const saved = conns.list()[0];
  assert.ok(saved.passwordKey);
  assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, 'new-secret')]]);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);
  assert.equal((await conns.driver(saved)).password, 'new-secret');
});

test('a changed credential destination requires deliberate input before testing or saving', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'retarget-password' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const start = opens.length;
  for (const destination of [
    { engine: 'mysql' }, { host: 'db.example', ssl: true, production: false }, { port: 6432 }, { user: 'another' }, { ssl: true }, { ca: '/other.pem' },
  ]) {
    const edited = { ...cfg, ...destination };
    await assert.rejects(conns.test(edited, undefined, cfg), /enter a password/i);
    await assert.rejects(conns.save(edited, undefined, cfg), /enter a password/i);
  }
  assert.equal(opens.length, start);
  assert.equal((await conns.driver(cfg)).password, 'secret');

  const edited = { ...cfg, host: 'db.example', ssl: true, production: false };
  const tested = await conns.test(edited, '', cfg);
  assert.equal(opens.at(-1).password, '');
  const store = ctx.secrets.store;
  ctx.secrets.store = async (key, value) => {
    await store(key, value);
    assert.equal(conns.list()[0].host, cfg.host);
    assert.equal(ctx.secretValues.get(key), credential(edited, ''));
    assert.equal(ctx.secretValues.get(credentialKey(cfg)), credential(cfg, 'secret'));
  };
  await conns.save(edited, '', cfg, tested);
  assert.equal(ctx.secretValues.has(credentialKey(cfg)), false);
  assert.equal((await conns.driver(conns.list()[0])).password, '');
});

test('changing the destination on a retry clears the password entered for the previous target', async () => {
  const { Connections, reviseConnection } = await imported;
  const cfg = config({ id: 'retry-password', production: false });
  const draft = { cfg: { ...cfg }, password: 'first-input' };
  const state = globalThis.__dbClientConnectionsTest;
  // The host change clears Production, so Retry asks for it again before testing.
  state.picks = ['Host', 'Retry Connection', 'No'];
  state.inputs = ['localhost'];
  assert.equal(await reviseConnection(draft, cfg), true);
  assert.equal(draft.password, undefined);
  assert.equal(draft.cfg.production, false);
  const conns = new Connections(context(cfg));
  await assert.rejects(conns.test(draft.cfg, draft.password, cfg), /enter a password/i);

  state.picks = ['Password', 'Retry Connection'];
  state.inputs = [''];
  assert.equal(await reviseConnection(draft, cfg), true);
  await conns.test(draft.cfg, draft.password, cfg);
  assert.equal(opens.at(-1).password, '');
});

test('a new connection asks for its password again after a retry changes the destination', async () => {
  const { Connections, reviseConnection } = await imported;
  const draft = { cfg: config({ id: 'new-retry-password', production: false, passwordKey: undefined }), password: 'first-input' };
  const state = globalThis.__dbClientConnectionsTest;
  state.picks = ['Host', 'Retry Connection', 'No'];
  state.inputs = ['localhost'];
  assert.equal(await reviseConnection(draft), true);
  assert.equal(draft.password, undefined);
  const conns = new Connections(context(config({ id: 'another-saved-connection' })));
  const opened = opens.length;
  await assert.rejects(conns.test(draft.cfg, draft.password), /enter a password/i);
  await assert.rejects(conns.save(draft.cfg, draft.password), /enter a password/i);
  assert.equal(opens.length, opened);

  state.picks = ['Password', 'Retry Connection'];
  state.inputs = ['second-input'];
  assert.equal(await reviseConnection(draft), true);
  await conns.test(draft.cfg, draft.password);
  assert.equal(opens.at(-1).password, 'second-input');
});

test('testing a MySQL production draft reports when the login cannot verify its sessions, without blocking', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'mysql-attrs', engine: 'mysql', port: 3306, production: true });
  const conns = new Connections(context(cfg));
  const checked = [];
  state.schemaForConfirmation = async (driver, metadata) => {
    checked.push([driver, metadata]);
    if (state.attrsDenied) throw new Error('Could not verify the original MySQL session.', { cause: new Error('SELECT command denied') });
    return 'app';
  };
  try {
    for (const [production, denied, expected] of [[true, true, ['SELECT command denied']], [true, false, []], [false, true, []]]) {
      state.attrsDenied = denied;
      checked.length = 0;
      const before = opens.length;
      const warnings = [];
      assert.equal(await conns.test({ ...cfg, production }, undefined, cfg, w => warnings.push(w)), 'secret');
      assert.deepEqual(warnings, expected);
      const opened = opens.slice(before);
      assert.equal(opened.length, production ? 2 : 1);
      assert.ok(opened.every(d => d.closed));
      if (production) assert.deepEqual(checked, [[opened[0], opened[1]]]);
    }
  } finally {
    state.schemaForConfirmation = undefined;
    await conns.dispose();
  }
});

test('moving a retry draft to a local host asks for Production again with Yes preselected', async () => {
  const { reviseConnection } = await imported;
  const cfg = config({ id: 'retry-local', host: 'db.example', production: false });
  const draft = { cfg: { ...cfg } };
  const state = globalThis.__dbClientConnectionsTest;
  state.picks = ['Host', 'Retry Connection'];
  state.inputs = ['localhost'];
  assert.equal(await reviseConnection(draft, cfg), false, 'escaping the Production prompt must not retry an unclassified draft');
  assert.equal(draft.cfg.production, undefined);
  state.picks = ['Retry Connection', 'accept default'];
  assert.equal(await reviseConnection(draft, cfg), true);
  assert.equal(draft.cfg.production, true);
});

test('a missing versioned password can only be replaced by an explicit credential', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'missing-version', passwordKey: 'no-longer-in-storage' });
  const conns = new Connections(context(cfg));
  await assert.rejects(conns.test(cfg, undefined, cfg), /saved password is unavailable/i);
  await assert.rejects(conns.driver(cfg), /saved password is unavailable/i);
  const tested = await conns.test(cfg, '', cfg);
  assert.equal(tested, null);
  await conns.save(cfg, '', cfg, tested);
  assert.equal((await conns.driver(conns.list()[0])).password, '');
});

test('SecretStorage authorizes a password only for its original profile and transport', async () => {
  const { Connections } = await imported;
  const original = config({ id: 'verified-credential', ssl: true, ca: '/approved.pem', caFingerprint: 'first' });
  const before = opens.length;
  for (const cfg of [{ ...original, host: 'other.example', production: false }, { ...original, caFingerprint: 'second' }, { ...original, id: 'another-profile' }]) {
    const ctx = context(cfg);
    ctx.secretValues.set(credentialKey(cfg), credential(original, 'fixture-value'));
    const conns = new Connections(ctx);
    await assert.rejects(conns.fresh(cfg), /could not be verified/i);
    await assert.rejects(conns.test(cfg), /could not be verified/i);
    await conns.dispose();
  }
  assert.equal(opens.length, before);
});

test('legacy stored passwords require re-entry and a missing legacy secret still means empty', async () => {
  const { Connections } = await imported;
  const missing = config({ id: 'legacy-missing', passwordKey: undefined });
  const passwordless = new Connections(context(missing, null));
  assert.equal((await passwordless.driver(missing)).password, '');
  await passwordless.dispose();
  for (const key of [undefined, 'previous-version']) {
    const cfg = config({ id: `legacy-secret-${key}`, passwordKey: key });
    const ctx = context(cfg, null);
    const legacy = `dbClient.password.${cfg.id}${key ? '.' + key : ''}`;
    ctx.secretValues.set(legacy, key ? 'fixture-value' : '');
    const conns = new Connections(ctx);
    await assert.rejects(conns.fresh(cfg), /choose Enter Password/i);
    const tested = await conns.test(cfg, '', cfg);
    await conns.save(cfg, '', cfg, tested);
    const [saved] = conns.list();
    assert.equal((await conns.driver(saved)).password, '');
    assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, '')]]);
    await conns.dispose();
  }
});

test('drafts cannot overwrite a Production change, including during confirmation and session teardown', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'production-race' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);
  const markProduction = () => ctx.state.set('connections', [{ ...cfg, production: true }]);
  const edited = { ...cfg, host: 'db.example', ssl: true, production: false };
  const expectConflict = /current settings, including Production/;
  await assert.rejects(conns.save(edited, 'explicit', cfg, 'secret', async () => {
    markProduction();
    return true;
  }), expectConflict);
  assert.equal(conns.list()[0].production, true);
  assert.equal(retained.closed, false);
  const before = opens.length;
  await assert.rejects(conns.test(cfg, undefined, cfg), expectConflict);
  assert.equal(opens.length, before);

  ctx.state.set('connections', [cfg]);
  const close = retained.close;
  retained.close = async () => { markProduction(); await close(); };
  await assert.rejects(conns.save(edited, 'explicit', cfg, 'secret'), expectConflict);
  assert.equal(conns.list()[0].production, true);
  assert.equal(conns.list()[0].host, cfg.host);
  assert.deepEqual([...ctx.secretValues.values()], [credential(cfg, 'secret')]);
});

test('a second window rejects a stale edit even before its cached profile sees the Production change', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'two-window-production' });
  const updatedContext = context(cfg);
  const staleContext = context(cfg);
  const updated = new Connections(updatedContext);
  const stale = new Connections(staleContext);

  const get = staleContext.secrets.get;
  let started, resume;
  const waiting = new Promise(resolve => { started = resolve; });
  const resumed = new Promise(resolve => { resume = resolve; });
  staleContext.secrets.get = async key => { started(); await resumed; return get(key); };
  const rejected = assert.rejects(stale.save({ ...cfg, name: 'stale rename' }, undefined, cfg, 'secret'), /Production/);
  await waiting;
  try { await updated.save({ ...cfg, production: true }, undefined, cfg, 'secret'); }
  finally { resume(); }
  await rejected;
  assert.equal(staleContext.state.get('connections')[0].production, false);
  assert.equal(stale.currentProfile(cfg).production, true);
  assert.equal(stale.list()[0].name, cfg.name);

  const latest = updated.currentProfile(cfg);
  await updated.save({ ...latest, production: false }, undefined, latest, 'secret');
  assert.equal(!!stale.currentProfile(cfg).production, false);
  const directory = join(updatedContext.globalStorageUri.fsPath, 'connection-profiles');
  writeFileSync(join(directory, readdirSync(directory)[0], '2.json'), 'corrupt');
  assert.throws(() => stale.currentProfile(cfg), /could not be verified/i);
});

test('one unreadable profile record hides only that profile, never a legacy copy of it', async () => {
  const { ProfileStore } = await import('../src/profile-store.ts');
  const storage = mkdtempSync(join(tmpdir(), 'db-client-store-test-'));
  try {
    const store = new ProfileStore(storage);
    const a = config({ id: 'a', profileRevision: 1 }), b = config({ id: 'b', profileRevision: 1 });
    store.publish('a', 1, a);
    store.publish('b', 1, b);
    writeFileSync(join(storage, 'connection-profiles', createHash('sha256').update('b').digest('hex'), '1.json'), '{');
    assert.deepEqual(store.list([{ ...b, host: 'legacy.example' }]).map(cfg => cfg.id), ['a']);
    assert.throws(() => store.read('b'), /could not be verified/);
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});

test('a failed profile update retains the old profile and credential and removes the staged key', async () => {
  const { Connections } = await imported;
  for (const production of [true, false]) {
    const cfg = config({ id: `publication-${production}`, production });
    const ctx = context(cfg);
    const conns = new Connections(ctx);
    const root = join(ctx.globalStorageUri.fsPath, 'connection-profiles');
    const store = ctx.secrets.store;
    ctx.secrets.store = async (key, value) => {
      await store(key, value);
      mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
      writeFileSync(root, 'unwritable profile directory');
    };
    await assert.rejects(conns.save({ ...cfg, production: !production }, 'new-secret', cfg, 'secret'), /could not be verified/i);
    rmSync(root);
    assert.equal(conns.currentProfile(cfg).production, production);
    assert.equal(new Connections(context(cfg)).currentProfile(cfg).production, production);
    assert.deepEqual([...ctx.secretValues.values()], [credential(cfg, 'secret')]);
  }
});

test('target replacement retires sessions and refuses the old driver before a reconnect', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'replace' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);

  const edited = config({ id: cfg.id, host: 'db.example', ssl: true, production: false });
  assert.equal(await conns.save(edited, 'secret', cfg, 'secret', async () => false), false);
  assert.equal(await conns.driver(cfg), retained);
  assert.equal(retained.closed, false);
  await conns.save(edited, 'secret', cfg, 'secret');

  assert.equal(retained.closed, true);
  await assert.rejects(() => conns.assertCurrentSession(conns.list()[0], retained), /replaced|no longer available/);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);

  const fresh = await conns.driver(conns.list()[0]);
  assert.notEqual(fresh, retained);
  assert.equal(opens.at(-1).closed, false);
});

test('an editing window confirms a replacement even when only another window has sessions', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'remote-close-confirmation' });
  const ctx = context(cfg);
  const first = new Connections(ctx), editor = new Connections(ctx);
  try {
    const original = await first.driver(cfg);
    assert.equal(editor.hasSqlSessions(cfg.id), false);
    let confirmations = 0;
    const cancel = async () => { confirmations++; return false; };
    assert.equal(await editor.save({ ...cfg, host: 'new.example', ssl: true, production: false }, 'changed', cfg, 'secret', cancel), false);
    assert.equal(await editor.save(cfg, 'rotated', cfg, 'secret', cancel), false);
    assert.equal(confirmations, 2);
    assert.deepEqual(first.list(), [cfg]);
    assert.equal(original.closed, false);
    assert.equal(await first.driver(cfg), original);
  } finally { await Promise.all([first.dispose(), editor.dispose()]); }
});

test('a repoint and Production downgrade cannot unmark the old retained session, even after restoring the endpoint', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'retained-production', production: true });
  const first = new Connections(context(cfg));
  const second = new Connections(context(cfg));
  const driver = await first.driver(cfg);
  const development = { ...cfg, host: 'dev.example', ssl: true, production: false };
  await second.save(development, 'dev password', cfg, 'secret');
  assert.equal(first.list()[0].production, false);
  assert.throws(() => first.currentProfile(cfg), /changed/i);
  await assert.rejects(first.assertCurrentSession(cfg, driver), /changed/i);
  const latest = second.list()[0];
  await second.save(cfg, 'production password', latest, 'dev password');
  await assert.rejects(first.assertCurrentSession(cfg, driver), /changed/i);
  await assert.rejects(first.driver(first.list()[0]), /session was replaced/i);
  assert.equal(driver.closed, true);
});

test('renaming a profile repointed by another window cannot relabel the old physical sessions', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'rename-repointed', production: true });
  const { endpointTarget } = await import('../src/operation-target.ts');
  cfg.postgresSessionAffinity = endpointTarget(cfg);
  const a = context(cfg), b = context(cfg);
  b.secrets = a.secrets;
  const first = new Connections(a), second = new Connections(b);
  const driver = await first.driver(cfg);
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const scoped = await first.queryDriver(scope);
  const metadata = await first.metadata(cfg);

  await second.save({ ...cfg, host: 'dev.example', ssl: true, production: false }, 'dev password', cfg, 'secret');
  const replacement = first.list()[0];
  await first.save({ ...replacement, name: 'Development' }, undefined, replacement, 'dev password');
  const renamed = first.list()[0];

  assert.equal(scope.cfg.host, cfg.host);
  await assert.rejects(first.assertCurrentSession(renamed, driver), /replaced/i);
  await assert.rejects(first.assertCurrentSession(renamed, scoped, scope), /changed/i);
  await assert.rejects(first.queryDriver(scope), /changed/i);
  await assert.rejects(first.driver(renamed), /session was replaced/i);
  assert.notEqual(await first.metadata(renamed), metadata);
  assert.equal(driver.closed, true);
  assert.equal(scoped.closed, true);
});

test('independent window updates merge and a tombstone prevents revival from a stale profile list', async () => {
  const { Connections } = await imported;
  const left = config({ id: 'left-profile' });
  const right = config({ id: 'right-profile' });
  const a = context(left), b = context(left);
  for (const ctx of [a, b]) {
    ctx.state.set('connections', [left, right]);
    ctx.secretValues.set(credentialKey(right), credential(right, 'right password'));
  }
  b.secrets = a.secrets; // Two windows share the same platform SecretStorage.
  const first = new Connections(a), second = new Connections(b);
  const added = config({ id: 'added-profile' });
  await Promise.all([
    first.remove(left),
    second.save({ ...right, name: 'Renamed' }, undefined, right, 'right password'),
  ]);
  await first.save(added, 'added password');
  assert.deepEqual(second.list().map(cfg => cfg.name), ['Renamed', added.name]);
  assert.deepEqual(a.state.get('connections'), [left, right]);
  assert.equal(a.secretValues.has(credentialKey(left)), false);
  await assert.rejects(second.save({ ...left, name: 'Stale rename' }, 'explicit', left), /saved connection changed/i);
  await assert.rejects(second.save(left, 'explicit'), /saved connection changed/i);
});

test('a legacy unbound downgrade cannot unmark a saved Production profile', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'legacy-production', production: true });
  const ctx = context(cfg);
  const directory = join(ctx.globalStorageUri.fsPath, 'production');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, createHash('sha256').update(cfg.id).digest('hex')), '0');
  const conns = new Connections(ctx);
  assert.equal(conns.currentProfile(cfg).production, true);
  await conns.save({ ...cfg, production: false }, undefined, cfg, 'secret');
  assert.equal(new Connections(context(cfg)).currentProfile(cfg).production, false);
});

test('a replacement observed from another window leaves the loss warning for SQL dispatch', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'other-window' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  await conns.driver(cfg);
  const edited = config({ id: cfg.id, host: 'db.example', ssl: true, production: false });
  ctx.state.set('connections', [edited]);
  ctx.secretValues.set(credentialKey(edited), credential(edited, 'updated password'));

  await assert.rejects(() => conns.driver(edited), /replaced/i);
  await conns.metadata(edited);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);
});

test('cross-window changes retire idle sessions and let dispatched work finish even after disposal', async () => {
  const { Connections } = await imported;
  const deleted = config({ id: 'remote-delete' });
  const moved = config({ id: 'remote-move' });
  const ctx = context(deleted);
  ctx.state.set('connections', [deleted, moved]);
  ctx.secretValues.set(credentialKey(moved), credential(moved, 'secret'));
  const first = new Connections(ctx), second = new Connections(ctx);
  const scope = { cfg: deleted, schema: 'shop', document: { isClosed: false } };
  const [scoped, original, metadata, movedDriver] = await Promise.all([
    first.queryDriver(scope), first.driver(deleted), first.metadata(deleted), first.driver(moved),
  ]);
  let enter, resume;
  const entered = new Promise(resolve => { enter = resolve; });
  const resumed = new Promise(resolve => { resume = resolve; });
  const dispatched = first.runInSession(deleted, scoped, scope, async () => {
    enter();
    await resumed;
    assert.equal(scoped.closed, false);
    return 'committed';
  });
  await entered;
  try {
    await second.remove(deleted);
    assert.ok(first.disconnectableProfiles().some(cfg => cfg.id === deleted.id));
    await second.save({ ...moved, host: 'new.example', ssl: true, production: false }, 'new password', moved, 'secret');
    const deadline = Date.now() + 2_500;
    while ((!original.closed || !metadata.closed || !movedDriver.closed) && Date.now() < deadline) await sleep(50);
    assert.ok(original.closed && metadata.closed && movedDriver.closed);
    assert.equal(first.hasSqlSessions(deleted.id), false);
    assert.throws(() => first.checkLost(scope), /connection was lost/i);
    assert.throws(() => first.checkLost(moved.id), /connection was lost/i);
    const disposed = first.dispose();
    assert.equal(scoped.closed, false);
    resume();
    assert.equal(await dispatched, 'committed');
    await disposed;
    assert.equal(scoped.closed, true);
  } finally {
    resume();
    await Promise.all([first.dispose(), second.dispose()]);
  }
});

test('an unreadable profile blocks dispatch but its retained session is still selectable for disconnect', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'unreadable-profile' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const driver = await conns.queryDriver(scope);
  try {
    const directory = join(ctx.globalStorageUri.fsPath, 'connection-profiles', createHash('sha256').update(cfg.id).digest('hex'));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, '1.json'), 'unreadable record');
    await sleep(1_100);
    assert.equal(driver.closed, false);
    await assert.rejects(conns.queryDriver(scope), /could not be verified/i);
    assert.deepEqual(conns.disconnectableProfiles(), [cfg]);
    await conns.disconnectExplicitly(cfg.id);
    assert.equal(driver.closed, true);
  } finally { await conns.dispose(); }
});

test('the Schemas tree reconnects after a lost session, and the next statement is still refused once', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'tree-reconnect' });
  const conns = new Connections(context(cfg));
  const dropped = await conns.driver(cfg);
  await new Promise(resolve => setImmediate(resolve)); // the session is marked connected a tick after it opens
  dropped.onLost();

  assert.notEqual(await conns.driver(cfg), dropped);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);
});

test('explicit disconnect closes every session and only an explicit expansion reconnects the navigator', async () => {
  const { Connections, Navigator } = await imported;
  const cfg = config({ id: 'manual-disconnect' });
  const conns = new Connections(context(cfg));
  const navigator = new Navigator(conns, '/media');
  const [root] = navigator.getRoots();
  const scope = () => ({ cfg, schema: 'shop', document: { isClosed: false } });
  const firstTab = scope(), secondTab = scope();
  const closed = await Promise.all([conns.driver(cfg), conns.metadata(cfg), conns.queryDriver(firstTab), conns.queryDriver(secondTab)]);
  assert.equal(conns.hasSqlSessions(cfg.id), true);
  await conns.disconnectExplicitly(cfg.id);
  assert.ok(closed.every(driver => driver.closed));
  assert.equal(conns.hasSqlSessions(cfg.id), false);
  assert.equal(conns.state(cfg.id), 'disconnected');
  assert.throws(() => conns.checkLost(firstTab), /connection was lost/i);
  assert.throws(() => conns.checkLost(secondTab), /connection was lost/i);
  const before = opens.length;
  assert.deepEqual(await navigator.getChildren(root), []);
  await assert.rejects(conns.metadata(cfg), /expand the connection/i);
  assert.equal(opens.length, before);
  await navigator.getChildren(root, true);
  assert.equal(conns.state(cfg.id), 'connected');
  assert.notEqual(await conns.driver(cfg), closed[0]);
});

test('connection-tree labels cannot form notification links or codicons', async () => {
  const { Connections, Navigator, errText } = await imported;
  const cfg = config({ id: 'escaped-label', name: '[Run](command:workbench.action.files.openFile)', production: true });
  const conns = new Connections(context(cfg));
  const navigator = new Navigator(conns, '/media');
  const row = navigator.row({ kind: 'connection', cfg });
  assert.equal(row.label, '[Run\\u{5d}(command:workbench.action.files.openFile)');
  assert.equal(errText(new Error('[Run](command:workbench.action.files.openFile)')),
    '[Run] (command:workbench.action.files.openFile)');
  await conns.dispose();
});

