import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { Connections, Navigator, ObjectInfo, promptConnection, reviseConnection, errText } from './navigator.ts';
import type { Node, QueryScope } from './navigator.ts';
import { ResultsView } from './results.ts';
import { SchemasView, schemasViewId } from './schemas-view.ts';
import { QueryEditor, queryEditorId, rowLimitLabel, rowLimits } from './query-editor.ts';
import type { QueryText } from './query-editor.ts';
import type { GridSet } from './results.ts';
import { schemas, tables, columns, columnNames, tableNames, editTarget, applyEdits, binaryColumns, canIdentifyMySqlTable, CommitOutcomeUnknownError,
  UserTransactionRolledBackError, PostgresEncodingError, acknowledgeRollback, transactionRollbackNotice, recordStatementRollback, serverError, currentCatalogSnapshot } from './drivers.ts';
import type { ConnConfig, Driver, Result } from './drivers.ts';
import { splitForExecution, statementAt, uncertainSplit, editableRelation, isTransactionControl, commitsTransaction, endsPostgresTransaction, postgresEncodingCommand, readsOnly, setsSession,
  requiresProductionConfirmation, selectFrom, buildEdits, show, toCsv, incompleteDeleteProjection, queryMarkerScan, sameQueryMarkers } from './sql.ts';
import type { EditTarget, QueryMarker } from './sql.ts';
import { connectionTarget, hasPostgresSessionAffinity, matchesQueryBinding, postgresAffinityRequired, requireBoundPostgresSchema, sameRetainedTarget, targetLabel,
  commandMessage, displayLabel, displayName, displaySql, mysqlGridProofRequired } from './operation-target.ts';
import { resultBudgetBytes, resultBudgetLabel } from './result-budget.ts';
import { containsCredentialSql } from './query-history.ts';

/** What the extension keeps for each result tab: the grid sent to the webview plus what edits need. */
type TableRef = Pick<EditTarget, 'schema' | 'table'>;
type ResultSource = (TableRef & { view?: boolean }) | 'unknown' | 'multiple';
type TablePreview = { statement: string; rowLimit: number; relation: TableRef; view: boolean };
interface Live {
  cfg: ConnConfig; driver: Driver; sql: string; rows: unknown[][]; target?: EditTarget; grid: GridSet;
  scope?: EditorQueryScope; sessionSchema?: string; resultSchema?: string; database?: string;
  tablePreview?: TablePreview; source?: ResultSource; retainedBytes: number; historySensitive?: boolean;
}
type RunningOperation = { driver: Driver; cfg: ConnConfig; cancel?: Promise<void>; auxiliary: boolean };
interface Execution { stop: AbortController; operation?: RunningOperation; readonly stopped: boolean }
type StatementApproval = { profile: ConnConfig; database?: string; verify?: () => Promise<void> };
type EditorQueryScope = QueryScope & { token: string; bindingUri: string; tablePreview?: TablePreview };
type QueryCommandSource = vscode.Uri | { queryDocument: vscode.TextDocument };
type QueryBinding = { profileId: string; target: string; token: string; schema?: string; sessionLost?: true | 'saveAs' };
type QueryTarget = { bound: boolean; scope?: EditorQueryScope; cfg?: ConnConfig; schema?: string; token?: string };
const queryMarker = (token: string) => `-- SQL Workbench bound query ${token}`;
const markerScan = (doc: vscode.TextDocument, dialect?: ConnConfig['engine'], forInsertion = false) => queryMarkerScan(doc.getText(), dialect, forInsertion);
const markerInsertion = (length: number, token: string, canAppend: boolean) => ({
  offset: canAppend ? length : 0, text: (canAppend ? '\n' : '') + queryMarker(token) + '\n',
});
const queryBindingsKey = 'queryBindings';
const browserTargetNotice = 'Target chosen for this browser tab. A reload ends its SQL sessions. Check what committed before running again.';
const postgresOpenTransactionRequired = 'The PostgreSQL endpoint may switch backends between statements. Start an explicit transaction, or verify the endpoint session mode in Edit Connection.';
const resultSessionEnded = 'The SQL session ended. Run the query again before editing.';
const previewSql = (preview: TablePreview, rowLimit: number) => rowLimit > 0 ? `${preview.statement}\nLIMIT ${rowLimit}` : preview.statement;
async function observePostgresTarget(d: Driver) {
  const { rows } = await d.query('SELECT pg_catalog.current_schema(), pg_catalog.array_to_json(pg_catalog.current_schemas(true)), pg_catalog.pg_backend_pid(), pg_catalog.current_database()');
  const [schema, path, backend, database] = rows[0] ?? [];
  if (typeof database !== 'string' || !database || backend == null) throw new Error('The current PostgreSQL database could not be verified.');
  const lookupOrder: string[] = JSON.parse(String(path));
  return { schema: schema == null ? undefined : String(schema), lookupOrder, backend, database };
}
const resultLabel = (cfg: ConnConfig, schema?: string, source?: ResultSource, database?: string) => {
  if (source === 'unknown') return targetLabel(cfg, undefined, 'database', database) + ' · Result source unknown';
  if (source === 'multiple') return targetLabel(cfg, undefined, 'database', database) + ' · Multiple result sources';
  if (source) return targetLabel(cfg, source.schema, 'result', database) + (source.view ? ' · View ' : ' · Table ') + displayName(source.table);
  return targetLabel(cfg, schema, 'result', database);
};

let activeConnections: Connections | undefined;
export function deactivate() {
  const conns = activeConnections;
  activeConnections = undefined;
  return conns?.dispose();
}

export function activate(ctx: vscode.ExtensionContext) {
  const conns = activeConnections = new Connections(ctx);
  const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
  const navigator = new Navigator(conns, media);
  const info = new ObjectInfo();
  const results = new ResultsView(media);
  const navView = new SchemasView(navigator, media, ctx.workspaceState);
  const infoView = vscode.window.createTreeView('dbClient.objectInfo', { treeDataProvider: info });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);

  let live: Live[] = [];
  let execution: Execution | undefined;
  let dirty = false; // the grid has edits that were not applied
  let gridIds = 0;
  const openingQueries = new Set<string>();
  const queryScopes = new Map<vscode.TextDocument, EditorQueryScope>();
  const querySaveTargets = new WeakMap<vscode.TextDocument, vscode.Uri>();
  const pendingQuerySaves = new Map<vscode.TextDocument, string | undefined>();
  // Browser tabs can share the workspace memento while owning independent database sessions.
  const sqlStorage = vscode.env.uiKind === vscode.UIKind.Web ? undefined : ctx.workspaceState;
  const browserTargets = new WeakMap<vscode.TextDocument, ConnConfig>();
  const queryBindings = new Map(Object.entries(sqlStorage?.get<Record<string, QueryBinding>>(queryBindingsKey) ?? {}));
  const closedQuerySessions = new Map<string, string>();
  const postgresDatabases = new WeakMap<Driver, string>();
  // Server code (set_config in a function, a DO block, ROLLBACK of SET LOCAL) can change search_path without a SET
  // statement. SHOW takes no snapshot, so it is safe in any transaction.
  const searchPaths = new WeakMap<Driver, string>();
  const searchPathChanged = async (d: Driver) => {
    const path = String((await d.query('SHOW search_path').catch(() => undefined))?.rows[0]?.[0]);
    const before = searchPaths.get(d);
    searchPaths.set(d, path);
    return before !== undefined && before !== path;
  };
  const columnCache = new Map<string, { until: number; names: Promise<string[]> }>();
  const persistQueryBindings = (bindings = queryBindings) => sqlStorage?.update(queryBindingsKey, Object.fromEntries(bindings)) ?? Promise.resolve();
  const recordQueryBinding = (scope: EditorQueryScope) => {
    const { cfg, schema, bindingUri, token } = scope;
    queryBindings.set(bindingUri, { profileId: cfg.id, target: connectionTarget(cfg), schema, token });
    return persistQueryBindings();
  };
  const savedTarget = (cfg: ConnConfig) => conns.list().find(c => c.id === cfg.id && sameRetainedTarget(c, cfg));
  const savedProfile = (cfg: ConnConfig) => savedTarget(cfg) ?? cfg;
  const bindingProfile = (binding?: QueryBinding) => binding && conns.list().find(c => c.id === binding.profileId && matchesQueryBinding(c, binding.target));
  // Marker tokens whose SQL session ended with their document. A native save reopens the query under a new URI, so the
  // first run of any document carrying the token reports the lost transaction.
  const endedSessions = new Set<string>();
  // Query tabs and shared connections whose SQL session ran statements. Deactivate cannot write workspace state, so
  // they are recorded while in use: the next activation reports the sessions a reload or extension-host restart ended.
  const usedSessionsKey = 'usedSqlSessions';
  const used = sqlStorage?.get<{ tokens?: string[]; profiles?: string[] }>(usedSessionsKey) ?? {};
  const usedTokens = new Set(used.tokens ?? []), usedProfiles = new Set(used.profiles ?? []);
  const pendingUsed = new Map<Set<string>, Set<string>>([
    [usedTokens, new Set<string>()], [usedProfiles, new Set<string>()],
  ]);
  for (const token of usedTokens) endedSessions.add(token);
  // Each file bound to such a session reports it too: copies can share a token, and the marker can be deleted.
  let flagged = false;
  for (const [uri, binding] of queryBindings) {
    if (usedTokens.has(binding.token) && !binding.sessionLost) { queryBindings.set(uri, { ...binding, sessionLost: true }); flagged = true; }
  }
  if (flagged) void persistQueryBindings().then(undefined, () => {});
  for (const id of usedProfiles) conns.markLost(id);
  const persistUsedSessions = () => sqlStorage?.update(usedSessionsKey, { tokens: [...usedTokens], profiles: [...usedProfiles] }) ?? Promise.resolve();
  const recordUsed = async (set: Set<string>, value: string, use: boolean) => {
    const pending = pendingUsed.get(set)!;
    if (set.has(value) === use && !pending.has(value)) return;
    if (use) set.add(value); else set.delete(value);
    // Retain every token needed by an open tab or a saved binding, including after a reload.
    if (set === usedTokens && set.size > 200) {
      const referenced = new Set([...queryBindings.values()].map(binding => binding.token));
      for (const scope of queryScopes.values()) referenced.add(scope.token);
      const expired = [...set].find(old => !referenced.has(old));
      if (expired) set.delete(expired);
    }
    try { await persistUsedSessions(); pending.delete(value); }
    catch (error) { pending.add(value); throw error; }
  };
  const forgetUsedToken = async (token: string, except?: EditorQueryScope) => {
    if ([...queryScopes.values()].some(scope => scope !== except && scope.token === token && conns.hasQuerySession(scope))) return;
    await recordUsed(usedTokens, token, false);
  };
  const closeQueryDocument = (scope: EditorQueryScope) => {
    const key = scope.bindingUri;
    queryScopes.delete(scope.document);
    for (let index = 0; index < live.length; index++) {
      if (live[index].scope === scope && live[index].target) {
        finishGrid(index, live[index], 'The query tab closed and ended its SQL session. Run the query again before editing.', true);
      }
    }
    if (conns.hasQuerySession(scope)) {
      endedSessions.add(scope.token);
      if (queryBindings.get(key)?.token === scope.token) closedQuerySessions.set(key, scope.token);
    }
    return conns.closeQuery(scope);
  };
  const queryTarget = (doc: vscode.TextDocument): QueryTarget => {
    const scope = queryScopes.get(doc);
    const binding = queryBindings.get(doc.uri.toString());
    const bindingCfg = scope ? undefined : bindingProfile(binding);
    const scan = markerScan(doc, scope?.cfg.engine ?? bindingCfg?.engine);
    if (scan.ambiguous) return { bound: true, scope };
    const markers = scan.markers;
    const token = markers.length === 1 ? markers[0].token : undefined;
    if (scope) {
      if ((binding && binding.token !== scope.token) || (markers.length && token !== scope.token)) return { bound: true, scope };
      return { bound: true, scope, cfg: savedTarget(scope.cfg), schema: sessionSchema(scope.cfg, scope) };
    }
    if (binding) {
      if (!token || token !== binding.token) return { bound: true };
      return { bound: true, cfg: bindingCfg, schema: binding.schema, token };
    }
    // Older generated query tabs used this filename pattern and never recorded their connection.
    if (/[^/]+ · [^/]+\.sql$/i.test(doc.uri.path) || markers.length) return { bound: true };
    const cfg = conns.active;
    return { bound: false, cfg, schema: cfg && conns.defaults.get(cfg.id) };
  };
  // Column names of a table, or table names of a schema when no table is given.
  const metadataNames = async (doc: vscode.TextDocument, refSchema?: string, table?: string) => {
    const target = queryTarget(doc);
    if (!target.cfg) return [];
    const { cfg } = target;
    const schema = refSchema ?? target.schema;
    const key = JSON.stringify([cfg.id, cfg.targetRevision, schema, table]);
    const cached = columnCache.get(key);
    if (cached && cached.until > Date.now()) return cached.names;
    // Inspect metadata outside the SQL session to preserve transactions and diagnostics.
    const names = conns.metadata(cfg).then(driver => table === undefined ? tableNames(driver, cfg.engine, schema)
      : columnNames(driver, cfg.engine, schema, table));
    if (columnCache.size >= 256) columnCache.delete(columnCache.keys().next().value!);
    const entry = { until: Date.now() + 60_000, names };
    columnCache.set(key, entry);
    void names.catch(() => { entry.until = Date.now() + 3_000; });
    return names;
  };
  const limit = (doc?: vscode.TextDocument) => {
    const preview = doc && queryScopes.get(doc)?.tablePreview;
    if (preview) return preview.rowLimit;
    const rows = vscode.workspace.getConfiguration('dbClient').get<number>('rowLimit', 1000);
    return Number.isSafeInteger(rows) && rows >= 0 ? rows : 1000;
  };
  let limitUpdate = Promise.resolve();
  const setLimit = async (rows: number, doc?: vscode.TextDocument) => {
    const preview = doc && queryScopes.get(doc)?.tablePreview;
    if (preview) {
      preview.rowLimit = rows;
      queryEditor.syncRowLimit(doc);
      return;
    }
    const update = limitUpdate.then(() => {
      const config = vscode.workspace.getConfiguration('dbClient');
      const target = config.inspect('rowLimit')?.workspaceValue === undefined
        ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;
      return config.update('rowLimit', rows, target);
    });
    limitUpdate = update.catch(() => {});
    return update;
  };
  const queryEditor = new QueryEditor(ctx.extensionUri, {
    run: runText,
    buildSelect: buildSelectText,
    columns: (doc, ref) => metadataNames(doc, ref.schema, ref.table),
    tables: (doc, schema) => metadataNames(doc, schema),
    stop,
    rowLimit: limit,
    setRowLimit: setLimit,
    completionTarget: doc => {
      const { cfg, schema } = queryTarget(doc);
      return { dialect: cfg?.engine ?? 'mysql', targetKey: JSON.stringify([cfg?.id, cfg?.targetRevision, schema, cfg && conns.epochs.get(cfg.id)]) };
    },
    beginSave: beginQuerySave,
    activeChanged: () => paint(),
    fail: error => fail(error),
  });

  const paint = () => {
    const doc = queryEditor.activeDocument ?? vscode.window.activeTextEditor?.document;
    const active = conns.active;
    // The Query Editor runs its document whatever language the file is associated with.
    const { bound, cfg, schema, scope } = doc && (doc.languageId === 'sql' || doc === queryEditor.activeDocument) ? queryTarget(doc) : {
      cfg: active, schema: active && conns.defaults.get(active.id), bound: false, scope: undefined,
    };
    status.backgroundColor = cfg?.production ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    const prod = cfg?.production ? 'Production · ' : '';
    if (bound) {
      const ready = cfg && (scope || schema);
      status.text = ready ? `$(database) ${prod}${displayLabel(cfg.name)} · ${schema === undefined ? '(no schema)' : displayLabel(schema)}` : '$(database) Choose Query Target';
      status.command = 'dbClient.chooseQueryTarget';
      status.tooltip = ready ? targetLabel(cfg, schema) : 'Choose a saved connection and schema for this query.';
      return;
    }
    status.text = `$(database) ${prod}${cfg ? displayLabel(cfg.name) + (schema ? ` · ${displayLabel(schema)}` : '') : 'No connection'}`;
    status.command = 'dbClient.switchConnection';
    status.tooltip = cfg ? targetLabel(cfg, schema) + '. Click to switch.' : 'Choose a database connection.';
  };
  const targetChanged = () => {
    columnCache.clear();
    queryEditor.syncCompletionTarget();
    paint();
    for (let index = 0; index < live.length; index++) {
      const set = live[index];
      const cfg = savedTarget(set.cfg);
      const lost = set.scope ? conns.hasLostSession(set.scope) : conns.hasLostSession(set.cfg.id);
      if (cfg && !lost) results.updateTarget(set.grid, resultLabel(cfg, set.resultSchema, set.source, set.database));
      else if (lost && set.target) finishGrid(index, set, 'The SQL session ended or its connection target changed. Run the query again before editing.', true);
      else if (set.target) finishGrid(index, set, 'The connection target changed or was deleted. Run the query again before editing.', true);
    }
  };
  conns.onChange(targetChanged);
  paint();
  status.show();

  const confirm = async (message: string, action: string, detail?: string) =>
    (await vscode.window.showWarningMessage(errText(message), { modal: true, detail: detail === undefined ? undefined : errText(detail) }, action)) === action;
  const fail = (e: unknown, prefix = '') => void vscode.window.showErrorMessage(errText(prefix) + errText(e));

  async function chooseConnection(list: ConnConfig[], placeHolder: string) {
    const pick = await vscode.window.showQuickPick(
      list.map(cfg => ({
        label: displayLabel(cfg.name),
        description: [cfg.production && 'Production', cfg.engine, `${displayLabel(cfg.user)}@${displayLabel(cfg.host)}:${cfg.port}`,
          cfg.database && displayLabel(cfg.database)].filter(Boolean).join(' · '),
        cfg,
      })),
      { placeHolder });
    return pick?.cfg;
  }

  async function pickConnection(): Promise<ConnConfig | undefined> {
    const list = conns.list();
    if (!list.length) {
      if (await vscode.window.showInformationMessage('No database connections yet.', 'Add Connection')) await addOrEdit();
      return conns.active;
    }
    const cfg = await chooseConnection(list, 'Connection to run SQL against');
    if (cfg) await conns.setActive(cfg);
    return cfg;
  }

  async function addOrEdit(old?: ConnConfig) {
    if (old) old = { ...conns.profileForEdit(old) };
    const r = await promptConnection(old);
    if (!r) return;
    let testedSavedPassword: string | null | undefined;
    let sessionWarning: string | undefined;
    while (true) {
      try {
        sessionWarning = undefined;
        testedSavedPassword = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Testing database connection…' },
          () => conns.test(r.cfg, r.password, old, detail => { sessionWarning = detail; }));
        break;
      } catch (e) {
        const action = await vscode.window.showErrorMessage('Connection test failed.', { modal: true, detail: errText(e) }, 'Edit Details');
        if (action !== 'Edit Details' || !(await reviseConnection(r, old))) return;
      }
    }
    if (sessionWarning !== undefined && !(await confirm(`${displayName(r.cfg.name)} cannot verify its SQL sessions. Save anyway?`, 'Save Anyway',
      `Production confirmations need the login to read its own sessions' dbclient_session attribute in performance_schema.session_account_connect_attrs. ` +
      'Until it can, every production statement that needs a confirmation is refused, including Select Rows, ' +
      'and Stop closes the connection instead of running KILL QUERY, so a running statement may still commit. ' +
      'Ask your DBA to enable Performance Schema and allow this login to read the PROCESSLIST_ID, ATTR_NAME and ATTR_VALUE ' +
      'columns of performance_schema.session_account_connect_attrs.\n\n' + sessionWarning))) return;
    const replacesSession = !!old && (!sameRetainedTarget(old, r.cfg) ||
      (r.password !== undefined && (!old.passwordKey || r.password !== testedSavedPassword)));
    const saved = await conns.save(r.cfg, r.password, old, testedSavedPassword, () =>
      confirm(`Save the new connection settings for ${displayName(old?.name ?? r.cfg.name)}?`, 'Close and Save',
        `This closes sessions using the old settings across VS Code windows and rolls back uncommitted work. Unapplied grid edits for this connection are discarded. Cancel to finish the transaction first.`));
    if (!saved) return;
    if (replacesSession) {
      for (let index = 0; index < live.length; index++) {
        const set = live[index];
        if (set.cfg.id === old!.id && (set.target || set.grid.frozen)) {
          finishGrid(index, set, 'The connection settings changed. Run the query again before editing.');
        }
      }
    }
    if (!conns.active) await conns.setActive(r.cfg);
    if (old && conns.list().length === 1) navView.refresh();
  }

  async function chooseSchema(cfg: ConnConfig, d: Driver, job?: Execution) {
    const current = conns.defaults.get(cfg.id);
    const names = job ? withRunningDriver(job, cfg, d, () => schemas(d), true) : schemas(d);
    const choices = names.then(names => names.map(name => ({ label: displayLabel(name), name, description: name === current ? 'Default' : undefined })));
    return (await vscode.window.showQuickPick(choices, {
      title: 'Query Target', placeHolder: `Choose a database or schema on ${displayName(cfg.name)}`,
    }))?.name;
  }

  async function chooseQueryTarget(job: Execution, doc: vscode.TextDocument, verifyVersion?: () => void) {
    const list = conns.list();
    if (!list.length) {
      void vscode.window.showInformationMessage('Add a saved database connection before choosing a query target.');
      return;
    }
    const chosen = await chooseConnection(list, 'Choose a saved connection for this query');
    if (!chosen || doc.isClosed || job.stopped) return;
    requireBoundPostgresSchema(conns.currentProfile(chosen));
    const schema = await chooseSchema(chosen, await conns.metadata(chosen, job.stop.signal), job);
    if (schema === undefined || doc.isClosed || job.stopped) return;
    if (!savedTarget(chosen)) throw new Error('The selected connection changed. Choose the query target again.');
    const target = queryTarget(doc);
    const previous = target.scope;
    if (previous && target.cfg?.id === chosen.id && sameRetainedTarget(previous.cfg, chosen) && previous.schema === schema) return previous;
    if (previous && !(await confirm('Change the target for this query tab?', 'Change Target',
      'This closes the tab’s SQL session and rolls back any uncommitted work.'))) return;
    if (doc.isClosed || job.stopped) return;
    verifyVersion?.();
    const token = randomUUID();
    const binding = queryBindings.get(doc.uri.toString());
    const chosenScan = markerScan(doc, chosen.engine, true);
    const previousDialect = previous?.cfg.engine ?? bindingProfile(binding)?.engine;
    const previousScan = (previous || binding) && previousDialect !== chosen.engine ? markerScan(doc, previousDialect, true) : chosenScan;
    if (chosenScan.ambiguous || previousScan.ambiguous || !sameQueryMarkers(chosenScan.markers, previousScan.markers)) {
      throw new Error('Could not safely mark this SQL document while a quote or comment is unfinished or dialect-ambiguous.');
    }
    const [first, ...rest] = chosenScan.markers;
    // A new token must not shed the report of a session that ended with the document, here or after another reload.
    const ended = chosenScan.markers.map(marker => marker.token).filter((id): id is string => !!id && endedSessions.has(id));
    if (ended.length) {
      const version = doc.version;
      await recordUsed(usedTokens, token, true);
      if (doc.isClosed || job.stopped) return;
      if (doc.version !== version) throw new Error('The SQL document changed. Choose the target again.');
    }
    const edit = new vscode.WorkspaceEdit();
    if (first) {
      const range = (m: QueryMarker) => new vscode.Range(doc.positionAt(m.start), doc.positionAt(m.end));
      edit.replace(doc.uri, range(first), queryMarker(token));
      for (const marker of rest) edit.delete(doc.uri, range(marker));
    } else {
      const insertion = markerInsertion(doc.getText().length, token, chosenScan.canAppend && previousScan.canAppend);
      edit.insert(doc.uri, doc.positionAt(insertion.offset), insertion.text);
    }
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error('Could not mark this SQL document as a bound query.');
    if (ended.length) {
      for (const id of ended) endedSessions.delete(id);
      endedSessions.add(token);
    }
    if (previous) await closeQueryDocument(previous);
    if (doc.isClosed) return;
    const cfg = savedTarget(chosen);
    if (!cfg) throw new Error('The selected connection changed. Choose the query target again.');
    const bindingUri = doc.uri.toString();
    const scope = { cfg, schema, document: doc, token, bindingUri };
    const sessionLost = queryBindings.get(bindingUri)?.sessionLost;
    closedQuerySessions.delete(bindingUri);
    queryScopes.set(doc, scope);
    await recordQueryBinding(scope);
    if (sessionLost) {
      queryBindings.set(bindingUri, { ...queryBindings.get(bindingUri)!, sessionLost });
      await persistQueryBindings();
    }
    targetChanged();
    return scope;
  }

  function beginQuerySave(doc: vscode.TextDocument) {
    if (pendingQuerySaves.has(doc)) throw new Error('This SQL document is already being saved.');
    const source = doc.uri.toString();
    const scope = queryScopes.get(doc);
    const suggested = querySaveTargets.get(doc);
    const binding = queryBindings.get(source);
    const dialect = scope?.cfg.engine ?? bindingProfile(binding)?.engine;
    const sourceMarkers = markerScan(doc, dialect, true);
    const markers = sourceMarkers.markers;
    const verified = !sourceMarkers.ambiguous && binding && (markers.length === 1 && binding.token === markers[0].token || !markers.length && binding.token === scope?.token);
    pendingQuerySaves.set(doc, verified ? binding.token : undefined);
    const finish = async (uri?: vscode.Uri) => {
      try {
        if (!binding || !verified || !uri || uri.toString() === source || !uri.path.toLowerCase().endsWith('.sql')) return;
        const target = await vscode.workspace.openTextDocument(uri);
        const saved = markerScan(target, dialect);
        if (saved.ambiguous || saved.markers.length !== 1 || saved.markers[0].token !== binding.token) return;
        const key = uri.toString();
        const savedBinding = queryBindings.get(source);
        const destinationBinding = queryBindings.get(key);
        const destinationScope = queryScopes.get(target);
        const replacing = doc.isClosed || key === suggested?.toString();
        const used = !!scope && conns.hasQuerySession(scope);
        const sameBinding = savedBinding?.token === binding.token && savedBinding.profileId === binding.profileId && savedBinding.target === binding.target;
        const lost = !!(binding.sessionLost || savedBinding?.sessionLost || destinationBinding?.sessionLost ||
          closedQuerySessions.get(source) === binding.token || closedQuerySessions.get(key) === binding.token ||
          (scope && conns.hasLostSession(scope)));
        const move = replacing && !lost && sameBinding && scope?.token === binding.token && queryScopes.get(doc) === scope &&
          !!savedTarget(scope.cfg) && !target.isClosed && !destinationScope;
        if (move) {
          queryScopes.delete(doc);
          scope.document = target;
          scope.bindingUri = key;
          queryScopes.set(target, scope);
        }
        if ((doc.isUntitled && doc.isClosed) || key === suggested?.toString()) queryBindings.delete(source);
        else if (move && used) queryBindings.set(source, { ...savedBinding, sessionLost: 'saveAs' });
        if (!destinationScope) {
          const next = sameBinding ? savedBinding : binding;
          queryBindings.set(key, lost || (used && !move) ? { ...next, sessionLost: 'saveAs' } : next);
        }
        await persistQueryBindings();
        targetChanged();
      } finally {
        pendingQuerySaves.delete(doc);
        if (doc.isClosed && scope && queryScopes.get(doc) === scope) await closeQueryDocument(scope);
      }
    };
    let expected;
    if (suggested && verified && binding) {
      let text = doc.getText().replace(/\r\n/g, '\n');
      if (!markers.length) {
        const insertion = markerInsertion(text.length, binding.token, sourceMarkers.canAppend);
        text = text.slice(0, insertion.offset) + insertion.text + text.slice(insertion.offset);
      }
      expected = { uri: suggested, text };
    }
    return { expected, finish };
  }

  async function openQuery(cfg: ConnConfig, schema: string, preview?: Omit<TablePreview, 'rowLimit'>) {
    requireBoundPostgresSchema(conns.currentProfile(cfg));
    const database = cfg.engine === 'postgres' ? cfg.database || cfg.user : schema;
    const target = cfg.engine === 'postgres' ? `${database} · ${schema}` : database;
    const name = `${cfg.name} · ${target}`.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_');
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(homedir());
    for (let i = 1; ; i++) {
      const file = vscode.Uri.joinPath(folder, `${name}${i === 1 ? '' : ` (${i})`}.sql`);
      const uri = file.with({ scheme: 'untitled' });
      const key = uri.toString();
      if (openingQueries.has(key) || vscode.workspace.textDocuments.some(doc => doc.uri.toString() === key)) continue;
      openingQueries.add(key);
      try {
        try {
          await vscode.workspace.fs.stat(file);
          continue;
        } catch (e) {
          if (!(e instanceof vscode.FileSystemError) || e.code !== 'FileNotFound') throw e;
        }
        let doc = await vscode.workspace.openTextDocument(uri);
        if (doc.getText()) continue; // A backup may hold an older query under this untitled name.
        if (doc.languageId !== 'sql') doc = await vscode.languages.setTextDocumentLanguage(doc, 'sql');
        const scope: EditorQueryScope = { cfg, schema, document: doc, token: randomUUID(), bindingUri: doc.uri.toString() };
        const edit = new vscode.WorkspaceEdit();
        edit.insert(doc.uri, new vscode.Position(0, 0), `${preview ? `${preview.statement};\n` : ''}\n${queryMarker(scope.token)}\n`);
        if (!(await vscode.workspace.applyEdit(edit))) throw new Error('Could not initialize the query editor.');
        if (preview) scope.tablePreview = { ...preview, statement: preview.statement.replace(/\r\n/g, '\n'), rowLimit: 1000 };
        queryScopes.set(doc, scope);
        querySaveTargets.set(doc, file);
        await recordQueryBinding(scope);
        await vscode.commands.executeCommand('vscode.openWith', doc.uri, queryEditorId, { preview: false });
        return doc;
      } finally {
        openingQueries.delete(key);
      }
    }
  }

  function sessionSchema(cfg: ConnConfig, scope?: QueryScope) {
    return scope ? (scope.sessionSchema ? scope.sessionSchema.name : scope.schema) : conns.defaults.get(cfg.id);
  }

  function rememberSchema(cfg: ConnConfig, scope: EditorQueryScope | undefined, schema: string | undefined, durable = true) {
    if (!scope) conns.recordSchema(cfg, schema);
    else if (!scope.document.isClosed && queryScopes.get(scope.document) === scope) {
      const previous = sessionSchema(cfg, scope);
      scope.sessionSchema = { name: schema };
      if (previous !== schema) targetChanged();
      if (durable && !postgresAffinityRequired(conns.currentProfile(cfg)) && scope.schema !== schema) {
        scope.schema = schema;
        return recordQueryBinding(scope);
      }
    }
  }

  async function effectiveSchema(job: Execution, cfg: ConnConfig, driver: Driver) {
    if (cfg.engine === 'postgres') return withRunningDriver(job, cfg, driver, () => driver.currentSchema());
    // A SELECT on the SQL session would overwrite the user's MySQL diagnostics and ROW_COUNT().
    if (!driver.schemaForConfirmation) throw new Error('The driver cannot verify the current database.');
    return withMetadata(job, cfg, metadata => driver.schemaForConfirmation!(metadata));
  }

  async function approveAfterRollback(driver: Driver) {
    const notice = transactionRollbackNotice(driver);
    if (!notice) return true;
    if (!(await confirm('Review the open transaction before proceeding.', 'Acknowledge Rollback', notice))) return false;
    acknowledgeRollback(driver);
    return true;
  }

  function readTransactionStatus(job: Execution, cfg: ConnConfig, d: Driver) {
    return withRunningDriver(job, cfg, d, () => d.transactionStatus());
  }

  function checkBoundAffinity(job: Execution, cfg: ConnConfig, d: Driver, scope?: EditorQueryScope, sql?: string) {
    if (!scope || !postgresAffinityRequired(cfg)) return;
    if (!sql || !endsPostgresTransaction(sql)) requireBoundPostgresSchema(cfg);
    return readTransactionStatus(job, cfg, d).then(status => { if (status === 'idle') requireBoundPostgresSchema(cfg); });
  }

  async function approveStatement(job: Execution, cfg: ConnConfig, d: Driver, scope: EditorQueryScope | undefined, sql: string, rerun = false): Promise<StatementApproval | undefined> {
    await conns.assertCurrentSession(cfg, d, scope);
    if (!/^show\s+(?:warnings|errors)$/i.test(sql) && !await approveAfterRollback(d)) return;
    await conns.assertCurrentSession(cfg, d, scope);
    const profile = conns.currentProfile(cfg);
    job.stop.signal.throwIfAborted();
    await checkBoundAffinity(job, profile, d, scope, sql);
    if (!(profile.production ? requiresProductionConfirmation(sql, cfg.engine) : rerun && !readsOnly(sql, cfg.engine))) return { profile };
    // A query before SET TRANSACTION can establish a snapshot. An aborted transaction only accepts recovery commands.
    const control = cfg.engine === 'postgres' ? isTransactionControl(sql, cfg.engine) : /^rollback(?:\s+work)?$/i.test(sql);
    const readTarget = async () => {
      const profile = conns.currentProfile(cfg);
      if (control) {
        const database = hasPostgresSessionAffinity(profile) ? postgresDatabases.get(d) : undefined;
        return { profile, database, label: targetLabel(profile, undefined, 'transaction', database) };
      }
      if (cfg.engine === 'postgres') {
        const status = await readTransactionStatus(job, cfg, d);
        if (status === 'failed') throw new Error('The PostgreSQL transaction has failed. Roll it back before running this statement.');
        if (postgresAffinityRequired(profile) && status !== 'active') throw new Error(postgresOpenTransactionRequired);
        // A session resetting its encoding cannot safely return text from the usual target probe.
        if (d.postgresNeedsUtf8 && postgresEncodingCommand(sql) === 'restore') {
          const database = hasPostgresSessionAffinity(profile) ? postgresDatabases.get(d) : undefined;
          return { profile, database, label: targetLabel(profile, undefined, 'session', database) };
        }
        // In repeatable read or serializable, a probe query would fix the snapshot before the user's LOCK or SET LOCAL; SHOW does not.
        if (status === 'active' && !await withRunningDriver(job, cfg, d, () => currentCatalogSnapshot(d))) {
          const current = conns.currentProfile(cfg);
          const database = hasPostgresSessionAffinity(current) ? postgresDatabases.get(d) : undefined;
          return { profile: current, database, label: targetLabel(current, undefined, 'transaction', database) };
        }
        const target = await withRunningDriver(job, cfg, d, () => observePostgresTarget(d));
        const affine = hasPostgresSessionAffinity(profile);
        const pinned = affine || status === 'active';
        if (affine) postgresDatabases.set(d, target.database);
        await rememberSchema(cfg, scope, target.schema, false);
        const lookupOrder = target.lookupOrder.map(name => displayName(d.quoteId(name))).join(', ');
        const current = conns.currentProfile(cfg);
        if (postgresAffinityRequired(current) && !pinned) throw new Error(postgresOpenTransactionRequired);
        const database = pinned ? target.database : undefined;
        return { profile: current, database, identity: JSON.stringify({ ...target, backend: pinned ? target.backend : undefined }),
          label: targetLabel(current, target.schema, 'statement', database) + '\nSearch path · ' + lookupOrder };
      }
      const schema = await effectiveSchema(job, cfg, d);
      await rememberSchema(cfg, scope, schema);
      const current = conns.currentProfile(cfg);
      return { profile: current, identity: schema, label: targetLabel(current, schema, 'statement') };
    };
    const { label, database, identity, profile: approved } = await readTarget();
    const question = approved.production ? 'Run this statement on production?' : 'Rerun this statement? It can change data.';
    if (!(await confirm(question + '\n' + label, rerun ? 'Rerun' : 'Run', displaySql(sql)))) return;
    await conns.assertCurrentSession(cfg, d, scope);
    return { profile: approved, database, verify: async () => {
      const rechecked = await readTarget();
      if (label !== rechecked.label || identity !== rechecked.identity) throw new Error('The database target changed during confirmation. Review the statement and run it again.');
    } };
  }

  async function toLive(job: Execution, cfg: ConnConfig, driver: Driver, sql: string, r: Result, title: string,
    scope: EditorQueryScope | undefined, tablePreview?: TablePreview, database?: string): Promise<Live> {
    const relation = tablePreview?.relation ?? editableRelation(sql, cfg.engine);
    const owned = ownsResultSession(cfg, driver, scope);
    const affinityRequired = postgresAffinityRequired(savedProfile(cfg));
    const pooledIdle = owned && affinityRequired && await readTransactionStatus(job, cfg, driver).catch(() => undefined) !== 'active';
    let t = !owned ? resultSessionEnded
      : !relation || tablePreview?.view ? 'Read only: grid edits require a simple SELECT from one table.'
      : pooledIdle ? `Read only: ${postgresOpenTransactionRequired}`
      : cfg.engine === 'postgres' && !r.postgresTable ? 'Read only: could not verify an ordinary PostgreSQL table on the original session.'
      : await withMetadata(job, cfg, m => editTarget(m, r.raw, mysqlGridProofRequired(conns.currentProfile(cfg)), r.mysqlTable, r.postgresTable)).catch(errText);
    const binary = binaryColumns(cfg.engine, r.raw);
    let observedSchema = pooledIdle ? undefined : sessionSchema(cfg, scope);
    let source: ResultSource | undefined = tablePreview?.view ? { ...tablePreview.relation, view: true } : undefined;
    if (cfg.engine === 'postgres' && !source) {
      const oids = new Set(r.raw.map(field => (field as { tableID?: number }).tableID).filter(Boolean));
      const resolved = typeof t !== 'string' ? t : owned && oids.size === 1 && !pooledIdle
        ? await withMetadata(job, cfg, m => m.source(r.raw)).catch(() => undefined) : undefined;
      source = resolved ?? (oids.size > 1 ? 'multiple' : 'unknown');
    }
    if (owned && cfg.engine === 'postgres' && relation && !relation.schema && !pooledIdle && (!observedSchema || affinityRequired)) {
      observedSchema = await withRunningDriver(job, cfg, driver, () => driver.currentSchema()).catch(() => undefined);
    }
    if (typeof t !== 'string' && relation &&
      (relation.table !== t.table || (relation.schema ?? observedSchema) !== t.schema)) {
      t = 'Read only: the selected relation does not match the underlying table. Select the table by its qualified name to edit it.';
    }
    const resultSchema = typeof t === 'string' ? relation?.schema ?? observedSchema : t.schema;
    return {
      cfg, driver, sql, scope, sessionSchema: observedSchema, resultSchema, tablePreview, source, database, rows: r.rows,
      retainedBytes: r.retainedBytes ?? 0, target: typeof t === 'string' ? undefined : t,
      grid: {
        id: ++gridIds, title, targetLabel: resultLabel(savedProfile(cfg), resultSchema, source, database), fields: r.fields, rows: r.rows.map(row => row.map(show)),
        readOnly: typeof t === 'string' ? t : undefined,
        deleteDisabled: typeof t !== 'string' && !t.canDelete ? incompleteDeleteProjection : undefined,
        truncation: r.byteLimitReached ? 'Batch data limit reached' : r.truncated ? 'Row limit reached' : undefined,
        roCols: r.fields.map((_, c) => binary[c] || r.rows.some(row => Buffer.isBuffer(row[c]))),
      },
    };
  }

  async function run(currentOnly: boolean, ed: vscode.TextEditor) {
    const { document, selection } = ed;
    await runText(currentOnly, document, {
      text: document.getText(), version: document.version, start: document.offsetAt(selection.start),
      end: document.offsetAt(selection.end), cursor: document.offsetAt(selection.active),
    });
  }

  function stop() {
    const job = execution;
    if (!job) return;
    job.stop.abort(new Error('Stopped.'));
    const operation = job.operation;
    if (!operation) return;
    const { driver, cfg, auxiliary } = operation;
    if (auxiliary) {
      driver.abort();
      return;
    }
    if (!operation.cancel) {
      operation.cancel = driver.cancel(() => conns.fresh(cfg)).then(outcome => {
        if (outcome === 'disconnected') void vscode.window.showWarningMessage(
          'Closed the query’s SQL session. The server may still finish the statement. Check what committed before running it again.');
      });
      return operation.cancel;
    }
    // A second Stop closes the connection: a cancel request cannot reach a query whose connection died silently.
    if (driver.busy !== false) {
      driver.abort();
      void vscode.window.showWarningMessage('Closed the connection because the query did not stop. The server may still finish the statement. Check before running it again.');
    }
    return operation.cancel;
  }

  async function withExecution(action: (job: Execution) => Promise<void>) {
    if (execution) return void vscode.window.showWarningMessage('A query is already in progress.');
    const job: Execution = { stop: new AbortController(), get stopped() { return this.stop.signal.aborted; } };
    execution = job;
    queryEditor.setRunning(true);
    void vscode.commands.executeCommand('setContext', 'dbClient.executing', true);
    try {
      const busyDirty = await results.setBusy(true);
      if (busyDirty !== undefined) dirty = busyDirty;
      if (!job.stopped) await action(job);
    } catch (error) {
      if (error !== job.stop.signal.reason) throw error;
    } finally {
      results.setBusy(false);
      execution = undefined;
      queryEditor.setRunning(false);
      void vscode.commands.executeCommand('setContext', 'dbClient.executing', false);
    }
  }

  async function withRunningDriver<T>(job: Execution, cfg: ConnConfig, driver: Driver, action: () => Promise<T>, auxiliary = false): Promise<T> {
    job.stop.signal.throwIfAborted();
    const previous = job.operation;
    const operation: RunningOperation = { driver, cfg, auxiliary };
    job.operation = operation;
    try {
      return await action();
    } finally {
      job.operation = previous;
      await operation.cancel?.catch(() => {});
    }
  }

  async function withMetadata<T>(job: Execution, cfg: ConnConfig, action: (driver: Driver) => Promise<T>): Promise<T> {
    const driver = await conns.metadata(cfg, job.stop.signal);
    return withRunningDriver(job, cfg, driver, () => action(driver), true);
  }

  async function queryRows(job: Execution, approval: StatementApproval, d: Driver, sql: string, maxRows: number, maxBytes: number,
    scope: EditorQueryScope | undefined, tablePreview?: TablePreview, onFetch?: () => void, verifyDocument?: () => void): Promise<Result> {
    const { profile: cfg, database } = approval;
    const verifyInputs = () => {
      verifyDocument?.();
      if (tablePreview && tablePreview.rowLimit !== maxRows) throw new Error('The result limit changed. Run the query again to use the new limit.');
    };
    verifyInputs();
    const relation = !tablePreview?.view && (tablePreview?.relation ?? editableRelation(sql, cfg.engine));
    const mysqlRelation = d.pinResultTable && readsOnly(sql, cfg.engine) && relation;
    const schema = mysqlRelation && (mysqlRelation.schema ?? (scope ? sessionSchema(cfg, scope) : conns.defaults.get(cfg.id) ?? cfg.database));
    const table = mysqlRelation && schema ? { schema, table: mysqlRelation.table } : undefined;
    const capturePostgres = d.postgresTableSnapshot && relation
      ? () => withRunningDriver(job, cfg, d, () => d.postgresTableSnapshot!(relation, hasPostgresSessionAffinity(conns.currentProfile(cfg)))) : undefined;
    let guard: Driver | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let guardAlive = true;
    let physical: Awaited<ReturnType<NonNullable<Driver['pinResultTable']>>>;
    let pinned: Promise<boolean> | undefined;
    try {
      if (table && d.pinResultTable && canIdentifyMySqlTable(table)) {
        try {
          guard = await conns.fresh(cfg, () => { guardAlive = false; }, job.stop.signal);
          // A queued DDL can block the SELECT behind this lock. Release the pin promptly and keep the result read-only.
          timer = setTimeout(() => {
            guardAlive = false;
            guard?.abort();
          }, 2_000);
          physical = await withRunningDriver(job, cfg, guard, () => d.pinResultTable!(guard!, table, prepare => conns.runInSession(cfg, d, scope, async () => {
            if (!guardAlive || job.stopped) throw new Error('Stopped before verifying table metadata.');
            verifyInputs();
            try { await withRunningDriver(job, cfg, d, prepare); }
            catch (error) {
              const notice = recordStatementRollback(d, error);
              if (notice) {
                const timeout = error as { code?: string; errno?: number };
                throw new UserTransactionRolledBackError(error, timeout.code === 'ER_LOCK_WAIT_TIMEOUT' || timeout.errno === 1205);
              }
              throw error;
            }
          })), true);
        } catch (error) {
          if (error instanceof UserTransactionRolledBackError) throw error;
          physical = undefined;
        }
        if (!physical) {
          clearTimeout(timer);
          await guard?.close().catch(() => {});
          guard = undefined;
        }
        await conns.assertCurrentSession(cfg, d, scope);
      }
      const pin = physical && guard;
      // The SELECT holds its own metadata lock from opening the table until it ends, so the guard need only reach that point.
      const releaseGuard = pin ? () => {
        // The guard might have lost its server transaction before the driver receives an error.
        pinned ??= pin.query('DO 0').then(r => guardAlive && r.serverStatus !== undefined && !!(r.serverStatus & 1), () => false)
          .finally(() => { clearTimeout(timer); return pin.close().catch(() => {}); });
      } : undefined;
      const result = await conns.runInSession(cfg, d, scope, async () => {
        job.stop.signal.throwIfAborted();
        const current = conns.currentProfile(cfg);
        const affinity = checkBoundAffinity(job, current, d, scope, sql);
        if (affinity) await affinity;
        const before = await capturePostgres?.().catch(() => undefined);
        if (d.verifySessionCharset && /[^\x00-\x7f]/.test(sql)) {
          await withMetadata(job, cfg, metadata => d.verifySessionCharset!(metadata));
          await conns.assertCurrentSession(cfg, d, scope);
        }
        if (approval.verify) await approval.verify();
        if (affinity || approval.verify || capturePostgres) await conns.assertCurrentSession(cfg, d, scope);
        if (job.stopped || scope?.document.isClosed) throw new Error('Stopped before running the statement.');
        verifyInputs();
        const latest = conns.currentProfile(cfg);
        if (latest.production && !cfg.production && requiresProductionConfirmation(sql, cfg.engine)) {
          throw new Error('This connection was marked Production during execution. Run again to review the target.');
        }
        const result = await withRunningDriver(job, cfg, d, () =>
          d.query(sql, undefined, onFetch, maxRows || undefined, true, maxBytes, releaseGuard, () => conns.fresh(cfg, undefined, job.stop.signal))
            .finally(() => columnCache.clear()))
          .catch(error => {
            if (error instanceof PostgresEncodingError) throw error;
            const notice = recordStatementRollback(d, error);
            if (notice) throw new Error(`${errText(error)} · ${notice}`, { cause: error });
            if (!serverError(error)) {
              const message = `The SQL statement outcome is unknown on ${targetLabel(cfg, undefined, 'database', database)}. Check what committed before running it again.`;
              conns.recordUnknownOutcome(cfg, message);
              throw new Error(`${errText(error)} · ${message}`, { cause: error });
            }
            // A procedure or block runs statement by statement: an error or Stop part-way keeps what ran before it.
            if (/^\s*(call|do|begin|if|case|loop|while|repeat|for|declare)\b/i.test(sql.replace(/^(\s|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)*/, ''))) {
              throw new Error(`${errText(error)} · Statements it already ran keep their effect. Check what changed before running it again.`, { cause: error });
            }
            throw error;
          });
        if (before && (!database || database === before.database) && !job.stopped && !scope?.document.isClosed && result.raw.length &&
          result.raw.every(field => (field as { tableID?: number }).tableID === before.oid)) {
          const after = await capturePostgres?.().catch(() => undefined);
          if (after && before.oid === after.oid && before.version === after.version && before.database === after.database && before.backend === after.backend) {
            result.postgresTable = before;
          }
        }
        return result;
      });
      if (table && physical && await pinned && !job.stopped) result.mysqlTable = { ...table, ...physical };
      return result;
    } finally {
      clearTimeout(timer);
      await guard?.close().catch(() => {});
    }
  }

  async function runStatement(job: Execution, approval: StatementApproval, d: Driver, sql: string, title: string, scope: EditorQueryScope | undefined,
    rowLimit: number, maxBytes: number, tablePreview?: TablePreview, verifyDocument?: () => void, historySensitive?: boolean) {
    const t0 = performance.now();
    let firstRowAt: number | undefined;
    let finishedAt: number | undefined;
    let set: Live | undefined;
    let message: string;
    let ok = true;
    let rolledBackAtCommit = false;
    const { profile: cfg, database } = approval;
    try {
      const r = await queryRows(job, approval, d, sql, rowLimit, maxBytes, scope, tablePreview, () => { firstRowAt = performance.now(); }, verifyDocument);
      finishedAt = performance.now();
      if (r.fields.length) {
        const reason = r.byteLimitReached ? `batch data limit ${resultBudgetLabel}` : `row limit ${rowLimit}`;
        message = `${r.rows.length} row(s) returned${r.truncated ? `; later rows were discarded (${reason})` : ''}`;
        if (r.command && r.command !== 'SELECT') message = `${r.command} · ${message}`;
        try { set = await toLive(job, cfg, d, sql, r, title, scope, tablePreview, database ?? r.postgresTable?.database); }
        catch (e) { message += ` · Could not display the result grid: ${errText(e)}`; }
      } else if (r.byteLimitReached) {
        message = `Result discarded (batch data limit ${resultBudgetLabel})`;
      } else {
        message = commandMessage(r);
        // With CLIENT_FOUND_ROWS an unchanged duplicate counts 1, the same as an inserted row.
        if (cfg.engine !== 'postgres' && /\bon\s+duplicate\s+key\s+update\b/i.test(sql)) message += ' (1 per inserted or unchanged row, 2 per updated row)';
        rolledBackAtCommit = r.command === 'ROLLBACK' && commitsTransaction(sql, cfg.engine);
      }
      if (r.warnings) {
        message += r.warning ? ` · Warning: ${r.warning}${r.warnings > 1 ? ` (and ${r.warnings - 1} more)` : ''}`
          : ` · ${r.warnings} ${r.warnings === 1 ? 'warning' : 'warnings'} · Run SHOW WARNINGS in the same SQL session for details.`;
      }
    } catch (e) {
      ok = false;
      message = `Error: ${errText(e)}`;
    }
    finishedAt ??= performance.now();
    const sets = ok && setsSession(sql, cfg.engine);
    if (!job.stopped && ok && cfg.engine === 'postgres' && !d.postgresNeedsUtf8 && (sets || !readsOnly(sql, cfg.engine)) &&
        await withRunningDriver(job, cfg, d, () => searchPathChanged(d)) && !sets) {
      try { await rememberSchema(cfg, scope, (await readTransactionStatus(job, cfg, d)) === 'idle' ? await effectiveSchema(job, cfg, d) : undefined, false); }
      catch { /* The retained profile may have been replaced. */ }
    }
    if (sets && !job.stopped && !d.postgresNeedsUtf8) {
      let durable = cfg.engine !== 'postgres';
      try {
        await conns.assertCurrentSession(cfg, d, scope);
        // Do not establish a snapshot immediately after SET in an open PostgreSQL transaction.
        durable ||= (await readTransactionStatus(job, cfg, d)) === 'idle';
        await rememberSchema(cfg, scope, durable && !postgresAffinityRequired(conns.currentProfile(cfg)) ? await effectiveSchema(job, cfg, d) : undefined, durable);
      } catch {
        try { await rememberSchema(cfg, scope, undefined, durable); } catch { /* The retained profile may have been replaced. */ }
      }
    }
    const durationMs = (firstRowAt ?? finishedAt) - t0;
    const fetchMs = firstRowAt === undefined ? undefined : finishedAt - firstRowAt;
    if (set) set.historySensitive = historySensitive;
    results.addOutput(sql, message, durationMs, ok && !rolledBackAtCommit, fetchMs, historySensitive);
    return { ok: ok && !rolledBackAtCommit, set };
  }

  async function runText(currentOnly: boolean, doc: vscode.TextDocument, selection: QueryText) {
    const verifyVersion = () => {
      if (doc.isClosed || doc.version !== selection.version) throw new Error('The SQL document changed. Run the statement again from the current editor.');
    };
    const selected = !currentOnly && selection.start !== selection.end;
    const text = selected ? selection.text.slice(selection.start, selection.end) : selection.text;
    if (!text.trim()) return void vscode.window.showInformationMessage('Enter SQL to run a query.');

    await withExecution(async job => {
      verifyVersion();
      const key = doc.uri.toString();
      const savedBinding = queryBindings.get(key);
      const { markers } = markerScan(doc, queryScopes.get(doc)?.cfg.engine ?? bindingProfile(savedBinding)?.engine);
      const markerToken = markers.length === 1 ? markers[0].token : undefined;
      if (pendingQuerySaves.has(doc) || (markerToken && [...pendingQuerySaves.values()].includes(markerToken))) {
        throw new Error('Wait for Save Query As to finish before running this query.');
      }
      const closedToken = closedQuerySessions.get(key);
      const closed = !!closedToken && (markerToken === undefined || closedToken === markerToken) &&
        (savedBinding === undefined || closedToken === savedBinding.token);
      if (closed) closedQuerySessions.delete(key);
      // A binding identifies one file's session. Token-level loss remains for marker-only copies,
      // which have no persisted binding to carry the warning across a rename or reload.
      const ended = closed || (!savedBinding && !!markerToken && endedSessions.delete(markerToken));
      if (ended) await forgetUsedToken(markerToken ?? closedToken!).catch(() => {});
      if (savedBinding?.sessionLost) {
        const { sessionLost, ...acknowledged } = savedBinding;
        await forgetUsedToken(savedBinding.token).catch(() => {});
        try {
          await persistQueryBindings(new Map(queryBindings).set(key, acknowledged));
          if (queryBindings.get(key) === savedBinding) queryBindings.set(key, acknowledged);
        } catch { /* Keep requiring acknowledgement until the saved gate can be cleared. */ }
        throw new Error(sessionLost === 'saveAs'
          ? 'The previous SQL session did not carry over to this tab after Save Query As. Check the original session and what was committed before running again.'
          : 'The SQL session for this query ended when it was renamed or closed, or VS Code reloaded. Its transaction and session settings were lost. Check what was committed before running again.');
      }
      if (ended) throw new Error('The SQL session for this query ended when its tab closed, it was saved under a new name, or VS Code reloaded. Its transaction and session settings were lost. Check what was committed before running again.');
      const target = queryTarget(doc);
      const { bound, schema, token } = target;
      let { cfg, scope } = target;
      if (bound && (!cfg || (!scope && !schema))) {
        if (await chooseQueryTarget(job, doc, verifyVersion)) {
          void vscode.window.showInformationMessage(sqlStorage ? 'Query target saved. Run the statement again in the updated document.' :
            browserTargetNotice);
        }
        return;
      } else if (bound && cfg && token && !scope) {
        scope = { cfg, schema, document: doc, token, bindingUri: doc.uri.toString() };
        queryScopes.set(doc, scope);
        // A restored generated query saves to its own path, which openQuery recorded before the reload.
        if (doc.isUntitled && doc.uri.path.toLowerCase().endsWith('.sql') && !querySaveTargets.has(doc)) {
          querySaveTargets.set(doc, doc.uri.with({ scheme: vscode.workspace.workspaceFolders?.[0]?.uri.scheme ?? 'file' }));
        }
      } else if (!bound && !sqlStorage) {
        const reviewed = browserTargets.get(doc);
        if (!reviewed || !cfg || reviewed.id !== cfg.id || !sameRetainedTarget(reviewed, cfg)) {
          const chosen = await pickConnection();
          if (chosen) {
            verifyVersion();
            browserTargets.set(doc, chosen);
            void vscode.window.showInformationMessage(browserTargetNotice);
          }
          return;
        }
      } else if (!bound && !cfg) {
        cfg = await pickConnection();
      }
      if (!cfg) return;
      const origin = cfg;
      const { statements: all, ambiguousAt } = splitForExecution(text, cfg.engine);
      // A whole-line selection ends at the start of the next line, so a selection is read from its first character, and
      // one that reaches into a second statement is refused.
      const ranged = selection.start < selection.end;
      const from = selection.start + /^\s*/.exec(text.slice(selection.start, selection.end))![0].length;
      const at = currentOnly ? statementAt(all, ranged ? from : selection.cursor, text, cfg.engine) : undefined;
      if (ambiguousAt !== undefined) {
        const boundary = all[ambiguousAt]?.codeStart ?? all[ambiguousAt - 1]?.next ?? 0;
        const uncertain = currentOnly ? (at ? all.indexOf(at) >= ambiguousAt : selection.cursor >= boundary) ||
          (ranged && selection.end > boundary) : !selected;
        if (uncertain) throw new Error('SQL string-escape settings can change where this statement ends. Select one complete statement and run the selection.');
      }
      if (at && ranged && all.some(s => s !== at && s.codeStart < selection.end && selection.start < s.end)) {
        throw new Error('The selection covers more than one statement. Use Run Selection, or put the cursor in one statement.');
      }
      // Block keywords are counted, not parsed: a misjudged body could hand Run Statement a statement from inside it.
      if (at && uncertainSplit(all, all.indexOf(at), cfg.engine)) {
        throw new Error(`Run Statement cannot tell where this statement ends after a stored program or block earlier in the file. Select the statement and run the selection${cfg.engine === 'postgres' ? '' : ', or wrap the program in DELIMITER'}.`);
      }
      const stmts = currentOnly ? (at ? [at] : []) : ambiguousAt !== undefined ? [{ text }] : all;
      if (!stmts.length) return void vscode.window.showInformationMessage(currentOnly && all.length
        ? 'Put the cursor in a statement to run it, or select the SQL and use Run Selection or All.' : 'Enter SQL to run a query.');
      const historySensitive = containsCredentialSql(currentOnly ? stmts[0].text : text);
      if (dirty && !(await confirm('Discard the edits in the result grid that were not applied?', 'Discard'))) return;
      const verifyDocument = () => {
        verifyVersion();
        const current = queryTarget(doc);
        if (bound !== current.bound || scope !== current.scope || current.cfg?.id !== origin.id || !sameRetainedTarget(current.cfg, origin)) {
          throw new Error('The query target changed. Run the statement again from the current editor.');
        }
      };
      verifyDocument();

      let d: Driver;
      try {
        try { conns.checkLost(scope ?? cfg.id); }
        catch (error) {
          if (scope) await forgetUsedToken(scope.token, scope).catch(() => {});
          else await recordUsed(usedProfiles, cfg.id, false).catch(() => {});
          throw error;
        }
        closedQuerySessions.delete(key);
        if (conns.reconnect(cfg.id)) navView.refresh();
        d = scope ? await conns.queryDriver(scope, cfg.engine === 'postgres' && endsPostgresTransaction(stmts[0].text), job.stop.signal,
          driver => readTransactionStatus(job, origin, driver))
          : await conns.driver(cfg, job.stop.signal);
        if (cfg.engine === 'postgres' && !searchPaths.has(d)) await withRunningDriver(job, cfg, d, () => searchPathChanged(d));
        if (job.stopped) return;
        if (scope) await recordUsed(usedTokens, scope.token, true);
        else await recordUsed(usedProfiles, cfg.id, true);
      } catch (e) { if (e !== job.stop.signal.reason) fail(e, `${cfg.name}: `); return; }
      await limitUpdate;
      if (doc.isClosed) return;
      const sets: Live[] = [];
      let remaining = resultBudgetBytes;
      let ran = false;
      for (const s of stmts) {
        const preview = scope?.tablePreview?.statement === s.text.replace(/\r\n/g, '\n') ? scope.tablePreview : undefined;
        const rowLimit = limit(doc);
        const sql = preview ? previewSql(preview, rowLimit) : s.text;
        if (job.stopped || doc.isClosed) break;
        let approved: StatementApproval | undefined;
        try {
          verifyDocument();
          approved = await approveStatement(job, cfg, d, scope, sql);
        } catch (e) {
          // Earlier statements already ran: show their results, and record why this one did not.
          if (!ran) throw e;
          results.addOutput(sql, `Not run: ${errText(e)}`, 0, false, undefined, historySensitive);
          break;
        }
        if (!approved || job.stopped || doc.isClosed) break;
        const { ok, set } = await runStatement(job, approved, d, sql, `Result ${sets.length + 1}`, scope, rowLimit, remaining, preview, verifyDocument, historySensitive);
        ran = true;
        if (sets.length && (setsSession(sql, cfg.engine) || !readsOnly(sql, cfg.engine))) {
          for (const previous of sets) {
            if (!previous.target) continue;
            previous.target = undefined;
            previous.grid.readOnly = 'The session changed after this result. Run its SELECT again before editing.';
          }
        }
        if (set) {
          sets.push(set);
          remaining -= set.retainedBytes;
        }
        if (!ok) break;
      }
      if (!ran) return;
      for (const set of sets) ensureOwnedResult(set);
      live = sets;
      dirty = false;
      await results.show(sets.map(s => s.grid));
    });
  }

  function availableResultBytes(index: number) {
    return resultBudgetBytes - live.reduce((bytes, set, i) => bytes + (i === index ? 0 : set.retainedBytes), 0);
  }

  async function refreshResult(index: number, hasEdits: boolean) {
    try {
      await withExecution(async job => {
        const original = live[index];
        if (!original) return;
        const { cfg, driver, scope, tablePreview, grid } = original;
        if (hasEdits && !(await confirm('Discard the unapplied edits in this result?', 'Discard'))) return;
        conns.checkLost(scope ?? cfg.id);
        await conns.assertCurrentSession(cfg, driver, scope);
        await checkBoundAffinity(job, conns.currentProfile(cfg), driver, scope);
        if (postgresAffinityRequired(conns.currentProfile(cfg)) && await readTransactionStatus(job, cfg, driver) !== 'active') {
          throw new Error(postgresOpenTransactionRequired);
        }
        // A schema probe would fix a repeatable-read snapshot before the confirmation, which shows the transaction instead.
        const probe = cfg.engine !== 'postgres' || await readTransactionStatus(job, cfg, driver) !== 'active' ||
          await withRunningDriver(job, cfg, driver, () => currentCatalogSnapshot(driver));
        if (!tablePreview && probe && original.sessionSchema !== await effectiveSchema(job, cfg, driver)) {
          throw new Error('The query session changed schemas. Run the query from its editor to choose the target again.');
        }
        await limitUpdate;
        const rowLimit = limit(scope?.document);
        const sql = tablePreview ? previewSql(tablePreview, rowLimit) : original.sql;
        const approved = await approveStatement(job, cfg, driver, scope, sql, true);
        if (!approved || job.stopped) return;
        if (setsSession(sql, cfg.engine) || !readsOnly(sql, cfg.engine)) {
          for (let i = 0; i < live.length; i++) {
            if (i !== index && live[i].driver === driver && live[i].target) {
              finishGrid(i, live[i], 'The session may have changed. Run this query again before editing.');
            }
          }
        }
        const { set } = await runStatement(job, approved, driver, sql, grid.title, scope, rowLimit, availableResultBytes(index), tablePreview,
          undefined, original.historySensitive);
        if (set) {
          ensureOwnedResult(set);
          live[index] = set;
          results.replace(index, set.grid);
        }
      });
    } finally {
      results.refreshDone();
    }
  }

  async function nativeQueryEditor(source?: QueryCommandSource) {
    const active = vscode.window.activeTextEditor;
    const fromTitle = source instanceof vscode.Uri;
    const uri = fromTitle ? source : source?.queryDocument?.uri;
    if (!uri) return active?.document.languageId === 'sql' ? active : undefined;
    const editors = vscode.window.visibleTextEditors.filter(editor =>
      editor.document.languageId === 'sql' && editor.document.uri.toString() === uri.toString());
    if (editors.length === 1) return editors[0];
    if (editors.length > 1) {
      if (fromTitle && active && editors.includes(active)) return active;
      // CodeLens is shared across splits of the same document, which can have different selections.
      return (await vscode.window.showQuickPick(editors.map(editor => ({
        label: `Editor group ${editor.viewColumn}`,
        description: `Cursor at line ${editor.selection.active.line + 1}`,
        editor,
      })), { placeHolder: 'Choose the SQL editor whose selection or cursor to use' }))?.editor;
    }
  }

  function targetsCustomEditor(source?: QueryCommandSource) {
    const custom = queryEditor.activeDocument;
    return custom && (!source || (source instanceof vscode.Uri && source.toString() === custom.uri.toString()));
  }

  async function runFromCommand(currentOnly: boolean, source?: QueryCommandSource) {
    if (targetsCustomEditor(source)) return queryEditor.runActive(currentOnly);
    // Keep the execution/busy state synchronous for the usual active SQL editor. Awaiting
    // nativeQueryEditor here leaves the results view unlocked for one microtask.
    if (!source) {
      const active = vscode.window.activeTextEditor;
      if (active?.document.languageId === 'sql') return run(currentOnly, active);
    }
    const editor = await nativeQueryEditor(source);
    if (editor) await run(currentOnly, editor);
  }

  async function buildSelectText(doc: vscode.TextDocument) {
    const target = queryTarget(doc);
    if (target.bound && (!target.cfg || !target.schema)) throw new Error('Choose the target for this query before using Build SELECT.');
    const cfg = target.cfg ?? await pickConnection();
    if (!cfg) return;
    const d = await conns.metadata(cfg);
    const schema = target.bound ? target.schema : await chooseSchema(cfg, d);
    if (schema === undefined) return;

    const title = 'Build SELECT';
    const tableItems = tables(d, schema).then(items => items.map(item => ({
      label: displayLabel(item.name), name: item.name, description: item.view ? 'View' : 'Table',
    })));
    const table = await vscode.window.showQuickPick(tableItems, { title, placeHolder: `Choose a table or view in ${schema}` });
    if (!table) return;
    const columnItems = columns(d, schema, table.name).then(items => items.map(column => ({
      label: displayLabel(column.name), name: column.name, description: displayLabel(column.type),
    })));
    const picked = await vscode.window.showQuickPick(columnItems, {
      title, canPickMany: true, placeHolder: 'Choose columns, or press Enter for all columns',
    });
    if (picked) return selectFrom(schema, table.name, picked.map(column => column.name), d.quoteId.bind(d));
  }

  async function buildSelect(source?: QueryCommandSource) {
    if (targetsCustomEditor(source)) return queryEditor.buildActive();
    const editor = await nativeQueryEditor(source);
    if (!editor) return;
    const sql = await buildSelectText(editor.document);
    if (!sql || editor.document.isClosed) return;
    const active = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preview: false });
    const snippet = new vscode.SnippetString().appendText(sql).appendTabstop(0).appendText(';');
    if (!await active.insertSnippet(snippet, active.selection)) throw new Error('Could not insert the SELECT statement.');
  }

  function finishGrid(index: number, s: Live, reason: string, preserveDrafts = false) {
    const grid = { ...s.grid, id: ++gridIds, readOnly: reason, frozen: preserveDrafts };
    live[index] = { ...s, target: undefined, grid };
    if (preserveDrafts) results.freeze(index, grid);
    else results.replace(index, grid);
  }

  function ensureOwnedResult(set: Live) {
    const { cfg, driver, scope } = set;
    if (set.target && !ownsResultSession(cfg, driver, scope)) {
      set.target = undefined;
      set.grid.readOnly = resultSessionEnded;
    }
  }

  function ownsResultSession(cfg: ConnConfig, driver: Driver, scope?: EditorQueryScope) {
    return (!scope || queryScopes.get(scope.document) === scope) && conns.isCurrentSession(cfg, driver, scope);
  }

  async function apply(job: Execution, index: number, changes: Parameters<typeof buildEdits>[2]) {
    const s = live[index];
    if (!s?.target) return;
    const { driver, cfg, scope, target } = s;
    try {
      conns.checkLost(scope ?? cfg.id);
      await conns.assertCurrentSession(cfg, driver, scope);
      const edits = buildEdits(target, s.rows, changes, driver.quoteId.bind(driver), driver.ph.bind(driver));
      if (!edits.length) return;
      const historySensitive = s.historySensitive || target.columns.some(containsCredentialSql) || edits.some(edit =>
        containsCredentialSql(edit.sql) || edit.params.some(value => typeof value === 'string' && containsCredentialSql(value)));
      if (!await approveAfterRollback(driver) || job.stopped) return;
      await conns.assertCurrentSession(cfg, driver, scope);
      const profile = conns.currentProfile(cfg);
      const status = cfg.engine === 'postgres' ? await readTransactionStatus(job, cfg, driver) : undefined;
      if (status === 'failed') throw new Error('The PostgreSQL transaction has failed. Roll it back before applying grid edits.');
      if (postgresAffinityRequired(profile) && status !== 'active') throw new Error(postgresOpenTransactionRequired);
      if (status === 'active' && !await withRunningDriver(job, cfg, driver, () => currentCatalogSnapshot(driver))) throw new Error('Grid edits cannot verify the current PostgreSQL table inheritance in this transaction snapshot. Use the SQL editor or apply the changes in a read-committed transaction.');
      const postgresTarget = status && await withRunningDriver(job, cfg, driver, () => observePostgresTarget(driver));
      const database = postgresTarget?.database;
      if (s.database && database !== s.database) throw new Error('The PostgreSQL database changed since this result was read. Run the query again before editing.');
      const label = targetLabel(profile, target.schema, 'result', database);
      const table = displayName(`${driver.quoteId(target.schema)}.${driver.quoteId(target.table)}`);
      const preview = edits.slice(0, 12).map(e => `${e.sql}\n   ${JSON.stringify(e.params.map(show))}`).join('\n');
      const more = edits.length > 12 ? `\n… and ${edits.length - 12} more` : '';
      const detail = (profile.production ? 'The count covers direct edits. Database rules and foreign-key actions can affect other rows.\n\n' : '') +
        displaySql(preview + more);
      if (!(await confirm(`Apply ${edits.length} change(s) to ${table}?\n${label}`, 'Apply', detail)) || job.stopped) return;
      await conns.assertCurrentSession(cfg, driver, scope);
      const approved = conns.currentProfile(cfg);
      if (label !== targetLabel(approved, target.schema, 'result', database)) throw new Error('The saved connection changed. Review the grid target and apply again.');
      await checkBoundAffinity(job, approved, driver, scope);
      if (postgresAffinityRequired(approved) && await readTransactionStatus(job, cfg, driver) !== 'active') {
        throw new Error(postgresOpenTransactionRequired);
      }
      const t0 = performance.now();
      try {
        const state = await conns.runInSession(cfg, driver, scope, async () => {
          await checkBoundAffinity(job, conns.currentProfile(cfg), driver, scope);
          return withRunningDriver(job, cfg, driver, () => applyEdits(driver, edits, () => !!job.stopped, target, mysqlGridProofRequired(approved), () => {
            const current = conns.currentProfile(cfg);
            if (!approved.production && current.production) {
              throw new Error('This connection was marked Production. Review the grid target and apply again.');
            }
          }, postgresTarget && (async () => {
            const current = await observePostgresTarget(driver);
            if (current.database !== database || ((status === 'active' || hasPostgresSessionAffinity(approved)) && current.backend !== postgresTarget.backend)) {
              throw new Error('The PostgreSQL database target changed during confirmation. Review the grid target and apply again.');
            }
          })).finally(() => columnCache.clear()));
        });
        const message = state === 'pending' ? 'applied in the open transaction' : 'committed';
        results.addOutput(edits.map(e => e.sql).join(';\n'), `${edits.length} change(s) ${message}`, performance.now() - t0, true, undefined, historySensitive);
      } catch (e) {
        if (e instanceof UserTransactionRolledBackError) {
          finishGrid(index, s, e.possible ? 'The server may have rolled back the open transaction. Check the transaction and refresh the result.'
            : 'The server rolled back the open transaction. Refresh the result before editing it again.');
        } else if (e instanceof CommitOutcomeUnknownError) {
          conns.recordUnknownOutcome(cfg, `The grid edit outcome is unknown on ${targetLabel(approved, target.schema, 'result', database)}. Check what committed before running it again.`);
          finishGrid(index, s, 'The outcome is unknown. Check the database in a new query before entering further edits.');
        }
        results.addOutput(`Apply ${edits.length} change(s) to ${table}`, `Error: ${errText(e)}`, performance.now() - t0, false, undefined, historySensitive);
        throw e;
      }
      finishGrid(index, s, 'Changes applied. Refresh to edit this result again.');
      // Only Select Rows generates a trusted, fully qualified table query that can be replayed automatically.
      if (s.tablePreview && savedTarget(cfg) && !job.stopped && !scope?.document.isClosed) {
        await conns.assertCurrentSession(cfg, driver, scope);
        if (job.stopped) return;
        const current = conns.currentProfile(cfg);
        const rowLimit = limit(scope?.document);
        const replay = previewSql(s.tablePreview, rowLimit);
        if (current.production && requiresProductionConfirmation(replay, cfg.engine)) return;
        const { set } = await runStatement(job, { profile: current }, driver, replay, s.grid.title, scope,
          rowLimit, availableResultBytes(index), s.tablePreview, undefined, s.historySensitive);
        if (set) {
          ensureOwnedResult(set);
          live[index] = set;
          results.replace(index, set.grid);
        }
      }
    } catch (e) {
      fail(e);
    }
  }

  async function exportCsv(index: number) {
    const set = live[index];
    if (!set) return;
    const count = `${set.rows.length} ${set.rows.length === 1 ? 'row' : 'rows'}`;
    if (set.grid.truncation && !(await confirm(`Export only the ${count} in this result?`, 'Export',
      `${set.grid.truncation}. The file will contain only the ${count} in this result, not every row the query returned. ` +
      'To export more rows, run the query again with a higher Result limit, or export the rows in parts with SQL LIMIT and OFFSET.'))) return;
    const uri = await vscode.window.showSaveDialog({ filters: { CSV: ['csv'] }, saveLabel: 'Export' });
    if (uri) await vscode.workspace.fs.writeFile(uri, Buffer.from(toCsv([set.grid.fields, ...set.rows])));
  }

  results.onMessage = m => {
    // By id, not position: a click that raced a new run finds nothing (-1) instead of another result's rows.
    const index = live.findIndex(s => s.grid.id === m?.id);
    if (m?.type === 'dirty') dirty = !!m.value;
    else if (m?.type === 'apply') return withExecution(job => apply(job, index, m.changes)).catch(fail);
    else if (m?.type === 'refresh') return refreshResult(index, m.dirty === true).catch(fail);
    else if (m?.type === 'export') return exportCsv(index).catch(fail);
  };

  const objectTitles = { indexes: 'Index', foreignKeys: 'Foreign Key', triggers: 'Trigger' };
  const infoTitle = (kind: string, name: string) => `${kind}: ${name.replace(/^./u, first => first.toLowerCase())}`;
  let infoRequest = 0;
  ctx.subscriptions.push(navView.onDidChangeSelection(async n => {
    const request = ++infoRequest;
    if (n?.kind === 'column') {
      const { name, type, collation } = n.column;
      const rows = collation ? [{ label: 'Collation', value: collation }] : [];
      rows.push({ label: 'Definition', value: type });
      infoView.title = infoTitle('Column', name);
      infoView.message = undefined;
      info.set(rows);
      return;
    }
    if (n?.kind !== 'table' && n?.kind !== 'tableObject') {
      infoView.title = 'Information';
      infoView.message = undefined;
      info.set([]);
      return;
    }
    infoView.title = n.kind === 'table'
      ? infoTitle(n.view ? 'View' : 'Table', n.table)
      : infoTitle(objectTitles[n.group], n.name);
    infoView.message = 'Loading details…';
    info.set([]);
    try {
      const d = await conns.metadata(n.cfg);
      const rows = n.kind === 'table'
        ? await columns(d, n.schema, n.table)
        : await d.tableObjectDetails(n.schema, n.table, n.group, n.name);
      if (request !== infoRequest) return;
      infoView.message = rows.length ? undefined : 'No details available.';
      info.set(rows);
    } catch (err) {
      if (request !== infoRequest) return;
      infoView.message = 'Could not load details.';
      fail(err);
    }
  }));

  const commands: Record<string, (n: any) => unknown> = {
    addConnection: () => addOrEdit(),
    editConnection: async (n?: Node) => {
      const list = conns.list();
      if (!list.length) return void vscode.window.showInformationMessage('No database connections yet.');
      const cfg = n?.kind === 'connection'
        ? list.find(c => c.id === n.cfg.id)
        : list.length === 1 ? list[0] : await chooseConnection(list, 'Connection to edit');
      if (cfg) await addOrEdit(cfg);
    },
    deleteConnection: async (n?: Node) => {
      const list = conns.list();
      const cfg = n?.kind === 'connection' ? list.find(c => c.id === n.cfg.id) : list.length === 1 ? list[0] : undefined;
      const detail = 'This removes the saved profile and closes its SQL sessions across all open query tabs and VS Code windows. Uncommitted work in those sessions will be rolled back. Unapplied grid edits for this connection are discarded.';
      if (cfg && await confirm(`Delete the connection "${displayName(cfg.name)}"?`, 'Delete', detail)) {
        await conns.remove(cfg);
        navView.forgetConnection(cfg.id);
        for (let index = 0; index < live.length; index++) {
          const set = live[index];
          if (set.cfg.id === cfg.id && (set.target || set.grid.frozen)) {
            finishGrid(index, set, 'The connection was deleted. Run the query again before editing.');
          }
        }
        await recordUsed(usedProfiles, cfg.id, false);
      }
    },
    disconnect: (n?: Node) => withExecution(async job => {
      const list = conns.disconnectableProfiles();
      const cfg = n?.kind === 'connection' ? list.find(c => c.id === n.cfg.id) ?? n.cfg
        : list.length <= 1 ? list[0] : await chooseConnection(list, 'Connection to disconnect');
      if (!cfg) return;
      const hasGridEdits = dirty && live.some(set => set.cfg.id === cfg.id && (set.target || set.grid.frozen));
      const confirmClose = conns.hasSqlSessions(cfg.id) || hasGridEdits;
      if (confirmClose &&
          !(await confirm(`Disconnect "${displayName(cfg.name)}"?`, 'Disconnect',
            'This closes its SQL sessions across all query tabs in this window and rolls back uncommitted work. Unapplied grid edits for this connection are discarded.'))) return;
      if (job.stopped) return;
      navView.forgetConnection(cfg.id);
      await conns.disconnectExplicitly(cfg.id);
      for (const [index, set] of live.entries()) {
        if (set.cfg.id === cfg.id && (set.target || set.grid.frozen)) {
          finishGrid(index, set, 'The SQL session was disconnected. Run the query again before editing.');
        }
      }
      if (confirmClose) await recordUsed(usedProfiles, cfg.id, false);
    }),
    refresh: () => { columnCache.clear(); navView.refresh(); },
    switchConnection: () => pickConnection(),
    chooseQueryTarget: () => withExecution(async job => {
      const doc = queryEditor.activeDocument ?? vscode.window.activeTextEditor?.document;
      if (doc && (doc.languageId === 'sql' || doc === queryEditor.activeDocument)) await chooseQueryTarget(job, doc);
    }),
    setDefaultSchema: (n: Node & { kind: 'schema' }) => withExecution(async job => {
      requireBoundPostgresSchema(conns.currentProfile(n.cfg));
      const d = await conns.driver(n.cfg, job.stop.signal);
      await recordUsed(usedProfiles, n.cfg.id, true); // a reload drops the schema it sets
      try {
        await conns.runInSession(n.cfg, d, undefined, async () => {
          requireBoundPostgresSchema(conns.currentProfile(n.cfg));
          // ROLLBACK would undo a search_path set in a transaction, and checking it could fix a repeatable-read snapshot.
          if (n.cfg.engine === 'postgres' && await readTransactionStatus(job, n.cfg, d) !== 'idle') {
            throw new Error('Finish the open transaction before setting a default schema.');
          }
          return withRunningDriver(job, n.cfg, d, () => d.setSchema(n.schema));
        });
      }
      catch (error) {
        if (!job.stopped) await withRunningDriver(job, n.cfg, d, () => conns.syncSchema(n.cfg));
        throw error;
      }
      await conns.assertCurrentSession(n.cfg, d);
      await conns.setActive(n.cfg);
      conns.recordSchema(n.cfg, n.schema);
    }),
    newQuery: async (n?: Node) => {
      if (n?.kind === 'schema') return openQuery(n.cfg, n.schema);
      const list = conns.list();
      const cfg = list.length > 1 ? await chooseConnection(list, 'Connection for the new query') : list[0] ?? await pickConnection();
      if (!cfg) return;
      requireBoundPostgresSchema(conns.currentProfile(cfg));
      const schema = await chooseSchema(cfg, await conns.metadata(cfg));
      if (schema !== undefined) await openQuery(cfg, schema);
    },
    selectRows: async (n: Node & { kind: 'table' }) => {
      // The query tab has its own session, so the active connection that plain SQL files run on stays as it was.
      const d = await conns.metadata(n.cfg);
      const sql = selectFrom(n.schema, n.table, [], d.quoteId.bind(d));
      const doc = await openQuery(n.cfg, n.schema, { statement: sql, relation: { schema: n.schema, table: n.table }, view: n.view });
      const text = doc.getText();
      const initial = doc.eol === vscode.EndOfLine.CRLF ? sql.replace(/\n/g, '\r\n') : sql;
      if (text.startsWith(initial + ';')) await runText(false, doc, { text, version: doc.version, start: 0, end: initial.length, cursor: 0 });
    },
    copyName: (n: Node & { kind: 'schema' | 'table' }) => {
      const name = n.kind === 'table' ? n.table : n.schema;
      // A line break or escape sequence in a server-supplied name could run or rewrite a command pasted into a terminal.
      if (/\p{Cc}/u.test(name)) return void vscode.window.showErrorMessage('This name contains control characters, so it was not copied.');
      return vscode.env.clipboard.writeText(name);
    },
    buildSelect,
    execute: source => runFromCommand(false, source),
    executeCurrent: source => runFromCommand(true, source),
    saveQueryAs: async () => {
      if (queryEditor.activeDocument) return queryEditor.saveAsActive();
      const doc = vscode.window.activeTextEditor?.document;
      if (doc?.languageId !== 'sql') return;
      const { finish } = beginQuerySave(doc);
      let uri: vscode.Uri | undefined;
      try { uri = await vscode.workspace.saveAs(doc.uri); }
      finally { await finish(uri); }
    },
    stop,
    setRowLimit: async () => {
      const doc = queryEditor.activeDocument ?? vscode.window.activeTextEditor?.document;
      const current = limit(doc);
      const items = [...new Set([current, ...rowLimits])].map(rows => ({
        label: rowLimitLabel(rows), description: rows === current ? 'Current' : undefined, rows,
      }));
      const placeHolder = doc && queryScopes.get(doc)?.tablePreview ? 'Limit for this query tab' : 'Default limit for SELECT statements';
      const pick = await vscode.window.showQuickPick(items, { title: 'Result Row Limit', placeHolder });
      if (pick) await setLimit(pick.rows, doc);
    },
    clearOutput: () => results.clearOutput(),
  };
  for (const [id, fn] of Object.entries(commands)) {
    ctx.subscriptions.push(vscode.commands.registerCommand(`dbClient.${id}`, async (n: unknown) => {
      if (n && typeof n === 'object' && 'webview' in n && n.webview === schemasViewId) {
        n = 'dbClientNodeId' in n ? navView.visibleNode(n.dbClientNodeId) : undefined;
        if (!n) return;
      }
      try { await fn(n); } catch (e) { fail(e); }
    }));
  }

  const updateResultsVisibility = () => {
    const visible = vscode.window.visibleTextEditors.some(editor => editor.document.languageId === 'sql') ||
      vscode.window.tabGroups.all.some(group => {
        const input = group.activeTab?.input;
        return input instanceof vscode.TabInputCustom && input.viewType === queryEditorId;
      });
    void results.setQueryEditorVisible(visible).catch(fail);
  };

  ctx.subscriptions.push(
    navView, infoView, status,
    vscode.window.registerCustomEditorProvider(queryEditorId, queryEditor, {
      webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true,
    }),
    vscode.languages.registerCodeLensProvider('sql', {
      provideCodeLenses(queryDocument) {
        const range = new vscode.Range(0, 0, 0, 0);
        const args = [{ queryDocument }];
        return [
          new vscode.CodeLens(range, {
            command: 'dbClient.executeCurrent', title: '$(play) Run Statement',
            tooltip: 'Execute the SQL statement at the cursor', arguments: args,
          }),
          new vscode.CodeLens(range, {
            command: 'dbClient.execute', title: '$(run-all) Run Selection or All',
            tooltip: 'Execute the selection or the entire query', arguments: args,
          }),
        ];
      },
    }),
    vscode.window.onDidChangeActiveTextEditor(paint),
    // Re-sync roots for profiles another window added or renamed, without reloading expanded nodes from the database.
    vscode.window.onDidChangeWindowState(() => { targetChanged(); navigator.refresh(); }),
    vscode.window.onDidChangeVisibleTextEditors(updateResultsVisibility),
    vscode.window.tabGroups.onDidChangeTabs(updateResultsVisibility),
    vscode.window.tabGroups.onDidChangeTabGroups(updateResultsVisibility),
    vscode.workspace.onDidOpenTextDocument(updateResultsVisibility),
    vscode.workspace.onDidRenameFiles(({ files }) => {
      let moved = false;
      for (const { oldUri, newUri } of files) {
        const source = oldUri.toString(), target = newUri.toString();
        for (const [key, binding] of [...queryBindings]) {
          if (key !== source && !key.startsWith(source + '/')) continue;
          const destination = target + key.slice(source.length);
          const scope = [...queryScopes.values()].find(scope => scope.bindingUri === key);
          if (scope) void closeQueryDocument(scope).catch(fail);
          const destinationScope = [...queryScopes.values()].find(scope => scope.bindingUri === destination);
          const destinationLost = destinationScope && conns.hasQuerySession(destinationScope);
          if (destinationScope) void closeQueryDocument(destinationScope).catch(fail);
          // VS Code may close the old document before announcing the rename.
          const lost = binding.sessionLost || closedQuerySessions.get(key) === binding.token || destinationLost;
          closedQuerySessions.delete(key);
          closedQuerySessions.delete(destination);
          queryBindings.delete(key);
          queryBindings.set(destination, lost ? { ...binding, sessionLost: true } : binding);
          moved = true;
        }
      }
      if (moved) {
        void persistQueryBindings().then(undefined, fail);
        targetChanged();
      }
    }),
    vscode.workspace.onWillSaveTextDocument(event => {
      const { document } = event;
      const scope = queryScopes.get(document);
      const markers = scope && markerScan(document, scope.cfg.engine, true);
      if (!markers || markers.ambiguous || markers.markers.length) return;
      const insertion = markerInsertion(document.getText().length, scope.token, markers.canAppend);
      event.waitUntil(Promise.resolve([vscode.TextEdit.insert(document.positionAt(insertion.offset), insertion.text)]));
    }),
    vscode.workspace.onDidCloseTextDocument(doc => {
      // VS Code also reports a language change as a close, of a document that stays open with its SQL session.
      if (vscode.workspace.textDocuments.includes(doc)) return;
      const saving = pendingQuerySaves.has(doc);
      querySaveTargets.delete(doc);
      const scope = queryScopes.get(doc);
      if (scope && !saving) void closeQueryDocument(scope).catch(fail);
    }),
    vscode.window.registerWebviewViewProvider(schemasViewId, navView, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('dbClient.results', results, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('dbClient.rowLimit')) queryEditor.syncRowLimit();
      if (e.affectsConfiguration('workbench.reduceMotion') || e.affectsConfiguration('workbench.tree.expandMode') ||
          e.affectsConfiguration('workbench.tree.renderIndentGuides') || e.affectsConfiguration('workbench.experimental.modernUI')) {
        navigator.refresh();
      }
    }),
  );

  updateResultsVisibility();
}
