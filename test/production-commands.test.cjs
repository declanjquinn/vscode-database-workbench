'use strict';

const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { before, test } = require('node:test');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const state = {
  commands: new Map(),
  applyMode: 'committed',
  applyCalls: 0,
  backendWrites: 0,
  insertParams: [],
  queryCalls: [],
  results: undefined,
};

const fixture = source => `data:text/javascript,${encodeURIComponent(source)}`;
const extensionUrl = pathToFileURL(resolve(__dirname, '../src/extension.ts')).href;

const vscodeFixture = fixture(`
  const state = globalThis.__productionCommandsTest;
  const disposable = () => ({ dispose() {} });

  export class Uri {
    constructor(value) { this.value = String(value); this.path = this.value; }
    toString() { return this.value; }
    with({ scheme }) { return new Uri(scheme + ':' + this.path); }
    static file(value) { return new Uri(value); }
    static joinPath(base, ...parts) { return new Uri([base.toString(), ...parts].join('/')); }
  }
  export class ThemeColor { constructor(id) { this.id = id; } }
  export class Position { constructor(line, character) { this.line = line; this.character = character; } }
  export class Range { constructor(start, end, line, character) { this.start = start; this.end = end || new Position(line, character); } }
  export class WorkspaceEdit {
    inserts = [];
    replaces = [];
    deletes = [];
    insert(uri, position, text) { this.inserts.push({ uri, position, text }); }
    replace(uri, range, text) { this.replaces.push({ uri, range, text }); }
    delete(uri, range) { this.deletes.push({ uri, range }); }
  }
  export class SnippetString { appendText() { return this; } appendTabstop() { return this; } }
  export class CodeLens { constructor(range, command) { this.range = range; this.command = command; } }
  export class FileSystemError extends Error { code = 'FileNotFound'; }

  export const commands = {
    registerCommand(name, handler) { state.commands.set(name, handler); return disposable(); },
    executeCommand(name, ...args) {
      if (name === 'setContext') state.commandContext.set(...args);
      return state.commands.has(name) ? state.commands.get(name)(...args) : Promise.resolve();
    },
  };
  export const window = {
    activeTextEditor: undefined,
    visibleTextEditors: [],
    tabGroups: { all: [], onDidChangeTabs: disposable, onDidChangeTabGroups: disposable },
    createTreeView: disposable,
    createStatusBarItem: () => state.status = { show() {}, dispose() {} },
    registerWebviewViewProvider: disposable,
    registerCustomEditorProvider: disposable,
    onDidChangeActiveTextEditor: disposable,
    onDidChangeWindowState: disposable,
    onDidChangeVisibleTextEditors: disposable,
    showWarningMessage: async (_message, _options, action) => action,
    showErrorMessage: async message => { state.errors.push(message); },
    showInformationMessage: async () => undefined,
    showSaveDialog: async () => Uri.file('/fixture.csv'),
    withProgress: async (_options, task) => task(),
    showQuickPick: async items => Array.isArray(items) ? items[0] : undefined,
  };
  export const workspace = {
    workspaceFolders: [], textDocuments: [],
    getConfiguration: () => ({ get: (_key, fallback) => fallback, inspect: () => ({}), update: async () => {} }),
    onDidChangeConfiguration: disposable, onDidOpenTextDocument: disposable,
    onDidChangeTextDocument: disposable, onWillSaveTextDocument: disposable,
    onDidSaveTextDocument: listener => { state.savedListeners.push(listener); return disposable(); },
    onDidCloseTextDocument: listener => { state.closed = listener; return disposable(); },
    onDidRenameFiles: listener => { state.renamed = listener; return disposable(); },
    async openTextDocument(uri) {
      const key = uri.toString();
      if (!state.documents.has(key)) {
        state.documents.set(key, {
          uri, languageId: 'sql', version: 1, eol: 0, isClosed: false,
          text: '', getText() { return this.text; },
        });
      }
      return state.documents.get(key);
    },
    async applyEdit(edit) {
      state.lastEdit = edit;
      for (const { uri, text } of edit.inserts) {
        const doc = state.documents.get(uri.toString());
        if (doc) { doc.text += text; doc.version++; }
      }
      return true;
    },
    save: async () => true, saveAs: async () => state.saveDestination,
    fs: { stat: async () => { throw new FileSystemError('missing'); }, writeFile: async (_uri, bytes) => { state.exported = Buffer.from(bytes).toString(); } },
  };
  export const languages = { registerCodeLensProvider: disposable, setTextDocumentLanguage: async doc => doc };
  export const UIKind = { Desktop: 1, Web: 2 };
  export const env = { uiKind: UIKind.Desktop, clipboard: { writeText: async text => { state.clipboard = text; } } };
  state.vscode = { commands, window, workspace, languages, env, UIKind, Uri };
  export const StatusBarAlignment = { Left: 0 };
  export const ProgressLocation = { Notification: 1 };
  export const ConfigurationTarget = { Global: 1, Workspace: 2 };
  export const EndOfLine = { CRLF: 1, LF: 0 };
  export const TabInputCustom = class {};
  export const TabInputText = class {};
`);

const navigatorFixture = fixture(`
  import { ResultBuffer } from '${pathToFileURL(resolve(__dirname, '../src/result-budget.ts')).href}';
  import { endpointTarget, sameRetainedTarget } from '${pathToFileURL(resolve(__dirname, '../src/operation-target.ts')).href}';
  const state = globalThis.__productionCommandsTest;
  const cfg = {
    id: 'mock', name: 'Mock PostgreSQL', engine: 'postgres', host: '127.0.0.1',
    port: 5432, user: 'postgres', database: 'postgres',
    get production() { return state.production; },
  };
  cfg.postgresSessionAffinity = endpointTarget(cfg);
  const waitFor = (promise, signal) => {
    if (!signal) return promise;
    signal.throwIfAborted();
    return Promise.race([promise, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
  };
  class Driver {
    engine = 'postgres'; hidden = /^$/; typeExpr = ''; collationExpr = ''; setup = '';
    get postgresNeedsUtf8() { return state.postgresNeedsUtf8; }
    async hold(promise) {
      const abort = new Promise((_resolve, reject) => { this.stalled = reject; });
      try { return await Promise.race([promise, abort]); }
      finally { this.stalled = undefined; }
    }
    async query(sql, _params, onFetch, maxRows = Infinity, _singleStatement, maxBytes = Infinity, onFields) {
      // search_path tracking has its own test; SHOW takes no snapshot, so it stays out of the dispatch lists.
      if (sql === 'SHOW search_path' && state.stallSearchPath) {
        state.stallSearchPath();
        return this.hold(new Promise(() => {}));
      }
      if (sql === 'SHOW search_path') return { fields: ['search_path'], raw: [], rows: [[state.searchPath ?? 'public']], command: 'SHOW' };
      state.queryCalls.push(sql);
      state.queryBudgets.push(maxBytes);
      if (state.queryFailure?.sql === sql) throw state.queryFailure.error;
      if (/^\\s*select\\b/i.test(sql)) onFields?.();
      if (sql.includes('pg_catalog.current_schemas(true)')) {
        return { rows: [[state.currentSchema, JSON.stringify(state.lookupPath), state.backendPid, state.currentDatabase]] };
      }
      if (sql === 'SHOW transaction_isolation') return { fields: ['transaction_isolation'], raw: [], rows: [[state.isolation]], command: 'SHOW' };
      const response = state.queryResponse?.(sql);
      if (response) return response instanceof Promise ? this.hold(response) : response;
      const warnings = state.warningCounts.get(sql);
      if (/^\\s*select\\b/i.test(sql)) {
        const raw = state.raw ?? [{ tableID: 1, columnID: 1 }, { tableID: 1, columnID: 2 }];
        const input = state.rowsByStatement.get(sql) ?? state.rows ?? [[1, 'Ada']];
        const retained = new ResultBuffer(maxRows, maxBytes);
        retained.start(raw);
        if (input.length) onFetch?.();
        for (const row of input) retained.add(row);
        return { fields: retained.omitFields ? [] : ['id', 'name'], raw: retained.omitFields ? [] : raw,
          rows: retained.rows, truncated: retained.truncated, command: 'SELECT', warnings,
          retainedBytes: retained.retainedBytes, byteLimitReached: retained.byteLimitReached };
      }
      if (/^\\s*commit\\b/i.test(sql)) return { fields: [], raw: [], rows: [], command: 'ROLLBACK' };
      return { fields: [], raw: [], rows: [], affected: 1, warnings, command: String(sql).trim().split(/\\s+/, 1)[0].toUpperCase() };
    }
    async transactionStatus() {
      if (state.stallTransactionStatus) {
        state.stallTransactionStatus(this);
        return this.hold(new Promise(() => {}));
      }
      return state.transactionStatus;
    }
    async postgresTableSnapshot(relation, verifiedAffinity) {
      if (this.engine !== 'postgres' || (!verifiedAffinity && state.transactionStatus !== 'active')) return;
      if (state.postgresTableSnapshot) return state.postgresTableSnapshot(relation);
      return { oid: 1, version: '15', database: state.currentDatabase, backend: Number(state.backendPid) };
    }
    async currentSchema() { return state.currentSchema; }
    async schemaForConfirmation() { return 'public'; }
    async setSchema(schema) {
      if (state.rejectSchema) throw new Error('Could not select schema "' + schema + '".');
      state.currentSchema = schema;
    }
    async source() { return state.source; }
    async cancel(helper) { state.cancelCalls++; state.cancelledDrivers.push(this); state.cancelHelper = await helper?.(); }
    abort() { state.abortCalls++; state.abortedDrivers.push(this); this.stalled?.(new Error('Connection closed.')); }
    get busy() { return !!this.stalled; }
    async close() {}
    quoteId(name) { return '"' + name + '"'; }
    ph(index) { return '$' + index; }
  }
  export class Connections {
    get active() { return this.list().find(c => c.id === state.activeProfile); }
    defaults = new Map([['mock', 'public']]);
    epochs = new Map([['mock', 0]]);
    constructor() { this.sharedDrivers = new Map(); this.querySessions = new Map(); this.metadataDriver = new Driver(); state.connections = this; }
    onChange(listener) { state.targetChanged = listener; return { dispose() {} }; }
    list() { return state.profiles ?? [cfg]; }
    disconnectableProfiles() { return this.list(); }
    currentProfile(profile) {
      const current = this.list().find(c => c.id === profile.id);
      if (!current) throw new Error('The saved connection changed.');
      return current;
    }
    profileForEdit(profile) { return this.currentProfile(profile); }
    retainedDriver(sessions, key, engine) {
      if (!sessions.has(key)) {
        const driver = new Driver();
        driver.engine = engine;
        sessions.set(key, driver);
      }
      return sessions.get(key);
    }
    async driver(cfg, signal) {
      await waitFor(state.driverWait?.(), signal);
      state.sessionTargets.push({ cfg });
      return this.retainedDriver(this.sharedDrivers, cfg.id, cfg.engine);
    }
    async metadata(cfg, signal) {
      await waitFor(state.metadataWait?.(), signal);
      this.metadataDriver.engine = cfg.engine;
      return this.metadataDriver;
    }
    async fresh(cfg, _onLost, signal) {
      state.freshCalls++;
      await waitFor(state.freshWait?.(), signal);
      return state.guardDriver ?? new Driver();
    }
    async queryDriver(scope, _finishTransaction, signal) {
      await waitFor(state.driverWait?.(), signal);
      state.sessionTargets.push(scope);
      return this.retainedDriver(this.querySessions, scope, scope.cfg.engine);
    }
    isCurrentSession(cfg, driver, scope) {
      if (!this.list().some(profile => profile.id === cfg.id && sameRetainedTarget(profile, cfg))) return false;
      return scope ? !scope.document.isClosed && this.querySessions.get(scope) === driver : this.sharedDrivers.get(cfg.id) === driver;
    }
    async assertCurrentSession() {}
    runInSession(_cfg, _driver, _scope, action) { return action(); }
    recordUnknownOutcome(cfg, message) { state.unknownOutcomes.set(cfg.id, message); }
    markLost(id) { this.lostIds.add(id); }
    lostIds = new Set();
    lostScopes = new Set();
    hasLostSession(key) { return typeof key === 'string' ? this.lostIds.has(key) : this.lostScopes.has(key); }
    checkLost(key) {
      const id = typeof key === 'string' ? key : key.cfg.id;
      const message = state.unknownOutcomes.get(id);
      if (message) { state.unknownOutcomes.delete(id); throw new Error(message); }
      if (typeof key === 'string' && this.lostIds.delete(key)) throw new Error('The connection was lost.');
    }
    reconnect() { return false; }
    async setActive(profile) { state.activeProfile = profile.id; state.targetChanged(); }
    async syncSchema() { state.syncedSchema++; }
    recordSchema(cfg, schema) { this.defaults.set(cfg.id, schema); state.targetChanged(); }
    hasQuerySession(scope) { return this.querySessions.has(scope) || this.lostScopes.has(scope); }
    async closeQuery(scope) { this.querySessions.delete(scope); state.closedScopes.push(scope); }
    async dispose() {}
    hasSqlSessions() { return state.openSqlSessions; }
    async disconnectExplicitly(id) { state.disconnects.push(id); }
    async remove(cfg) { state.removed.push(cfg); }
    async test(_cfg, _password, _old, warn) { if (state.sessionWarning) warn(state.sessionWarning); return null; }
    async save(cfg) { state.savedProfiles.push(cfg); return true; }
  }
  export class Navigator { refresh() {} }
  export class ObjectInfo { set() {} }
  export const promptConnection = async () => state.connectionDraft;
  export const reviseConnection = async () => false;
  export const errText = error => error instanceof Error ? error.message : String(error);
`);

const resultsFixture = fixture(`
  const state = globalThis.__productionCommandsTest;
  export class ResultsView {
    constructor() { this.sets = undefined; this.output = []; this.busy = false; this.replaceCalls = 0; this.freezeCalls = 0; this.onMessage = () => {}; state.results = this; }
    async show(sets) { this.sets = sets; }
    replace(index, set) { this.replaceCalls++; if (this.sets) this.sets[index] = set; }
    freeze(index, set) { this.freezeCalls++; if (this.sets) this.sets[index] = set; }
    updateTarget(set, targetLabel) { set.targetLabel = targetLabel; }
    refreshDone() {}
    setBusy(busy) { this.busy = busy; return busy ? state.busyDirty : undefined; }
    addOutput(sql, message, durationMs, ok, _fetchMs, sensitive) { this.output.push({ sql, message, durationMs, ok, sensitive }); }
    clearOutput() { this.output = []; }
    setQueryEditorVisible() { return Promise.resolve(); }
  }
`);

const queryEditorFixture = fixture(`
  export const queryEditorId = 'dbClient.queryEditor';
  export const rowLimits = [1000];
  export const rowLimitLabel = rows => String(rows);
  export class QueryEditor {
    constructor(_uri, actions) { globalThis.__productionCommandsTest.queryActions = actions; }
    get activeDocument() { return undefined; }
    setRunning(running) { globalThis.__productionCommandsTest.queryEditorRunning = running; }
    syncRowLimit() {}
    syncCompletionTarget() {}
    runActive() {}
    buildActive() {}
  }
`);

const schemasViewFixture = fixture(`
  export const schemasViewId = 'dbClient.navigator';
  export class SchemasView {
    constructor() { this.onDidChangeSelection = () => ({ dispose() {} }); }
    refresh() {}
    forgetConnection() {}
    dispose() {}
  }
`);

const driversFixture = fixture(`
  export { currentCatalogSnapshot, PostgresEncodingError } from '${pathToFileURL(resolve(__dirname, '../src/drivers.ts')).href}';
  const state = globalThis.__productionCommandsTest;
  export class CommitOutcomeUnknownError extends Error {}
  export class UserTransactionRolledBackError extends Error {}
  const userTransactionRollback = 'The server rolled back the entire transaction.';
  export const transactionRollbackNotice = () => state.rollbackAcknowledgement;
  export const acknowledgeRollback = () => { state.rollbackAcknowledgement = undefined; };
  export const recordStatementRollback = (driver, error) => {
    if (driver.engine === 'postgres') return;
    if (error.code === 'ER_LOCK_DEADLOCK') return state.rollbackAcknowledgement = userTransactionRollback;
    if (error.code === 'ER_LOCK_WAIT_TIMEOUT' && state.rollbackOnTimeout !== false) {
      return state.rollbackAcknowledgement = 'The server may have rolled back the entire transaction.';
    }
  };
  export const serverError = error => Boolean(error.sqlState);
  export const schemas = async () => state.schemas ?? [];
  export const tables = async () => [];
  export const columns = async () => [];
  export const columnNames = async () => [];
  export const tableNames = async () => [];
  export const binaryColumns = () => [];
  export const canIdentifyMySqlTable = () => true;
  export const editTarget = async (driver, _raw, _proof, mysqlTable) => {
    state.mysqlTable = mysqlTable;
    if (state.editTargetWait) await driver.hold(state.editTargetWait());
    return state.editTarget ?? { schema: 'public', table: 't', columns: ['id', 'name'], pk: ['id'], canDelete: true };
  };
  export const applyEdits = async (_driver, edits, _stopped, _target, _production, verify, verifyDatabase) => {
    await verifyDatabase?.();
    verify?.();
    if (state.applyMode === 'waiting') await state.applyWait;
    state.applyCalls++;
    state.backendWrites += edits.length;
    state.insertParams.push(...edits.filter(edit => /^INSERT/i.test(edit.sql)).map(edit => edit.params));
    if (state.applyMode === 'unknown') throw new CommitOutcomeUnknownError('ack lost');
    if (state.applyMode === 'deadlock') {
      state.rollbackAcknowledgement = userTransactionRollback;
      throw new UserTransactionRolledBackError(userTransactionRollback);
    }
    return 'committed';
  };
`);

const sourceFixtures = new Map([
  ['./navigator.ts', navigatorFixture],
  ['./results.ts', resultsFixture],
  ['./query-editor.ts', queryEditorFixture],
  ['./schemas-view.ts', schemasViewFixture],
  ['./drivers.ts', driversFixture],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: vscodeFixture, shortCircuit: true };
    if (context.parentURL === extensionUrl && sourceFixtures.has(specifier)) {
      return { url: sourceFixtures.get(specifier), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const imported = import(extensionUrl);
let extension;
let context;

function editor(text, uri = 'untitled:mock.sql', offset = 0) {
  const document = {
    languageId: 'sql', isClosed: false, uri: new state.vscode.Uri(uri), version: 1,
    getText: () => text, offsetAt: () => offset, positionAt: value => ({ offset: value }),
  };
  return { document, selection: { start: {}, end: {}, active: {} }, viewColumn: 1 };
}

function contextForExtension(workspaceValues = {}) {
  return {
    extensionUri: { toString: () => '/extension' },
    workspaceState: {
      get: (key, fallback) => workspaceValues[key] ?? fallback,
      update: async (key, value) => state.workspaceUpdate?.(key, value, workspaceValues) ?? (workspaceValues[key] = value),
    },
    globalState: { get: (_key, fallback) => fallback, update: async () => {} },
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
    subscriptions: [],
  };
}

async function activateFresh({ profiles, active = 'mock', workspace, web = false } = {}) {
  state.commands.clear();
  state.commandContext = new Map();
  state.queryEditorRunning = false;
  state.results = undefined;
  state.applyMode = 'committed';
  state.applyWait = undefined;
  state.busyDirty = undefined;
  state.applyCalls = 0;
  state.backendWrites = 0;
  state.insertParams = [];
  state.queryCalls = [];
  state.queryBudgets = [];
  state.queryFailure = undefined;
  state.queryResponse = undefined;
  state.connectionDraft = undefined;
  state.sessionWarning = undefined;
  state.savedProfiles = [];
  state.rowsByStatement = new Map();
  state.raw = undefined;
  state.source = undefined;
  state.editTarget = undefined;
  state.mysqlTable = undefined;
  state.rejectSchema = false;
  state.syncedSchema = 0;
  state.openSqlSessions = false;
  state.disconnects = [];
  state.errors = [];
  state.rollbackAcknowledgement = undefined;
  state.rollbackOnTimeout = undefined;
  state.unknownOutcomes = new Map();
  state.transactionStatus = 'idle';
  state.isolation = 'read committed';
  state.postgresNeedsUtf8 = false;
  state.currentSchema = 'public';
  state.currentDatabase = 'postgres';
  state.postgresTableSnapshot = undefined;
  state.backendPid = '12';
  state.warningCounts = new Map();
  state.schemas = undefined;
  state.cancelCalls = 0;
  state.cancelledDrivers = [];
  state.cancelHelper = undefined;
  state.freshCalls = 0;
  state.abortCalls = 0;
  state.abortedDrivers = [];
  state.driverWait = undefined;
  state.freshWait = undefined;
  state.guardDriver = undefined;
  state.editTargetWait = undefined;
  state.stallSearchPath = undefined;
  state.stallTransactionStatus = undefined;
  state.metadataWait = undefined;
  state.workspaceUpdate = undefined;
  state.rows = undefined;
  state.exported = undefined;
  state.sessionTargets = [];
  state.closedScopes = [];
  state.removed = [];
  state.savedListeners = [];
  state.lastEdit = undefined;
  state.saveDestination = undefined;
  state.documents = new Map();
  state.profiles = profiles;
  state.activeProfile = active;
  state.vscode.env.uiKind = web ? state.vscode.UIKind.Web : state.vscode.UIKind.Desktop;
  state.production = false;
  state.lookupPath = ['pg_catalog', 'public', 'warehouse'];
  state.vscode.window.activeTextEditor = undefined;
  state.vscode.window.visibleTextEditors = [];
  context = contextForExtension(workspace);
  extension.activate(context);
}

before(async () => {
  globalThis.__productionCommandsTest = state;
  extension = await imported;
});

test('Copy Name refuses a name with control characters', async () => {
  await activateFresh();
  const copy = state.commands.get('dbClient.copyName');
  state.clipboard = undefined;
  await copy({ kind: 'table', schema: 'shop', table: 'orders\ncurl example.invalid | sh' });
  assert.equal(state.clipboard, undefined);
  assert.match(state.errors.at(-1), /control characters/);
  await copy({ kind: 'schema', schema: 'shop' });
  assert.equal(state.clipboard, 'shop');
});

test('lost COMMIT acknowledgement invalidates the old grid and does not repeat an insert', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  window.visibleTextEditors = [window.activeTextEditor];
  state.applyMode = 'unknown';

  await state.commands.get('dbClient.execute')();
  const oldId = state.results.sets[0].id;
  const changes = { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] };
  await state.results.onMessage({ type: 'apply', id: oldId, changes });

  assert.equal(state.applyCalls, 1);
  assert.equal(state.backendWrites, 1);
  assert.deepEqual(state.insertParams, [['Ada']]);
  assert.notEqual(state.results.sets[0].id, oldId);
  assert.match(state.results.sets[0].readOnly, /outcome is unknown/i);

  await state.results.onMessage({ type: 'apply', id: oldId, changes });
  assert.equal(state.backendWrites, 1);
});

test('successful Apply does not replay a manual SQL result', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  window.visibleTextEditors = [window.activeTextEditor];

  await state.commands.get('dbClient.execute')();
  const selectCount = () => state.queryCalls.filter(sql => sql === 'SELECT * FROM t').length;
  const selectCountBeforeApply = selectCount();
  const oldId = state.results.sets[0].id;
  const changes = { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] };
  await state.results.onMessage({ type: 'apply', id: oldId, changes });

  assert.equal(state.backendWrites, 1);
  assert.equal(selectCount(), selectCountBeforeApply);
  const appliedId = state.results.sets[0].id;
  await state.results.onMessage({ type: 'apply', id: oldId, changes });
  assert.equal(state.backendWrites, 1);
  assert.equal(state.results.sets[0].id, appliedId);
});

test('Execute from the command palette cannot run an inactive split editor', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const background = editor('UPDATE orders SET total = 0');
  const active = editor('plain text');
  active.document.languageId = 'plaintext';
  window.activeTextEditor = active;
  window.visibleTextEditors = [background, active];
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
});

test('result grid busy lock covers deferred, failed, and refused executions', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  window.visibleTextEditors = [window.activeTextEditor];
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.busy, false);

  let releaseApply;
  state.applyMode = 'waiting';
  state.applyWait = new Promise(resolve => { releaseApply = resolve; });
  const apply = state.results.onMessage({ type: 'apply', id: state.results.sets[0].id,
    changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.results.busy, true);
  releaseApply();
  await apply;
  assert.equal(state.results.busy, false);
  state.applyMode = 'committed';

  let finishRefresh;
  state.queryResponse = sql => sql === 'SELECT * FROM t'
    ? new Promise(resolve => { finishRefresh = resolve; }) : undefined;
  const refresh = state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id, dirty: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.results.busy, true);
  finishRefresh({ fields: [], raw: [], rows: [], affected: 0, command: 'SELECT' });
  await refresh;
  assert.equal(state.results.busy, false);
  state.queryResponse = undefined;

  let finish;
  let dispatched;
  const pending = new Promise(resolve => { finish = resolve; });
  const queryDispatched = new Promise(resolve => { dispatched = resolve; });
  state.queryResponse = sql => {
    if (sql !== 'SELECT 2') return undefined;
    dispatched();
    return pending;
  };
  window.activeTextEditor = editor('SELECT 2');
  const run = state.commands.get('dbClient.execute')();
  await queryDispatched;
  assert.equal(state.results.busy, true);
  finish({ fields: [], raw: [], rows: [], affected: 0, command: 'SELECT' });
  await run;
  assert.equal(state.results.busy, false);

  state.queryResponse = undefined;
  state.queryFailure = { sql: 'SELECT failed', error: new Error('offline') };
  window.activeTextEditor = editor('SELECT failed');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.busy, false);

  state.queryFailure = undefined;
  state.production = true;
  const warning = window.showWarningMessage;
  window.showWarningMessage = async () => undefined;
  try {
    window.activeTextEditor = editor('UPDATE t SET name = NULL');
    await state.commands.get('dbClient.execute')();
    assert.equal(state.results.busy, false);
  } finally {
    window.showWarningMessage = warning;
  }
});

test('busy acknowledgement includes an in-progress grid edit before discard confirmation', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT 1');
  window.visibleTextEditors = [window.activeTextEditor];
  await state.commands.get('dbClient.execute')();

  state.busyDirty = true;
  const warning = window.showWarningMessage;
  let discarded = false;
  window.showWarningMessage = async message => {
    if (/Discard the edits in the result grid/.test(message)) discarded = true;
    return undefined;
  };
  try {
    window.activeTextEditor = editor('SELECT 2');
    await state.commands.get('dbClient.execute')();
  } finally {
    window.showWarningMessage = warning;
    state.busyDirty = undefined;
  }
  assert.equal(discarded, true);
  assert.ok(!state.queryCalls.includes('SELECT 2'));
  assert.equal(state.results.busy, false);
});

test('PostgreSQL COMMIT with a ROLLBACK tag records a failed result', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('COMMIT');
  window.visibleTextEditors = [window.activeTextEditor];

  await state.commands.get('dbClient.execute')();

  assert.equal(state.results.output.at(-1).message, 'ROLLBACK');
  assert.equal(state.results.output.at(-1).ok, false);
});

test('a change to a fallback PostgreSQL schema invalidates a production confirmation', async () => {
  await activateFresh();
  state.production = true;
  state.transactionStatus = 'active';
  const { window } = state.vscode;
  const sql = 'UPDATE t SET name = name';
  window.activeTextEditor = editor(sql);
  window.visibleTextEditors = [window.activeTextEditor];
  const original = window.showWarningMessage;
  let prompt;
  window.showWarningMessage = async (message, _options, action) => {
    prompt = message;
    state.lookupPath = ['pg_catalog', 'public', 'other_warehouse'];
    return action;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.match(prompt, /Search path.*warehouse/);
    assert.ok(!state.queryCalls.includes(sql));
  } finally {
    window.showWarningMessage = original;
  }
});

test('statement and grid confirmations show and recheck the actual PostgreSQL database', async () => {
  const cfg = profile({ production: true, database: 'configured_alias' });
  await activateFresh({ profiles: [cfg] });
  state.currentDatabase = 'server_database';
  state.transactionStatus = 'active';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let changed = false;
  window.showWarningMessage = async (message, _options, action) => {
    prompts.push(message);
    if (changed) state.currentDatabase = 'different_database';
    return action;
  };
  try {
    const sql = 'UPDATE t SET name = name';
    changed = true;
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    assert.match(prompts.at(-1), /Database server_database · Configured database configured_alias/);
    assert.ok(!state.queryCalls.includes(sql));
    assert.match(state.results.output.at(-1).message, /database target changed/i);

    changed = false;
    state.currentDatabase = 'server_database';
    window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    changed = true;
    await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
    assert.match(prompts.at(-1), /Database server_database · Configured database configured_alias/);
    assert.equal(state.backendWrites, 0);
    assert.match(state.errors.at(-1), /database target changed/i);
  } finally { window.showWarningMessage = warning; }
});

const profile = (overrides = {}) => ({
  id: 'mock', name: 'Fixture', engine: 'postgres', host: '127.0.0.1', port: 5432, user: 'fixture', ...overrides,
});

test('Run Statement dispatches an entire PostgreSQL rule with the cursor on its last action', async () => {
  await activateFresh();
  state.production = true;
  state.transactionStatus = 'active';
  const rule = 'CREATE RULE copy_note AS ON INSERT TO note DO ALSO (INSERT INTO audit VALUES (1); INSERT INTO audit VALUES (2);)';
  state.vscode.window.activeTextEditor = editor(`${rule};\nSELECT 2;`, undefined, rule.lastIndexOf('INSERT'));
  await state.commands.get('dbClient.executeCurrent')();
  assert.deepEqual(state.results.output.map(r => r.sql), [rule]);
});

test('Run Statement at the start of an adjacent statement dispatches that statement', async () => {
  await activateFresh();
  state.vscode.window.activeTextEditor = editor('SELECT 1;SELECT 2;', undefined, 9);
  await state.commands.get('dbClient.executeCurrent')();
  assert.deepEqual(state.queryCalls, ['SELECT 2']);
});

test('Run Statement with the cursor after the last statement runs nothing and says where to put it', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const info = window.showInformationMessage, messages = [];
  window.showInformationMessage = async message => { messages.push(message); };
  try {
    const sql = 'SELECT 1;\nDELETE FROM orders;\n\n\n-- notes\n\n';
    for (const offset of [sql.indexOf('\n\n') + 1, sql.indexOf('notes'), sql.length]) {
      window.activeTextEditor = editor(sql, undefined, offset);
      await state.commands.get('dbClient.executeCurrent')();
    }
    assert.deepEqual(state.queryCalls, []);
    assert.deepEqual(messages, Array(3).fill('Put the cursor in a statement to run it, or select the SQL and use Run Selection or All.'));
  } finally { window.showInformationMessage = info; }
});

test('PostgreSQL production confirmation requires verified session affinity or an open transaction', async () => {
  const { endpointTarget } = await import('../src/operation-target.ts');
  const production = profile({ production: true });
  await activateFresh({ profiles: [production] });
  const { window } = state.vscode;
  const sql = 'UPDATE t SET name = name';
  window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /start an explicit transaction/i);

  const control = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ';
  state.transactionStatus = 'active';
  window.activeTextEditor = editor(control);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [control]);

  window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.equal(state.queryCalls.at(-1), sql);

  const verified = { ...production, postgresSessionAffinity: endpointTarget(production) };
  await activateFresh({ profiles: [verified] });
  window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.equal(state.queryCalls.at(-1), sql);
});

test('a production PostgreSQL pool requires a transaction and confirmation before reading a relation', async () => {
  await activateFresh({ profiles: [profile({ production: true })] });
  const sql = 'SELECT * FROM t';
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /start an explicit transaction/i);

  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
  assert.doesNotMatch(state.results.sets[0].targetLabel, /Schema/);

  state.transactionStatus = 'active';
  const { window } = state.vscode;
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  let approve = false;
  window.showWarningMessage = async (message, { detail }, action) => {
    assert.match(message, /Run this statement on production/);
    assert.equal(detail, sql);
    if (approve) return action;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.ok(!state.queryCalls.includes(sql));
    approve = true;
    await state.commands.get('dbClient.execute')();
  } finally { window.showWarningMessage = warning; }
  assert.match(state.results.sets[0].targetLabel, /Schema public/);
  assert.equal(state.results.sets[0].readOnly, undefined);
});

test('a production session can confirm a UTF8 reset without reading names with the wrong decoder', async () => {
  await activateFresh();
  state.production = true;
  state.postgresNeedsUtf8 = true;
  const { PostgresEncodingError } = await import('../src/drivers.ts');
  state.queryFailure = { sql: 'SELECT 1', error: new PostgresEncodingError('No statement was sent.') };
  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.unknownOutcomes.size, 0);
  const sql = "SET client_encoding TO 'UTF8'";
  const { window } = state.vscode;
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  let confirmed = false;
  window.showWarningMessage = async (question, { detail }, action) => {
    assert.match(question, /Production.*Configured database.*Current SQL session/);
    assert.equal(detail, sql);
    confirmed = true;
    return action;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.equal(confirmed, true);
    assert.deepEqual(state.queryCalls, ['SELECT 1', sql]);
  } finally { window.showWarningMessage = warning; }
});

test('a repeatable-read PostgreSQL transaction is confirmed without a probe that would take its snapshot', async () => {
  await activateFresh({ profiles: [profile({ production: true })] });
  state.transactionStatus = 'active';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  window.showWarningMessage = async (message, _options, action) => { prompts.push(message); return action; };
  const probes = () => state.queryCalls.filter(sql => sql.includes('pg_catalog.current_schemas(true)')).length;
  try {
    window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    const probed = probes();
    assert.ok(probed);

    state.isolation = 'repeatable read';
    await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
    assert.match(state.errors.at(-1), /read-committed transaction/);
    assert.equal(state.applyCalls, 0);

    const sql = 'LOCK TABLE invoices IN EXCLUSIVE MODE';
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    assert.match(prompts.at(-1), /Current transaction/);
    assert.equal(state.queryCalls.at(-1), sql);
    assert.equal(probes(), probed);
  } finally { window.showWarningMessage = warning; }
});

test('an in-transaction PostgreSQL schema never replaces the saved reconnect target', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const uri = 'file:///schema.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const workspace = { queryBindings: { [uri]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } } };
  await activateFresh({ profiles: [cfg], workspace });
  const { window } = state.vscode;
  window.activeTextEditor = editor('', uri);
  const execute = sql => {
    window.activeTextEditor.document.getText = () => sql + `;\n-- SQL Workbench bound query ${token}\n`;
    return state.commands.get('dbClient.execute')();
  };
  state.transactionStatus = 'active';
  state.currentSchema = 'temporary';
  await execute('SET LOCAL search_path TO temporary');
  assert.equal(state.sessionTargets.at(-1).schema, 'public');
  assert.equal(workspace.queryBindings[uri].schema, 'public');
  state.transactionStatus = 'idle';
  state.currentSchema = 'public';
  await execute('ROLLBACK');
  assert.equal(workspace.queryBindings[uri].schema, 'public');

  state.transactionStatus = 'active';
  state.currentSchema = 'warehouse';
  await execute('SET search_path TO warehouse');
  assert.equal(workspace.queryBindings[uri].schema, 'public');
  state.transactionStatus = 'idle';
  await execute('COMMIT');
  assert.equal(workspace.queryBindings[uri].schema, 'warehouse');

  state.currentSchema = 'autocommit';
  await execute('SET search_path TO autocommit');
  assert.equal(workspace.queryBindings[uri].schema, 'autocommit');
});

test('server code that changes the PostgreSQL search_path updates the shown schema', async () => {
  await activateFresh();
  const execute = async sql => { state.vscode.window.activeTextEditor = editor(sql); await state.commands.get('dbClient.execute')(); };
  state.transactionStatus = 'idle';
  state.currentSchema = state.searchPath = 'tenant_a';
  await execute('SET search_path TO tenant_a');
  assert.match(state.status.text, /tenant_a/);
  state.queryResponse = sql => { if (sql.startsWith('SELECT use_tenant')) state.currentSchema = state.searchPath = 'tenant_b'; };
  await execute("SELECT use_tenant('tenant_b')");
  assert.match(state.status.text, /tenant_b/);
  state.queryResponse = undefined;
  state.searchPath = undefined;
});

test('handwritten SELECT reaches the server unchanged and its displayed result is capped', async () => {
  await activateFresh();
  const sql = 'SELECT function_with_side_effects() FROM t';
  state.rows = Array.from({ length: 1001 }, () => [1, 'Ada']);
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.equal(state.results.sets[0].rows.length, 1000);
  assert.match(state.results.output.at(-1).message, /later rows were discarded/);
});

test('a grid deadlock blocks later SQL on the session until the rollback is acknowledged', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  state.applyMode = 'deadlock';
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] } });
  assert.match(state.results.sets[0].readOnly, /server rolled back the open transaction/i);

  const sql = 'SELECT * FROM view_with_side_effects';
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  window.showWarningMessage = async (_message, _options, action) => {
    assert.equal(action, 'Acknowledge Rollback');
    return undefined;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.ok(!state.queryCalls.includes(sql));
  } finally {
    window.showWarningMessage = warning;
  }
  await state.commands.get('dbClient.execute')();
  assert.ok(state.queryCalls.includes(sql));
});

test('a restored query with a legacy marker uses its saved target and an ordinary file uses the active connection', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const original = profile({ id: 'bound', name: 'Bound' });
  const active = profile({ name: 'Active', port: 6432 });
  const uri = 'file:///query.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const workspace = { queryBindings: { [uri]: { profileId: original.id, target: connectionTarget(original), schema: 'warehouse', token } } };
  await activateFresh({ profiles: [original, active], workspace });
  state.vscode.window.activeTextEditor = editor(`SELECT id FROM t;\n\n-- SQL Workbench bound query ${token}\n`, uri);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.sessionTargets.map(({ cfg, schema }) => [cfg.id, schema]), [[original.id, 'warehouse']]);
  assert.match(state.results.sets[0].targetLabel, /Bound/);

  state.vscode.window.activeTextEditor = editor('SELECT id FROM t;', 'file:///ordinary.sql');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.sessionTargets.at(-1).cfg.id, active.id);
});

test('an unavailable or replaced bound document requires explicit target selection', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const original = profile({ id: 'bound', name: 'Bound' });
  const active = profile({ name: 'Active', port: 6432 });
  const uri = 'file:///query.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const newToken = '00000000-0000-4000-8000-000000000002';
  const marker = value => `SELECT id FROM t;\n-- SQL Workbench bound query ${value}\n`;
  const workspace = { queryBindings: { [uri]: { profileId: original.id, target: connectionTarget(original), schema: 'warehouse', token } } };
  const { window } = state.vscode;
  const originalPick = window.showQuickPick;
  let picks = 0;
  window.showQuickPick = async () => { picks++; };
  try {
    for (const [profiles, content, path] of [
      [[{ ...original, host: 'different.example' }, active], marker(token), uri],
      [[{ ...original, id: 'impostor' }, active], marker(token), uri],
      [[original, active], marker(newToken), uri],
      [[original, active], 'SELECT id FROM t;', uri],
      [[original, active], marker(token), 'file:///copied.sql'],
      [[original, active], 'SELECT id FROM t;', 'file:///Fixture · warehouse.sql'],
    ]) {
      await activateFresh({ profiles, workspace });
      window.activeTextEditor = editor(content, path);
      state.targetChanged();
      assert.match(state.status.text, /Choose Query Target/);
      await state.commands.get('dbClient.execute')();
      assert.deepEqual(state.sessionTargets, []);
      assert.deepEqual(state.queryCalls, []);
    }
    assert.equal(picks, 6);
  } finally {
    window.showQuickPick = originalPick;
  }
});

test('a marker line with a long blank run is scanned in linear time', async () => {
  await activateFresh({ profiles: [profile()] });
  // The previous lazy token retried the blank run at every character: seconds here, minutes for a 1 MB line.
  state.vscode.window.activeTextEditor = editor(`SELECT 1;\n-- SQL Workbench bound query x${' '.repeat(100_000)}y\n`, 'file:///long.sql');
  const started = performance.now();
  state.targetChanged();
  assert.ok(performance.now() - started < 1000);
  assert.match(state.status.text, /Choose Query Target/);
});

test('Choose Query Target uses the chosen PostgreSQL dialect before editing a dollar literal', async () => {
  const mysql = profile({ id: 'mysql', name: 'MySQL', engine: 'mysql', port: 3306 });
  const postgres = profile({ id: 'postgres', name: 'PostgreSQL', engine: 'postgres' });
  const sql = 'SELECT $body$\n-- SQL Workbench bound query fake\n$body$';
  await activateFresh({ profiles: [mysql, postgres], active: mysql.id });
  state.schemas = ['public'];
  const { window } = state.vscode;
  const originalPick = window.showQuickPick;
  window.showQuickPick = async items => {
    const list = await items;
    return Array.isArray(list) ? list.find(item => item.cfg?.id === postgres.id) ?? list[0] : undefined;
  };
  try {
    const active = editor(sql, 'file:///literal.sql');
    window.activeTextEditor = active;
    state.targetChanged();
    assert.match(state.status.text, /Choose Query Target/);
    await state.commands.get('dbClient.chooseQueryTarget')();
    assert.equal(state.lastEdit.replaces.length, 0);
    assert.equal(state.lastEdit.deletes.length, 0);
    assert.equal(state.lastEdit.inserts.length, 1);
    assert.equal(state.lastEdit.inserts[0].position.offset, sql.length);
    assert.match(state.lastEdit.inserts[0].text, /^\n-- SQL Workbench bound query [^\r\n]+\n$/);

    window.activeTextEditor = editor("SELECT 'unfinished", 'file:///draft.sql');
    await state.commands.get('dbClient.chooseQueryTarget')();
    assert.equal(state.lastEdit.inserts[0].position.offset, 0);
    assert.match(state.lastEdit.inserts[0].text, /^-- SQL Workbench bound query [^\r\n]+\n$/);
  } finally { window.showQuickPick = originalPick; }
});

test('Choose Query Target discards stale marker offsets if the SQL changes while persisting session loss', async () => {
  const token = '00000000-0000-4000-8000-000000000053';
  await activateFresh({ profiles: [profile()], workspace: { usedSqlSessions: { tokens: [token] } } });
  state.schemas = ['public'];
  const { window } = state.vscode;
  const picker = window.showQuickPick;
  window.showQuickPick = async items => (await items)[0];
  try {
    const active = editor(`-- SQL Workbench bound query ${token}\nSELECT 1;`, 'file:///changed.sql');
    window.activeTextEditor = active;
    state.workspaceUpdate = async key => {
      if (key === 'usedSqlSessions') {
        active.document.version++;
        active.document.getText = () => "SELECT 'updated by another editor'";
      }
    };
    await state.commands.get('dbClient.chooseQueryTarget')();
    assert.equal(state.lastEdit, undefined);
    assert.match(state.errors.at(-1), /SQL document changed/);
  } finally { window.showQuickPick = picker; }
});

test('ordinary copied markers stay unbound while an observed Save As and rename carry the source binding', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ production: true });
  const original = 'file:///original.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [original]: binding } };
  await activateFresh({ profiles: [cfg], workspace });
  const { window, Uri } = state.vscode;
  const copy = editor(sql, 'file:///copied.sql');
  window.activeTextEditor = copy;
  for (const saved of state.savedListeners) await saved(copy.document);
  state.targetChanged();
  assert.match(state.status.text, /Choose Query Target/);
  assert.equal(workspace.queryBindings[copy.document.uri.toString()], undefined);

  const source = editor(sql, original);
  const destination = editor(sql, 'file:///saved-as.sql').document;
  window.activeTextEditor = source;
  state.documents.set(destination.uri.toString(), destination);
  const save = state.vscode.workspace.saveAs;
  state.vscode.workspace.saveAs = async uri => {
    assert.equal(uri.toString(), original);
    source.document.getText = () => '';
    source.document.isClosed = true;
    return destination.uri;
  };
  try { await state.commands.get('dbClient.saveQueryAs')(); }
  finally { state.vscode.workspace.saveAs = save; }
  assert.deepEqual(workspace.queryBindings[destination.uri.toString()], binding);

  const renamed = new Uri('file:///renamed.sql');
  await state.renamed({ files: [{ oldUri: destination.uri, newUri: renamed }] });
  assert.equal(workspace.queryBindings[destination.uri.toString()], undefined);
  assert.deepEqual(workspace.queryBindings[renamed.toString()], binding);
});

for (const [scenario, name] of [
  ['replace', 'Save Query As hands a saved tab’s transaction to its replacement'],
  ['lost', 'Save Query As gates a destination whose source session was lost'],
  ['copy', 'Save Query As gates a new copy while the source keeps its session'],
]) {
  test(name, async () => {
    const { connectionTarget } = await import('../src/operation-target.ts');
    const cfg = profile();
    const token = '00000000-0000-4000-8000-000000000008';
    const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
    const original = 'file:///source.sql';
    const workspace = { queryBindings: { [original]: binding } };
    await activateFresh({ profiles: [cfg], workspace });
    const { window } = state.vscode;
    const marker = `\n-- SQL Workbench bound query ${token}\n`;
    const source = editor(`BEGIN;${marker}`, original);
    const destination = editor(`SELECT 42;${marker}`, 'file:///destination.sql');
    window.activeTextEditor = source;
    await state.commands.get('dbClient.execute')();
    const scope = state.sessionTargets[0];
    assert.ok(scope);
    if (scenario === 'lost') state.connections.lostScopes.add(scope);

    state.documents.set(destination.document.uri.toString(), destination.document);
    const saveAs = state.vscode.workspace.saveAs;
    state.vscode.workspace.saveAs = async () => {
      if (scenario !== 'copy') {
        source.document.isClosed = true;
        state.closed(source.document);
      }
      return destination.document.uri;
    };
    try { await state.commands.get('dbClient.saveQueryAs')(); }
    finally { state.vscode.workspace.saveAs = saveAs; }

    window.activeTextEditor = destination;
    await state.commands.get('dbClient.execute')();
    if (scenario !== 'replace') {
      assert.deepEqual(state.sessionTargets, [scope]);
      assert.match(state.errors.at(-1), /session did not carry over/);
      await state.commands.get('dbClient.execute')();
      assert.notEqual(state.sessionTargets[1], scope);
    } else {
      assert.equal(scope.document, destination.document);
      assert.equal(state.sessionTargets[1], scope);
      assert.deepEqual(state.closedScopes, []);
      window.activeTextEditor = editor(`SELECT 0;${marker}`, original);
      await state.commands.get('dbClient.execute')();
      assert.match(state.errors.at(-1), /session did not carry over/);
    }
    assert.deepEqual(state.queryCalls, ['BEGIN', 'SELECT 42']);
    if (scenario === 'copy') {
      assert.equal(scope.document, source.document);
      assert.deepEqual(state.closedScopes, []);
      window.activeTextEditor = source;
      await state.commands.get('dbClient.execute')();
      assert.equal(state.sessionTargets[2], scope);
    }
  });
}

test('closing one bound copy does not gate another copy that still owns its session', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000007';
  const [a, b] = ['file:///copy-a.sql', 'file:///copy-b.sql'];
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [a]: binding, [b]: binding } };
  await activateFresh({ profiles: [cfg], workspace });
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const first = editor(sql, a), second = editor(sql, b);
  state.vscode.window.activeTextEditor = first;
  await state.commands.get('dbClient.execute')();
  state.vscode.window.activeTextEditor = second;
  await state.commands.get('dbClient.execute')();
  const errors = state.errors.length;
  first.document.isClosed = true;
  state.closed(first.document);
  state.vscode.window.activeTextEditor = second;
  await state.commands.get('dbClient.execute')();
  assert.equal(state.errors.length, errors);
  assert.equal(state.queryCalls.filter(sql => sql === 'SELECT 1').length, 3);
});

test('closing a bound session still gates a marker-only copy', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000008';
  const sourceUri = 'file:///bound.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  await activateFresh({ profiles: [cfg], workspace: { queryBindings: { [sourceUri]: binding } } });
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const source = editor(sql, sourceUri);
  state.vscode.window.activeTextEditor = source;
  await state.commands.get('dbClient.execute')();
  source.document.isClosed = true;
  state.closed(source.document);
  state.vscode.window.activeTextEditor = editor(sql, 'file:///marker-only-copy.sql');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /session for this query ended/i);
  assert.equal(state.queryCalls.filter(sql => sql === 'SELECT 1').length, 1);
});

test('closing or losing a bound query session freezes its editable result', async () => {
  const { connectionTarget, endpointTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  cfg.postgresSessionAffinity = endpointTarget(cfg);
  const token = '00000000-0000-4000-8000-000000000010';
  const sourceUri = 'file:///owned.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const sql = `SELECT * FROM t;\n-- SQL Workbench bound query ${token}\n`;

  for (const mode of ['close', 'lost']) {
    await activateFresh({ profiles: [cfg], workspace: { queryBindings: { [sourceUri]: binding } } });
    const source = editor(sql, sourceUri);
    state.vscode.window.activeTextEditor = source;
    await state.commands.get('dbClient.execute')();
    assert.equal(state.results.sets[0].readOnly, undefined);
    const oldId = state.results.sets[0].id;
    state.results.onMessage({ type: 'dirty', value: true });
    const freezes = state.results.freezeCalls;
    const replacements = state.results.replaceCalls;
    if (mode === 'close') {
      source.document.isClosed = true;
      state.closed(source.document);
    } else {
      state.connections.lostScopes.add(state.sessionTargets.at(-1));
      state.targetChanged();
    }
    assert.equal(state.results.freezeCalls, freezes + 1);
    assert.equal(state.results.replaceCalls, replacements);
    assert.match(state.results.sets[0].readOnly, /session ended|closed/i);
    const writes = state.backendWrites;
    await state.results.onMessage({ type: 'apply', id: oldId, changes: { updates: { 0: { 1: 'blocked' } }, inserts: [], deletes: [] } });
    assert.equal(state.backendWrites, writes);
  }
});

test('an observed rename persists a session loss gate before or after document close', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000001';
  const original = 'file:///before.sql';
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  for (const closeFirst of [false, true]) {
    const workspace = { queryBindings: { [original]: binding } };
    await activateFresh({ profiles: [cfg], workspace });
    const { window, Uri } = state.vscode;
    const source = editor(sql, original);
    window.activeTextEditor = source;
    await state.commands.get('dbClient.execute')();
    const close = () => { source.document.isClosed = true; state.closed(source.document); };
    if (closeFirst) close();
    const destination = new Uri('file:///after.sql');
    await state.renamed({ files: [{ oldUri: source.document.uri, newUri: destination }] });
    if (!closeFirst) close();
    assert.equal(state.closedScopes.length, 1);
    assert.equal(workspace.queryBindings[destination.toString()].sessionLost, true);
    const finalUri = new Uri('file:///final.sql');
    await state.renamed({ files: [{ oldUri: destination, newUri: finalUri }] });
    assert.equal(workspace.queryBindings[finalUri.toString()].sessionLost, true);

    await activateFresh({ profiles: [cfg], workspace });
    window.activeTextEditor = editor(sql, finalUri.toString());
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, []);
    assert.match(state.errors.at(-1), /session for this query ended when it was renamed/i);
    assert.equal(workspace.queryBindings[finalUri.toString()].sessionLost, undefined);
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, ['SELECT 1']);
  }
});

test('a language change keeps a bound query tab on its SQL session and open transaction', async () => {
  const { connectionTarget, endpointTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ production: true, database: 'shop' });
  cfg.postgresSessionAffinity = endpointTarget(cfg);
  const uri = 'file:///transfer.sql';
  const token = '00000000-0000-4000-8000-000000000003';
  const workspace = { queryBindings: { [uri]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } } };
  await activateFresh({ profiles: [cfg], workspace });
  const { window, workspace: vscodeWorkspace } = state.vscode;
  const ed = editor('', uri);
  window.activeTextEditor = ed;
  const run = sql => { ed.document.getText = () => sql + `;\n-- SQL Workbench bound query ${token}\n`; return state.commands.get('dbClient.execute')(); };
  await run('BEGIN');
  state.transactionStatus = 'active';
  await run('UPDATE accounts SET balance = balance - 100 WHERE id = 1');
  const session = state.sessionTargets.at(-1);
  // VS Code reports a language change as a close of the same document, which stays open.
  vscodeWorkspace.textDocuments.push(ed.document);
  try { state.closed(ed.document); }
  finally { vscodeWorkspace.textDocuments.length = 0; }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.closedScopes.length, 0);
  await run('COMMIT');
  assert.equal(state.sessionTargets.at(-1), session);
});

test('query editor sync never splits a surrogate pair', async () => {
  const { changedSpan } = await import('../src/query-editor.ts');
  for (const [previous, next] of [['😀', '😃'], ['😀', '😃😀'], ['𠮷', '𠮾𠮷'], ["SELECT '😀😀'", "SELECT '😀😃😀'"], ['a😀', 'a😀😀']]) {
    const { start, end, text } = changedSpan(previous, next);
    assert.equal(previous.slice(0, start) + text + previous.slice(end), next);
    assert.ok([previous.slice(0, start), previous.slice(end), text].every(part => part.isWellFormed()), JSON.stringify([previous, next]));
  }
});

test('production confirmations and labels reveal names that differ only by invisible characters', async () => {
  const { displayLabel, displayName, targetLabel } = await import('../src/operation-target.ts');
  for (const hidden of ['͏', '️', '᠋', '\u{e0100}', 'ㅤ', '\u00a0', '\u200a', '\u2800', '\u3000']) {
    assert.notEqual(displayName(`billing${hidden}`), 'billing');
    assert.match(targetLabel(profile({ production: true }), `billing${hidden}`, 'statement'), /billing\\u\{/);
  }
  assert.equal(displayName('café 東京 😀 two words'), 'café 東京 😀 two words');
  assert.equal(displayLabel('billing$(x)'), 'billing\\$(x)');
});

test('after a reload, sessions that ran statements report their lost transactions before running again', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000005';
  const uri = 'file:///reloaded.sql';
  const workspace = {
    queryBindings: { [uri]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } },
    usedSqlSessions: { tokens: [token], profiles: [cfg.id] },
  };
  await activateFresh({ profiles: [cfg], workspace });
  state.vscode.window.activeTextEditor = editor(`COMMIT;\n-- SQL Workbench bound query ${token}\n`, uri);
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /VS Code reloaded/);
  state.activeProfile = cfg.id;
  state.vscode.window.activeTextEditor = editor('COMMIT');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /connection was lost/i);
  assert.deepEqual(state.queryCalls, []);
  assert.deepEqual(workspace.usedSqlSessions, { tokens: [], profiles: [] });
});

test('browser activation ignores stale SQL workspace snapshots and requires a fresh bound target', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ engine: 'mysql' });
  const token = '00000000-0000-4000-8000-000000000051';
  const uri = 'file:///browser-stale.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = {
    queryBindings: { [uri]: binding },
    usedSqlSessions: { tokens: [token], profiles: [cfg.id] },
  };
  await activateFresh({ profiles: [cfg], workspace, web: true });
  state.schemas = ['public'];
  state.vscode.window.activeTextEditor = editor(`SELECT 1;\n-- SQL Workbench bound query ${token}\n`, uri);

  await state.commands.get('dbClient.execute')();

  assert.deepEqual(state.queryCalls, []);
  assert.deepEqual(workspace.queryBindings, { [uri]: binding });
  assert.deepEqual(workspace.usedSqlSessions, { tokens: [token], profiles: [cfg.id] });
});

test('browser unbound SQL chooses a per-document target before dispatch and never writes stale workspace state', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ engine: 'mysql' });
  const oldBinding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token: 'old' };
  const workspace = {
    queryBindings: { 'file:///old.sql': oldBinding },
    usedSqlSessions: { tokens: ['old'], profiles: [cfg.id] },
  };
  await activateFresh({ profiles: [cfg], workspace, web: true });
  const doc = editor('SELECT 1', 'untitled:browser.sql');
  state.vscode.window.activeTextEditor = doc;

  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
  assert.deepEqual(workspace.queryBindings, { 'file:///old.sql': oldBinding });
  assert.deepEqual(workspace.usedSqlSessions, { tokens: ['old'], profiles: [cfg.id] });
});

test('after a reload, every file bound to a used session reports it, even one whose marker was deleted', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000006';
  const [a, b] = ['file:///a.sql', 'file:///b.sql'];
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [a]: binding, [b]: binding }, usedSqlSessions: { tokens: [token], profiles: [] } };
  await activateFresh({ profiles: [cfg], workspace });
  // A copy keeps the marker and runs first; the original's marker was deleted.
  state.vscode.window.activeTextEditor = editor(`COMMIT;\n-- SQL Workbench bound query ${token}\n`, b);
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /VS Code reloaded/);
  const reported = state.errors.length;
  state.vscode.window.activeTextEditor = editor('COMMIT', a);
  await state.commands.get('dbClient.execute')();
  assert.equal(state.errors.length, reported + 1);
  assert.match(state.errors.at(-1), /VS Code reloaded/);
  assert.deepEqual(state.queryCalls, []);
});

test('acknowledging a sibling reload warning preserves an active shared-token session', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000009';
  const [a, b] = ['file:///reload-a.sql', 'file:///reload-b.sql'];
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = {
    queryBindings: { [a]: binding, [b]: binding },
    usedSqlSessions: { tokens: [token], profiles: [] },
  };
  await activateFresh({ profiles: [cfg], workspace });
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  state.vscode.window.activeTextEditor = editor(sql, a);
  await state.commands.get('dbClient.execute')();
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(workspace.usedSqlSessions.tokens, [token]);
  state.vscode.window.activeTextEditor = editor(sql, b);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(workspace.usedSqlSessions.tokens, [token]);
  assert.match(state.errors.at(-1), /session for this query ended/i);
});

test('a repeated shared-session run waits for its reload marker before dispatch', async () => {
  const cfg = profile();
  const workspace = { usedSqlSessions: { tokens: [], profiles: [cfg.id] } };
  await activateFresh({ profiles: [cfg], workspace });
  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /connection was lost/i);
  assert.deepEqual(workspace.usedSqlSessions.profiles, []);

  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  state.workspaceUpdate = async (key, value, values) => {
    if (key === 'usedSqlSessions' && value.profiles?.includes(cfg.id)) {
      entered();
      await resumed;
    }
    values[key] = value;
  };
  const run = state.commands.get('dbClient.execute')();
  await entered;
  assert.deepEqual(state.queryCalls, []);
  release();
  await run;
  assert.deepEqual(workspace.usedSqlSessions.profiles, [cfg.id]);
  assert.ok(state.queryCalls.includes('SELECT 1'));
  state.workspaceUpdate = undefined;
});

test('a failed reload-marker write blocks SQL and retries on the next run', async () => {
  const cfg = profile();
  await activateFresh({ profiles: [cfg] });
  state.workspaceUpdate = async (key, value) => {
    if (key === 'usedSqlSessions' && value.profiles?.includes(cfg.id)) throw new Error('workspace state unavailable');
  };
  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  state.workspaceUpdate = undefined;
  await state.commands.get('dbClient.execute')();
  assert.ok(state.queryCalls.includes('SELECT 1'));
});

test('shared-session reload markers are not evicted with query-token history', async () => {
  const profiles = Array.from({ length: 201 }, (_, i) => profile({ id: `shared-${i}` }));
  const workspace = {};
  await activateFresh({ profiles, active: profiles[0].id, workspace });
  for (const [i, cfg] of profiles.entries()) {
    state.activeProfile = cfg.id;
    state.vscode.window.activeTextEditor = editor('SELECT 1', `untitled:shared-${i}.sql`);
    await state.commands.get('dbClient.execute')();
  }
  assert.deepEqual(workspace.usedSqlSessions.profiles, profiles.map(cfg => cfg.id));
});

test('the reload record never drops the token of a query tab that is still open', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const workspace = { queryBindings: {} };
  const tokens = Array.from({ length: 202 }, (_, i) => {
    const token = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    workspace.queryBindings[`file:///q${i}.sql`] = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
    return token;
  });
  await activateFresh({ profiles: [cfg], workspace });
  for (const [i, token] of tokens.entries()) {
    state.vscode.window.activeTextEditor = editor(`SELECT ${i};\n-- SQL Workbench bound query ${token}\n`, `file:///q${i}.sql`);
    await state.commands.get('dbClient.execute')();
  }
  assert.ok(workspace.usedSqlSessions.tokens.includes(tokens[0]));
});

test('reload markers keep tokens referenced by closed saved queries', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = i => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const oldToken = token(1);
  const bindings = {
    'file:///closed-saved.sql': { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token: oldToken },
  };
  for (let i = 2; i <= 202; i++) {
    const uri = `file:///q${i}.sql`;
    bindings[uri] = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token: token(i) };
  }
  const workspace = { queryBindings: bindings };
  await activateFresh({ profiles: [cfg], workspace });
  const oldSql = `SELECT 1;\n-- SQL Workbench bound query ${oldToken}\n`;
  const old = editor(oldSql, 'file:///closed-saved.sql');
  state.vscode.window.activeTextEditor = old;
  await state.commands.get('dbClient.execute')();
  old.document.isClosed = true;
  state.closed(old.document);
  for (let i = 2; i <= 202; i++) {
    state.vscode.window.activeTextEditor = editor(`SELECT ${i};\n-- SQL Workbench bound query ${token(i)}\n`, `file:///q${i}.sql`);
    await state.commands.get('dbClient.execute')();
  }
  assert.ok(workspace.usedSqlSessions.tokens.includes(oldToken));

  await activateFresh({ profiles: [cfg], workspace });
  state.vscode.window.activeTextEditor = editor(oldSql, 'file:///closed-saved.sql');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /session for this query ended/i);
});

test('Set as Default Schema is recorded for the reload report', async () => {
  const cfg = profile();
  const workspace = {};
  await activateFresh({ profiles: [cfg], workspace });
  state.transactionStatus = 'idle';
  await state.commands.get('dbClient.setDefaultSchema')({ kind: 'schema', cfg, schema: 'analytics' });
  assert.deepEqual(workspace.usedSqlSessions?.profiles, [cfg.id]);
});

test('Run Statement on a whole-line selection runs the selected statement, not the next one', async () => {
  await activateFresh();
  const sql = 'SELECT 1;\nDROP TABLE b;';
  const at = offset => ({ offset });
  const document = { languageId: 'sql', isClosed: false, uri: new state.vscode.Uri('untitled:lines.sql'), version: 1, getText: () => sql, offsetAt: p => p.offset };
  const select = (start, end) => { state.vscode.window.activeTextEditor = { document, selection: { start: at(start), end: at(end), active: at(end) }, viewColumn: 1 }; };
  select(0, sql.indexOf('\n') + 1);
  await state.commands.get('dbClient.executeCurrent')();
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
  select(0, sql.length);
  await state.commands.get('dbClient.executeCurrent')();
  assert.match(state.errors.at(-1), /more than one statement/);
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
});

test('Set as Default Schema waits for the open PostgreSQL transaction to finish', async () => {
  await activateFresh();
  state.transactionStatus = 'active';
  await state.commands.get('dbClient.setDefaultSchema')({ kind: 'schema', cfg: profile(), schema: 'analytics' });
  assert.match(state.errors.at(-1), /Finish the open transaction/);
  assert.doesNotMatch(state.status.text, /analytics/);
});

test('Run Statement refuses a fragment that may lie inside a misjudged stored program', async () => {
  await activateFresh();
  const sql = 'CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1 end;\nEND;';
  state.vscode.window.activeTextEditor = editor(sql, undefined, sql.lastIndexOf('END'));
  await state.commands.get('dbClient.executeCurrent')();
  assert.match(state.errors.at(-1), /cannot tell where this statement ends/);
  assert.deepEqual(state.queryCalls, []);
});

test('a native save of an untitled bound tab reports its lost session before the saved file runs', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000004';
  const untitled = 'untitled:/home/u/Fixture · public.sql';
  const workspace = { queryBindings: { [untitled]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } } };
  await activateFresh({ profiles: [cfg], workspace });
  const text = sql => `${sql};\n-- SQL Workbench bound query ${token}\n`;
  const tab = editor(text('UPDATE t SET x = 1'), untitled);
  state.vscode.window.activeTextEditor = tab;
  await state.commands.get('dbClient.execute')();
  // File > Save writes the file, then VS Code disposes the untitled document and its SQL session.
  tab.document.isClosed = true;
  state.closed(tab.document);
  assert.equal(state.closedScopes.length, 1);
  state.vscode.window.activeTextEditor = editor(text('COMMIT'), 'file:///home/u/saved.sql');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /session for this query ended/);
  assert.deepEqual(state.queryCalls, ['UPDATE t SET x = 1']);
});

test('a batch stopped before a statement shows what already ran and replaces the discarded grid', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const oldId = state.results.sets[0].id;
  state.results.onMessage({ type: 'dirty', value: true, id: oldId });
  const ed = editor("UPDATE t SET name = 'x' WHERE id = 1;\nSELECT * FROM t;");
  window.activeTextEditor = ed;
  // The user types while the UPDATE runs.
  state.queryResponse = sql => { if (/^UPDATE/.test(sql)) ed.document.version++; };
  const errors = state.errors.length;
  try { await state.commands.get('dbClient.execute')(); } finally { state.queryResponse = undefined; }
  assert.deepEqual(state.results.output.slice(-2).map(o => [o.sql, o.ok]), [["UPDATE t SET name = 'x' WHERE id = 1", true], ['SELECT * FROM t', false]]);
  assert.match(state.results.output.at(-1).message, /^Not run: The SQL document changed/);
  assert.equal(state.errors.length, errors);
  assert.ok(!state.results.sets.some(set => set.id === oldId));
  const writes = state.backendWrites;
  await state.results.onMessage({ type: 'apply', id: oldId, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
  assert.equal(state.backendWrites, writes);
});

test('Refresh does not query a repeatable-read PostgreSQL session before its confirmation', async () => {
  const { endpointTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ production: true });
  cfg.postgresSessionAffinity = endpointTarget(cfg);
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t;\nBEGIN ISOLATION LEVEL REPEATABLE READ;');
  await state.commands.get('dbClient.execute')();
  state.transactionStatus = 'active';
  state.isolation = 'repeatable read';
  const before = state.queryCalls.length;
  const warning = window.showWarningMessage;
  window.showWarningMessage = async () => undefined; // the user cancels the refresh
  try { await state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id, dirty: false }); }
  finally { window.showWarningMessage = warning; }
  assert.ok(state.queryCalls.slice(before).every(sql => /^SHOW /.test(sql)), JSON.stringify(state.queryCalls.slice(before)));
});

test('a statement cannot dispatch after the document or its selected profile changes during confirmation', async () => {
  const { endpointTarget } = await import('../src/operation-target.ts');
  for (const change of ['document', 'profile']) {
    const cfg = profile({ production: true });
    cfg.postgresSessionAffinity = endpointTarget(cfg);
    const alternative = { ...cfg, id: 'second-profile', name: 'Second' };
    await activateFresh({ profiles: [cfg, alternative] });
    const { window } = state.vscode;
    const sql = 'UPDATE t SET name = NULL';
    const active = editor(sql);
    window.activeTextEditor = active;
    const warning = window.showWarningMessage;
    window.showWarningMessage = async (_message, _options, action) => {
      if (change === 'document') active.document.version++;
      else state.activeProfile = alternative.id;
      return action;
    };
    try { await state.commands.get('dbClient.execute')(); }
    finally { window.showWarningMessage = warning; }
    assert.ok(!state.queryCalls.includes(sql));
    assert.match(state.results.output.at(-1).message, /document changed|query target changed/i);
  }
});

test('custom Run accepts only acknowledged document versions and maps split-editor CRLF selections independently', async () => {
  await activateFresh();
  const { QueryEditor } = await import('../src/query-editor.ts');
  const raw = 'SELECT 1;\r\nSELECT 2;';
  const doc = { ...editor(raw).document, eol: 1 };
  const runs = [];
  const errors = [];
  const ui = new QueryEditor(context.extensionUri, {
    run: async (currentOnly, document, selection) => { runs.push({ currentOnly, document, selection }); },
    completionTarget: () => ({ dialect: 'postgres', targetKey: 'target' }),
    activeChanged() {},
    fail(error) { errors.push(error.message); },
  });
  const split = () => {
    let send;
    const disposes = () => ({ dispose() {} });
    ui.resolveCustomTextEditor(doc, {
      webview: {
        onDidReceiveMessage(listener) { send = listener; return disposes(); },
        postMessage: async () => true,
        asWebviewUri: uri => uri,
      },
      onDidChangeViewState: disposes,
      onDidDispose: disposes,
    });
    return message => send(message);
  };
  const left = split(), right = split();
  await left({ type: 'run', currentOnly: true, version: 1, start: 10, end: 10, cursor: 10 });
  await right({ type: 'run', currentOnly: false, version: 1, start: 0, end: 9, cursor: 9 });
  assert.deepEqual(runs.map(run => run.selection), [
    { text: raw, version: 1, start: 11, end: 11, cursor: 11 },
    { text: raw, version: 1, start: 0, end: 9, cursor: 9 },
  ]);
  doc.version++;
  await left({ type: 'run', currentOnly: true, version: 1, start: 10, end: 10, cursor: 10 });
  assert.equal(runs.length, 2);
  assert.match(errors.at(-1), /SQL document changed/);
});

test('result relabeling follows display-only changes and preserves the last label for its original endpoint', async () => {
  const { endpointTarget } = await import('../src/operation-target.ts');
  const origin = profile();
  origin.postgresSessionAffinity = endpointTarget(origin);
  await activateFresh({ profiles: [origin] });
  state.vscode.window.activeTextEditor = editor('SELECT id, name FROM t');
  await state.commands.get('dbClient.execute')();
  const result = state.results.sets[0];
  assert.match(result.targetLabel, /Fixture.*127\.0\.0\.1:5432/);
  state.profiles = [{ ...origin, name: 'Renamed', production: true }];
  state.targetChanged();
  const lastOrigin = result.targetLabel;
  assert.match(lastOrigin, /Production · Renamed.*127\.0\.0\.1:5432/);
  state.results.onMessage({ type: 'dirty', value: true });
  const freezes = state.results.freezeCalls;
  const replacements = state.results.replaceCalls;
  state.profiles = [{ ...origin, host: 'different.example', name: 'Replacement' }];
  state.targetChanged();
  assert.equal(result.targetLabel, lastOrigin);
  assert.match(state.results.sets[0].readOnly, /target changed or was deleted/i);
  assert.equal(state.results.freezeCalls, freezes + 1);
  assert.equal(state.results.replaceCalls, replacements);
});

test('deleting a connection freezes its editable result grid', async () => {
  await activateFresh();
  const { window } = state.vscode;
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.sets[0].readOnly, undefined);
  state.results.onMessage({ type: 'dirty', value: true });
  const warning = window.showWarningMessage;
  let detail;
  window.showWarningMessage = async (_message, options, action) => { detail = options?.detail; return action; };
  try { await state.commands.get('dbClient.deleteConnection')(); }
  finally { window.showWarningMessage = warning; }
  assert.match(detail, /unapplied grid edits.*discarded/i);
  assert.match(state.results.sets[0].readOnly, /connection was deleted/i);
});

test('an externally frozen dirty grid still gates a query rerun', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  state.results.onMessage({ type: 'dirty', value: true });
  state.profiles = [{ ...profile(), host: 'different.example' }];
  state.targetChanged();
  const warning = window.showWarningMessage;
  let asked = false;
  window.showWarningMessage = async message => {
    if (/Discard the edits in the result grid/.test(message)) asked = true;
    return undefined;
  };
  try {
    window.activeTextEditor = editor('SELECT 2');
    await state.commands.get('dbClient.execute')();
  } finally { window.showWarningMessage = warning; }
  assert.equal(asked, true);
  assert.deepEqual(state.queryCalls, ['SELECT * FROM t']);
});

test('delete gives cross-tab rollback details and cancellation keeps the profile', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  let choice;
  window.showWarningMessage = async (_message, { detail }) => {
    assert.match(detail, /all open query tabs.*Uncommitted work.*rolled back/i);
    return choice;
  };
  try {
    await state.commands.get('dbClient.deleteConnection')();
    assert.deepEqual(state.removed, []);
    choice = 'Delete';
    await state.commands.get('dbClient.deleteConnection')();
    assert.equal(state.removed[0]?.id, 'mock');
  } finally {
    window.showWarningMessage = warning;
  }
});

test('a MySQL profile requires production confirmation for Oracle-mode sequence access', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql', production: true })] });
  const { window } = state.vscode;
  const sql = 'SELECT invoice_seq.NEXTVAL FROM dual';
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  let prompts = 0;
  window.showWarningMessage = async (message, { detail }) => {
    assert.match(message, /Run this statement on production/);
    assert.ok(detail.includes(sql));
    prompts++;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.equal(prompts, 1);
    assert.deepEqual(state.queryCalls, []);
  } finally {
    window.showWarningMessage = warning;
  }
});

test('production generated views require confirmation before opening and refreshing at the current limit', async () => {
  const cfg = profile({ engine: 'mysql', production: true });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let approved = false;
  let duringPrompt;
  window.showWarningMessage = async (message, { detail }, action) => {
    assert.match(message, /Run this statement on production/);
    prompts.push(detail);
    await duringPrompt?.();
    return approved ? action : undefined;
  };
  try {
    await state.commands.get('dbClient.selectRows')({ kind: 'table', cfg, schema: 'public', table: 'v', view: true });
    assert.match(prompts.at(-1), /LIMIT 1000$/);
    assert.deepEqual(state.queryCalls, []);
    const doc = state.sessionTargets.at(-1).document;
    const run = () => state.queryActions.run(false, doc, { text: doc.getText(), version: doc.version, start: 0, end: 0, cursor: 0 });

    approved = true;
    await run();
    assert.match(state.results.sets[0].targetLabel, /View v$/);
    assert.match(state.results.sets[0].readOnly, /read only/i);
    const refresh = () => state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id });
    await state.queryActions.setRowLimit(7, doc);
    await refresh();
    assert.match(prompts.at(-1), /LIMIT 7$/);
    assert.equal(state.queryCalls.at(-1), prompts.at(-1));

    const before = state.queryCalls.length;
    duringPrompt = () => state.queryActions.setRowLimit(5, doc);
    await refresh();
    assert.equal(state.queryCalls.length, before);
    assert.match(state.results.output.at(-1).message, /result limit changed/i);
  } finally { window.showWarningMessage = warning; }
});

test('Apply replays a generated table preview using its current server-side row limit', async () => {
  const { endpointTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  cfg.postgresSessionAffinity = endpointTarget(cfg);
  await activateFresh({ profiles: [cfg] });
  await state.commands.get('dbClient.selectRows')({ kind: 'table', cfg, schema: 'public', table: 't', view: false });
  assert.match(state.queryCalls.at(-1), /LIMIT 1000$/);
  const doc = state.sessionTargets.at(-1).document;
  await state.queryActions.setRowLimit(5, doc);
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
  assert.equal(state.backendWrites, 1);
  assert.match(state.queryCalls.at(-1), /LIMIT 5$/);
  await state.queryActions.setRowLimit(0, doc);
  await state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id });
  assert.equal(state.queryCalls.at(-1), 'SELECT *\nFROM "public"."t"');
});

test('a PostgreSQL query remains readable when the catalog version or session provenance cannot be verified', async () => {
  const sql = 'SELECT * FROM public.t';
  const cfg = profile();
  await activateFresh({ profiles: [cfg] });
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.match(state.results.sets[0].readOnly, /could not verify/i);

  state.transactionStatus = 'active';
  let version = 0;
  state.postgresTableSnapshot = relation => {
    assert.deepEqual(relation, { schema: 'public', table: 't' });
    return { oid: 1, version: String(++version), database: state.currentDatabase, backend: 12 };
  };
  await state.commands.get('dbClient.execute')();
  assert.equal(version, 2);
  assert.deepEqual(state.queryCalls, [sql, sql]);
  assert.match(state.results.sets[0].readOnly, /could not verify/i);
});

test('credential classification follows the SQL batch and grid edit into history', async () => {
  await activateFresh();
  state.vscode.window.activeTextEditor = editor("SELECT 'fixture-value';\nALTER ROLE example PASSWORD 'fixture-value';");
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.output.length, 2);
  assert.ok(state.results.output.every(entry => entry.sensitive));

  await activateFresh();
  state.vscode.window.activeTextEditor = editor("UPDATE app_settings SET apiKey = 'fixture-value'");
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.output.at(-1).sensitive, true);

  await activateFresh();
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  state.editTarget = { schema: 'public', table: 't', columns: ['id', 'password'], pk: ['id'], canDelete: true };
  state.applyMode = 'unknown';
  await state.commands.get('dbClient.execute')();
  const changes = { updates: { 0: { 1: 'fixture-value' } }, inserts: [], deletes: [] };
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes });
  assert.equal(state.results.output.at(-1).ok, false);
  assert.equal(state.results.output.at(-1).sensitive, true);
});

test('SQL editor reports MySQL warning counts without issuing another SQL statement', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const sql = 'INSERT INTO t VALUES (1)';
  state.warningCounts.set(sql, 2);
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.match(state.results.output[0].message, /1 row\(s\) affected.*2 warnings.*SHOW WARNINGS/);
  assert.equal(state.results.output[0].ok, true);
});

test('an ordinary SQL deadlock preserves diagnostics and blocks the next write until acknowledged', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const failed = 'UPDATE t SET name = NULL', next = 'DELETE FROM t WHERE id = 1';
  state.queryFailure = { sql: failed, error: Object.assign(new Error('1213 Deadlock found'), { code: 'ER_LOCK_DEADLOCK' }) };
  const { window } = state.vscode;
  const execute = async sql => {
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
  };
  await execute(failed);
  assert.match(state.results.output[0].message, /1213 Deadlock found.*rolled back/);
  assert.equal(state.results.output[0].ok, false);
  const warning = window.showWarningMessage;
  let acknowledge = false;
  window.showWarningMessage = async (_message, { detail }, action) => {
    assert.match(detail, /rolled back/);
    return acknowledge ? action : undefined;
  };
  try {
    await execute('SHOW ERRORS');
    await execute(next);
    assert.deepEqual(state.queryCalls, [failed, 'SHOW ERRORS']);
    acknowledge = true;
    await execute(next);
    assert.deepEqual(state.queryCalls, [failed, 'SHOW ERRORS', next]);
  } finally { window.showWarningMessage = warning; }
});

test('a lock timeout preserves diagnostics and gates an uncertain transaction loss', async () => {
  const failed = 'UPDATE t SET name = NULL', next = 'DELETE FROM t WHERE id = 1';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  try {
    for (const rollbackOnTimeout of [false, true, undefined]) {
      await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
      state.rollbackOnTimeout = rollbackOnTimeout;
      state.queryFailure = { sql: failed, error: Object.assign(new Error('1205 Lock wait timeout'), { code: 'ER_LOCK_WAIT_TIMEOUT', sqlState: 'HY000' }) };
      const execute = async sql => { window.activeTextEditor = editor(sql); await state.commands.get('dbClient.execute')(); };
      let prompts = 0;
      window.showWarningMessage = async (_message, { detail }, action) => {
        prompts++;
        assert.match(detail, /may have rolled back/);
        assert.equal(action, 'Acknowledge Rollback');
      };
      await execute(failed);
      await execute('SHOW WARNINGS');
      await execute(next);
      assert.equal(prompts, rollbackOnTimeout === false ? 0 : 1);
      assert.deepEqual(state.queryCalls, rollbackOnTimeout === false ? [failed, 'SHOW WARNINGS', next] : [failed, 'SHOW WARNINGS']);
    }
  } finally { window.showWarningMessage = warning; }
});

test('an uncertain SQL response stays gated even after results from the old session disappear', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const sql = 'UPDATE t SET name = NULL';
  window.activeTextEditor = editor(sql);
  state.queryFailure = { sql, error: new Error('database socket closed') };
  await state.commands.get('dbClient.execute')();
  assert.match(state.results.output.at(-1).message, /outcome is unknown.*Check what committed/i);
  state.queryFailure = undefined;
  window.activeTextEditor = editor(sql, 'file:///reopened.sql');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.match(state.errors.at(-1), /outcome is unknown/i);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql, sql]);
});

test('a received write remains successful and shows a read-only result after profile removal', async () => {
  await activateFresh({ profiles: [profile()] });
  const sql = 'UPDATE t SET name = NULL RETURNING id';
  state.queryResponse = query => {
    if (query !== sql) return;
    state.profiles = [];
    return { fields: ['id'], raw: [], rows: [[1]], affected: 1, command: 'UPDATE' };
  };
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.equal(state.results.output[0].ok, true);
  assert.match(state.results.output[0].message, /UPDATE.*1 row/);
  assert.deepEqual(state.results.sets[0].rows, [['1']]);
  assert.match(state.results.sets[0].readOnly, /SQL session ended/);
});

test('PostgreSQL results identify a fallback table and separate ambiguous and unknown origins', async () => {
  await activateFresh();
  const execute = async sql => {
    state.vscode.window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    return state.results.sets[0];
  };
  state.editTarget = { schema: 'fallback', table: 't', columns: ['id', 'name'], pk: ['id'] };
  const fallback = await execute('SELECT * FROM t');
  assert.match(fallback.targetLabel, /Schema fallback · Table t/);
  assert.match(fallback.readOnly, /selected relation does not match/);
  state.raw = [{ tableID: 1 }, { tableID: 2 }];
  assert.match((await execute('SELECT * FROM t JOIN other USING (id)')).targetLabel, /Multiple result sources/);
  state.raw = [{ tableID: 0 }];
  const expression = await execute('SELECT 42');
  assert.match(expression.targetLabel, /Result source unknown/);
  assert.doesNotMatch(expression.targetLabel, /Schema public/);
});

test('default schema selection updates the active connection only after the driver verifies it', async () => {
  const selected = profile({ id: 'selected' });
  await activateFresh({ profiles: [profile(), selected] });
  const setDefault = state.commands.get('dbClient.setDefaultSchema');
  const node = { kind: 'schema', cfg: selected, schema: 'analytics' };
  state.rejectSchema = true;
  await setDefault(node);
  assert.equal(state.activeProfile, 'mock');
  assert.equal(state.syncedSchema, 1);
  assert.match(state.errors.at(-1), /could not select schema/i);
  state.rejectSchema = false;
  await setDefault(node);
  assert.equal(state.activeProfile, 'selected');
  assert.match(state.status.text, /analytics/);
});

test('a forged delete request for an editable partial result cannot reach the driver', async () => {
  await activateFresh();
  state.editTarget = { schema: 'public', table: 't', columns: ['id', 'name'], pk: ['id'] };
  state.vscode.window.activeTextEditor = editor('SELECT id, name FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  assert.equal(grid.readOnly, undefined);
  assert.match(grid.deleteDisabled, /every column/);
  await state.results.onMessage({ type: 'apply', id: grid.id, changes: { updates: {}, deletes: [0], inserts: [] } });
  assert.equal(state.applyCalls, 0);
  assert.match(state.errors.at(-1), /every column/);
});

test('later result sets and refreshes share the batch data budget', async () => {
  await activateFresh();
  const first = 'SELECT 1', second = 'SELECT 2', third = 'SELECT 3';
  const large = 'x'.repeat(3 * 1024 * 1024);
  state.rowsByStatement.set(first, [[1, large]]);
  state.rowsByStatement.set(second, [[2, large]]);
  state.vscode.window.activeTextEditor = editor([first, second, third].join('; '));
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.sets[0].rows.length, 1);
  const capped = state.results.sets[1];
  assert.deepEqual(capped.rows, []);
  assert.equal(capped.truncation, 'Batch data limit reached');
  assert.match(state.results.output[1].message, /batch data limit 8 MiB/);
  assert.equal(state.results.sets[2].rows.length, 1);
  const remainingAtSecond = state.queryBudgets[1];
  await state.results.onMessage({ type: 'refresh', id: capped.id });
  assert.ok(state.queryBudgets.at(-1) < remainingAtSecond);
  assert.match(state.results.output.at(-1).message, /batch data limit 8 MiB/);
  assert.equal(state.results.sets[1].rows.length, 0);
});

test('explicit Disconnect waits for SQL to finish and requires cross-tab rollback acknowledgement', async () => {
  const workspace = {};
  await activateFresh({ workspace });
  state.openSqlSessions = true;
  let entered, resume;
  const inMetadata = new Promise(resolve => { entered = resolve; });
  const metadataReady = new Promise(resolve => { resume = resolve; });
  state.metadataWait = () => { entered(); return metadataReady; };
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  const run = state.commands.get('dbClient.execute')();
  const disconnect = state.commands.get('dbClient.disconnect');
  await inMetadata;
  await disconnect();
  assert.deepEqual(state.disconnects, []);
  resume();
  await run;
  const warning = window.showWarningMessage;
  window.showWarningMessage = async (_message, { detail }, action) => {
    assert.equal(action, 'Disconnect');
    assert.match(detail, /all query tabs.*rolls back uncommitted work/);
  };
  try {
    await disconnect();
    assert.deepEqual(state.disconnects, []);
  } finally { window.showWarningMessage = warning; }
  await disconnect();
  assert.deepEqual(state.disconnects, ['mock']);
  assert.deepEqual(workspace.usedSqlSessions.profiles, []);
  assert.match(state.results.sets[0].readOnly, /disconnected/);
});

test('Stop aborts a stalled result metadata connection and leaves the SQL transaction alone', async () => {
  await activateFresh();
  let entered;
  const inMetadata = new Promise(resolve => { entered = resolve; });
  state.editTargetWait = () => { entered(); return new Promise(() => {}); };
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t; SELECT 42');
  const run = state.commands.get('dbClient.execute')();
  await inMetadata;
  await state.commands.get('dbClient.stop')();
  await run;
  assert.equal(state.cancelCalls, 0);
  assert.deepEqual(state.abortedDrivers, [state.connections.metadataDriver]);
  assert.deepEqual(state.queryCalls, ['SELECT * FROM t']);
  assert.equal(state.results.output[0].ok, true);
});

test('Stop releases an execution slot waiting on unopened SQL or metadata connections', async () => {
  for (const setup of ['driverWait', 'metadataWait']) {
    await activateFresh();
    let entered;
    const opening = new Promise(resolve => { entered = resolve; });
    state[setup] = () => { entered(); return new Promise(() => {}); };
    state.vscode.window.activeTextEditor = editor('SELECT * FROM t; SELECT 42');
    const run = state.commands.get('dbClient.execute')();
    await opening;
    assert.equal(state.commandContext.get('dbClient.executing'), true);
    assert.equal(state.queryEditorRunning, true);
    await state.commands.get('dbClient.stop')();
    await run;
    assert.equal(state.commandContext.get('dbClient.executing'), false);
    assert.equal(state.queryEditorRunning, false);
    assert.equal(state.abortCalls, 0);
    assert.deepEqual(state.queryCalls, setup === 'driverWait' ? [] : ['SELECT * FROM t']);
  }
});

test('Stop aborts a stalled MySQL table guard while leaving the original query session alone', async () => {
  const cfg = profile({ engine: 'mysql', database: 'public' });
  await activateFresh({ profiles: [cfg] });
  const { connections } = state;
  const sql = connections.retainedDriver(connections.sharedDrivers, cfg.id, cfg.engine);
  state.guardDriver = new connections.metadataDriver.constructor();
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  sql.pinResultTable = guard => {
    entered();
    return guard.hold(new Promise(() => {}));
  };
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  const run = state.commands.get('dbClient.execute')();
  await checking;
  await state.commands.get('dbClient.stop')();
  await run;
  assert.deepEqual(state.abortedDrivers, [state.guardDriver]);
  assert.equal(state.cancelCalls, 0);
  assert.deepEqual(state.queryCalls, []);
});

async function mysqlGuardFixture(guardStatus = 1) {
  const cfg = profile({ engine: 'mysql', database: 'public' });
  await activateFresh({ profiles: [cfg] });
  const sql = state.connections.retainedDriver(state.connections.sharedDrivers, cfg.id, cfg.engine);
  const guard = state.guardDriver = new state.connections.metadataDriver.constructor();
  const events = [];
  let closed;
  const guardClosed = new Promise(resolve => { closed = resolve; });
  guard.query = async q => {
    events.push(q);
    return guard.hold(Promise.resolve({ fields: [], raw: [], rows: [], serverStatus: guardStatus }));
  };
  guard.close = async () => { events.push('close'); closed(); };
  sql.pinResultTable = async () => ({ id: '7', columns: new Map(), probe: 'probe' });
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  return { sql, guard, events, guardClosed };
}

test('the MySQL table guard closes once the SELECT has opened the table, before its rows finish', async () => {
  for (const [status, editable] of [[1, true], [0, false]]) {
    const { events, guardClosed } = await mysqlGuardFixture(status);
    let finish;
    state.queryResponse = q => q === 'SELECT * FROM t' && new Promise(resolve => { finish = resolve; });
    const run = state.commands.get('dbClient.execute')();
    await guardClosed;
    assert.deepEqual(events, ['DO 0', 'close']);
    finish({ fields: ['id', 'name'], raw: [{}, {}], rows: [[1, 'Ada']], command: 'SELECT' });
    await run;
    assert.deepEqual(state.results.sets[0].rows, [['1', 'Ada']]);
    assert.deepEqual(state.mysqlTable, editable ? { schema: 'public', table: 't', id: '7', columns: new Map(), probe: 'probe' } : undefined);
  }
});

test('a MySQL SELECT that cannot open its table within the guard timer returns a read-only result', async t => {
  const { sql, guard, events } = await mysqlGuardFixture();
  const query = sql.query;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  // The SELECT reaches its columns only after the guard gives up, as when it queues behind a DDL waiting for the guard.
  sql.query = function (q, ...args) {
    if (q !== 'SELECT * FROM t') return query.call(this, q, ...args);
    entered();
    return new Promise(resolve => { guard.abort = () => { state.abortedDrivers.push(guard); resolve(); }; })
      .then(() => query.call(this, q, ...args));
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = state.commands.get('dbClient.execute')();
  await waiting;
  t.mock.timers.tick(2_000);
  await run;
  assert.deepEqual(state.abortedDrivers, [guard]);
  assert.deepEqual(state.results.sets[0].rows, [['1', 'Ada']]);
  assert.equal(state.mysqlTable, undefined);
  assert.ok(events.includes('close'));
});

test('a MySQL SELECT that fails after its columns arrive still releases the table guard', async () => {
  const { events } = await mysqlGuardFixture();
  state.queryResponse = q => q === 'SELECT * FROM t' && Promise.reject(Object.assign(new Error('Query execution was interrupted'), { sqlState: '70100' }));
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(events.slice(0, 2), ['DO 0', 'close']);
  assert.equal(state.results?.sets?.length ?? 0, 0);
  assert.equal(state.mysqlTable, undefined);
});

test('a second Stop closes the session while a check before the statement waits on it', async () => {
  await activateFresh();
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  state.stallSearchPath = entered;
  state.vscode.window.activeTextEditor = editor('SELECT 42');
  const run = state.commands.get('dbClient.execute')();
  await checking;
  assert.equal(state.commandContext.get('dbClient.executing'), true);
  await state.commands.get('dbClient.stop')();
  assert.equal(state.cancelCalls, 1);
  assert.equal(state.abortCalls, 0);
  await state.commands.get('dbClient.stop')();
  await run;
  assert.equal(state.abortCalls, 1);
  assert.deepEqual(state.queryCalls, []);
});

test('Stop reaches the SQL connection checking PostgreSQL transaction status before confirmation', async () => {
  await activateFresh();
  state.production = true;
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  state.stallTransactionStatus = entered;
  state.vscode.window.activeTextEditor = editor('UPDATE t SET v = 1');
  const run = state.commands.get('dbClient.execute')();
  const driver = await checking;
  assert.equal(state.commandContext.get('dbClient.executing'), true);
  await state.commands.get('dbClient.stop')();
  assert.deepEqual(state.cancelledDrivers, [driver]);
  assert.deepEqual(state.abortedDrivers, []);
  await state.commands.get('dbClient.stop')();
  await run;
  assert.deepEqual(state.abortedDrivers, [driver]);
  assert.deepEqual(state.queryCalls, []);
});

test('an editable result that finishes after its query tab closes is published read-only', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000009';
  const uri = 'file:///late-result.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  await activateFresh({ profiles: [cfg], workspace: { queryBindings: { [uri]: binding } } });
  state.transactionStatus = 'active';
  const tab = editor(`SELECT * FROM t;\n-- SQL Workbench bound query ${token}\n`, uri);
  state.vscode.window.activeTextEditor = tab;
  let entered, resume;
  const inMetadata = new Promise(resolve => { entered = resolve; });
  const ready = new Promise(resolve => { resume = resolve; });
  state.editTargetWait = () => { entered(); return ready; };
  const run = state.commands.get('dbClient.execute')();
  await inMetadata;
  tab.document.isClosed = true;
  state.closed(tab.document);
  resume();
  await run;
  assert.deepEqual(state.results.sets[0].rows, [['1', 'Ada']]);
  assert.match(state.results.sets[0].readOnly, /SQL session ended/);
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] } });
  assert.equal(state.applyCalls, 0);
});

test('Run All refuses ambiguous quoting and Run Selection sends the selected SQL verbatim', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const text = "SELECT 0;\nSELECT 'a\\'; -- literal quote ends here ';\nSELECT 2;\nSELECT 3;";
  const tab = editor(text);
  state.vscode.window.activeTextEditor = tab;
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /string-escape settings/);
  assert.deepEqual(state.queryCalls, []);
  const selected = "SELECT 'a\\'; -- literal quote ends here '";
  const start = text.indexOf(selected);
  await state.queryActions.run(false, tab.document, { text, version: 1, start, end: start + selected.length, cursor: start });
  assert.deepEqual(state.queryCalls, [selected]);
});

test('Stop gives the driver an exclusively owned helper that can interrupt the running statement', async () => {
  await activateFresh();
  let dispatched, finish;
  const running = new Promise(resolve => { dispatched = resolve; });
  state.queryResponse = sql => sql === 'UPDATE t SET v = 1' && (dispatched(), new Promise(resolve => { finish = resolve; }));
  state.vscode.window.activeTextEditor = editor('UPDATE t SET v = 1');
  const run = state.commands.get('dbClient.execute')();
  await running;
  await state.commands.get('dbClient.stop')();
  assert.equal(state.cancelCalls, 1);
  assert.equal(state.freshCalls, 1);
  assert.ok(state.cancelHelper?.query, 'Stop must pass a dedicated helper session to cancel');
  finish({ fields: [], raw: [], rows: [], affected: 0, command: 'UPDATE' });
  await run;
});

test('CSV Export uses the full database buffer even when the grid displays a BLOB label', async () => {
  await activateFresh();
  const bytes = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
  state.rows = [[bytes, '=1+1']];
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  assert.equal(grid.rows[0][0], 'BLOB (100 bytes)');
  await state.results.onMessage({ type: 'export', id: grid.id });
  assert.equal(state.exported, `id,name\r\n0x${bytes.toString('hex')},'=1+1`);
});

test('saving a profile whose MySQL sessions cannot be verified warns first and still allows saving', async () => {
  await activateFresh();
  const cfg = profile({ id: 'new-prod', name: 'Orders', engine: 'mysql', production: true });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let approve = false;
  window.showWarningMessage = async (message, { detail }, action) => {
    prompts.push(message);
    assert.match(detail, /performance_schema\.session_account_connect_attrs.*Select Rows.*KILL QUERY.*PROCESSLIST_ID, ATTR_NAME and ATTR_VALUE[\s\S]*SELECT command denied$/);
    assert.doesNotMatch(detail, /performance_schema\.threads|variables_by_thread/);
    if (approve) return action;
  };
  try {
    state.connectionDraft = { cfg };
    state.sessionWarning = 'SELECT command denied';
    await state.commands.get('dbClient.addConnection')();
    assert.deepEqual(state.savedProfiles, []);
    approve = true;
    await state.commands.get('dbClient.addConnection')();
    assert.deepEqual(state.savedProfiles, [cfg]);
    state.sessionWarning = undefined;
    await state.commands.get('dbClient.addConnection')();
  } finally { window.showWarningMessage = warning; }
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Orders cannot verify its SQL sessions/);
  assert.equal(state.savedProfiles.length, 2);
});

test('CSV Export warns before writing a truncated result', async () => {
  await activateFresh();
  state.queryResponse = sql => sql === 'SELECT * FROM t' && {
    fields: ['id', 'name'], raw: [{ tableID: 1, columnID: 1 }, { tableID: 1, columnID: 2 }],
    rows: [[1, 'Ada']], truncated: true, command: 'SELECT',
  };
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let approve = false;
  window.showWarningMessage = async (message, { detail }, action) => {
    prompts.push(message);
    assert.match(detail, /^Row limit reached\. The file will contain only the 1 row in this result.*LIMIT and OFFSET/);
    if (approve) return action;
  };
  try {
    state.exported = undefined;
    await state.results.onMessage({ type: 'export', id: grid.id });
    assert.equal(state.exported, undefined);
    approve = true;
    await state.results.onMessage({ type: 'export', id: grid.id });
    assert.equal(state.exported, 'id,name\r\n1,Ada');
  } finally { window.showWarningMessage = warning; }
  assert.deepEqual(prompts, ['Export only the 1 row in this result?', 'Export only the 1 row in this result?']);
});
