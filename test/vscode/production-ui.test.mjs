/*
 * Real workbench regression test for production-target confirmations.
 *
 * Run with VSCODE_BIN=/path/to/VSCode-linux-x64/code npm run test:vscode.
 * The test drives the visible workbench and reads both disposable databases independently.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const env = process.env;
const required = [
  'VSCODE_BIN', 'DBCLIENT_TEST_MYSQL_PORT', 'DBCLIENT_TEST_MARIADB_PORT', 'DBCLIENT_TEST_ROOT_PASSWORD',
  'DBCLIENT_TEST_MARKER_USER', 'DBCLIENT_TEST_MARKER_PASSWORD',
];
const missing = required.filter(name => !env[name]);
const testDatabase = 'shop';

test('production confirmations, grid writes, and saved query targets across restart', { timeout: 180_000 }, async () => {
  assert.equal(missing.length, 0, `Missing test configuration: ${missing.join(', ')}`);
  assert.match(env.DBCLIENT_TEST_MARKER_USER, /^dbm_[a-f0-9]{24}$/);
  assert.match(env.DBCLIENT_TEST_MARKER_PASSWORD, /^[a-f0-9]{64}$/);
  await runUiRegression();
});

async function runUiRegression() {
  const artifactDir = await mkdtemp(join(tmpdir(), 'db-client-vscode-ui-artifacts-'));
  const runDir = await mkdtemp(join(tmpdir(), 'db-client-vscode-ui-'));
  const observed = [];
  let child;
  let cdp;
  let db;
  let staging;
  let markerVerified = false;
  const table = `ui_grid_${process.pid}_${Math.floor(Math.random() * 0x1000000).toString(16)}`;
  const switchSchema = `ui_schema_${process.pid}_${Math.floor(Math.random() * 0x1000000).toString(16)}`;
  const switchTable = `ui_switch_${process.pid}_${Math.floor(Math.random() * 0x1000000).toString(16)}`;
  const prod = connectionDetails('Production UI', env.DBCLIENT_TEST_MYSQL_PORT, true);
  if (env.DBCLIENT_TEST_MYSQL_CA) {
    const ca = env.DBCLIENT_TEST_MYSQL_CA;
    Object.assign(prod, { host: 'localhost', ssl: true, ca, caFingerprint: createHash('sha256').update(await readFile(ca)).digest('hex') });
  }
  const stage = connectionDetails('Staging UI', env.DBCLIENT_TEST_MARIADB_PORT, false);
  const uiUser = `ui_${process.pid}_${Math.floor(Math.random() * 0x1000000).toString(16)}`;
  const adminProd = { ...prod, user: 'root', password: env.DBCLIENT_TEST_ROOT_PASSWORD };
  const adminStage = { ...stage, user: 'root', password: env.DBCLIENT_TEST_ROOT_PASSWORD };
  prod.user = stage.user = uiUser;
  prod.password = stage.password = '';
  const sqlBatch = join(runDir, 'batch.sql');
  const quotedTable = quoteIdent(table);
  const quotedSwitchSchema = quoteIdent(switchSchema);
  const quotedSwitchTable = quoteIdent(switchTable);

  try {
    await mkdir(runDir, { recursive: true });
    await writeFile(sqlBatch,
      `USE ${quotedSwitchSchema};\n` +
      `UPDATE ${quotedSwitchTable} SET value = 'secondary-confirmed' WHERE id = 1;\n` +
      `USE ${quoteIdent(prod.database)};\nSELECT id, value FROM ${quotedTable};\n`);

    await verifyFixtureCredential(prod);
    await verifyFixtureCredential(stage);
    db = await mysqlConnection(adminProd);
    staging = await mysqlConnection(adminStage);
    markerVerified = true;
    await setupFixtures(db, staging, prod.database, switchSchema, switchTable, table, uiUser);
    assert.equal(await rowValue(db, switchTable, prod.database), 'primary-before');
    assert.equal(await rowValue(db, switchTable, switchSchema), 'secondary-before');
    assert.equal(await rowValue(staging, table, stage.database), 'staging-sentinel');

    const { bin, port: cdpPort, cleanup: cleanupVscode } = await launchVscode(runDir, artifactDir, [prod, stage], sqlBatch);
    child = bin;
    cdp = await Cdp.connect(await waitForJsonTarget(cdpPort));
    await cdp.waitForMainEval(`Boolean(document.querySelector('.monaco-editor'))`);
    await cdp.waitForMainText('No connection');
    await switchActive(cdp, prod.name);
    await cdp.waitForMainText(prod.name);

    await runVisibleSelection(cdp);
    const cancelledBatch = await waitForDialog(cdp, 'Run this statement on production?');
    record(observed, 'batch-cancel', cancelledBatch);
    assertTarget(cancelledBatch.text, prod, 'batch cancellation warning', switchSchema);
    await clickDialogButton(cdp, 'Cancel');
    await cdp.waitForNoDialog();
    assert.equal(await rowValue(db, switchTable, prod.database), 'primary-before', 'cancelled batch changed primary data');
    assert.equal(await rowValue(db, switchTable, switchSchema), 'secondary-before', 'cancelled batch changed secondary data');

    await runVisibleSelection(cdp);
    const confirmedBatch = await waitForDialog(cdp, 'Run this statement on production?');
    record(observed, 'batch-confirm', confirmedBatch);
    assertTarget(confirmedBatch.text, prod, 'batch confirmation warning', switchSchema);
    assert.equal(await rowValue(db, switchTable, switchSchema), 'secondary-before', 'statement ran before confirmation');
    await clickDialogButton(cdp, 'Run');
    const confirmedRead = await waitForDialog(cdp, `SELECT id, value FROM ${quotedTable}`);
    assertTarget(confirmedRead.text, prod, 'production relation read warning', prod.database);
    record(observed, 'relation-read-confirm', confirmedRead);
    await clickDialogButton(cdp, 'Run');
    await cdp.waitForNoDialog();
    await waitForDb(async () => (await rowValue(db, switchTable, switchSchema)) === 'secondary-confirmed');
    assert.equal(await rowValue(db, switchTable, prod.database), 'primary-before', 'batch changed the wrong same-named table');
    assert.equal(await rowValue(db, switchTable, switchSchema), 'secondary-confirmed', 'confirmed batch did not update the selected schema');

    await switchActive(cdp, stage.name);
    await cdp.waitForMainText(stage.name);
    await focusResultsPanel(cdp);
    const retained = await cdp.waitForWebviewTarget(target => target.includes('Production') && target.includes(`Database ${prod.database}`));
    observed.push({ kind: 'retained-grid-target', text: retained });
    assertTarget(retained, prod, 'retained production result grid');

    await editGridCell(cdp, 'cancelled');
    assert.equal(await cdp.webEval(`document.querySelector('[aria-label="Delete Row"]')?.disabled`), true,
      'a partial production result allowed deleting the selected row');
    await clickGridAction(cdp, 'Apply');
    const cancelledApply = await waitForDialog(cdp, 'Apply 1 change(s)');
    record(observed, 'grid-apply-cancel', cancelledApply);
    assertTarget(cancelledApply.text, prod, 'grid cancellation warning');
    await clickDialogButton(cdp, 'Cancel');
    await cdp.waitForNoDialog();
    assert.equal(await rowValue(db, table, prod.database), 'grid-before', 'cancelled grid edit changed production data');
    assert.equal(await rowValue(staging, table, stage.database), 'staging-sentinel', 'production grid edit changed staging data');

    const newValue = 'grid-confirmed';
    await editGridCell(cdp, newValue);
    await clickGridAction(cdp, 'Apply');
    const confirmedApply = await waitForDialog(cdp, 'Apply 1 change(s)');
    record(observed, 'grid-apply-confirm', confirmedApply);
    assertTarget(confirmedApply.text, prod, 'grid confirmation warning');
    assert.equal(await rowValue(db, table, prod.database), 'grid-before', 'grid wrote before confirmation');
    await clickDialogButton(cdp, 'Apply');
    await cdp.waitForNoDialog();
    await waitForDb(async () => (await rowValue(db, table, prod.database)) === newValue);
    assert.equal(await rowValue(db, table, prod.database), newValue, 'confirmed grid edit did not commit to production');
    assert.equal(await rowValue(staging, table, stage.database), 'staging-sentinel', 'production grid confirmation changed staging data');

    // A saved production query must retain its target across an extension-host restart
    // even though ordinary SQL files in this workspace use staging.
    const workspace = join(runDir, 'workspace');
    const { savedQuery, firstRun } = await saveNewQuery(cdp, workspace, prod, quotedTable);
    const workspaceStorage = join(runDir, 'user-data', 'User', 'workspaceStorage');
    const [workspaceId] = await readdir(workspaceStorage);
    const workspaceDb = new DatabaseSync(join(workspaceStorage, workspaceId, 'state.vscdb'), { readOnly: true });
    try {
      // The SQL file can reach disk before VS Code flushes its saved target to workspace storage.
      const select = workspaceDb.prepare('SELECT value FROM ItemTable WHERE key = ?');
      await cdp.wait(() => {
        const item = select.get('local.vscode-sql-workbench');
        if (!item) return false;
        const state = JSON.parse(item.value);
        const binding = Object.entries(state.queryBindings ?? {}).find(([uri]) =>
          uri.startsWith('file:') && fileURLToPath(uri) === savedQuery)?.[1];
        return state.active === stage.id && binding?.profileId === prod.id;
      }, 15_000, 'saved query target and active staging connection persisted before restart');
    } finally {
      workspaceDb.close();
    }
    await focusQueryText(cdp);
    await cdp.press('Enter', 2 | 8);
    const savedRun = await readConfirmedQuery(cdp, prod, firstRun.nonce);
    assert.equal(savedRun.session, firstRun.session, 'saving a generated query replaced its open database session');
    const renamed = await renameOpenQuery(cdp, workspace, prod, savedRun, quotedTable);
    await cdp.close();
    cdp = undefined;
    await cleanupVscode();
    child = undefined;
    const reopened = await launchVscode(runDir, artifactDir, undefined, renamed.path);
    child = reopened.bin;
    cdp = await Cdp.connect(await waitForJsonTarget(reopened.port));
    await runVisibleSelection(cdp);
    await cdp.waitForMainText('Its transaction and session settings were lost.');
    await cdp.waitForNoDialog();
    await runVisibleSelection(cdp);
    const restoredRun = await readConfirmedQuery(cdp, prod, renamed.run.nonce);
    assert.notEqual(restoredRun.session, renamed.run.session, 'the restarted editor must open a fresh database session');
    const restored = await cdp.waitForWebviewTarget(label => label.includes(prod.name));
    assertTarget(restored, prod, 'saved query after restarting VS Code');
    observed.push({ kind: 'restored-query-target', text: restored });
    await checkCopiedQuery(cdp, workspace, renamed.path);

    await writeFile(join(artifactDir, 'observed-prompts.json'), JSON.stringify(observed, null, 2));
    console.log(`Observed prompt artifact: ${join(artifactDir, 'observed-prompts.json')}`);
    console.log(JSON.stringify(observed, null, 2));
    await cdp.close();
    cdp = undefined;
    await reopened.cleanup();
    await rm(runDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch (error) {
    if (cdp) {
      const state = await cdp.mainEval('document.body.innerText.slice(-1500)').catch(() => undefined);
      if (state) console.error(`UI state at failure: ${JSON.stringify(state)}`);
      const grid = await cdp.webEval('document.body.innerText').catch(() => undefined);
      if (grid) console.error(`Grid state at failure: ${grid.slice(-3000)}`);
    }
    await writeFile(join(artifactDir, 'observed-prompts.json'), JSON.stringify(observed, null, 2));
    console.error(error);
    console.error(`Observed prompt artifact: ${join(artifactDir, 'observed-prompts.json')}`);
    throw error;
  } finally {
    await cdp?.close().catch(() => {});
    if (child?.pid) stopProcessGroup(child.pid);
    // Only uniquely named fixtures on the disposable servers are removed. The
    // VS Code profile and logs stay in /tmp when a failure needs inspection.
    if (markerVerified) await cleanupFixtures(db, staging, prod.database, switchSchema, switchTable, table, uiUser);
    await db?.end().catch(() => {});
    await staging?.end().catch(() => {});
  }
}

async function saveNewQuery(cdp, workspace, profile, quotedTable) {
  await cdp.press('F1');
  await cdp.waitForInput();
  await replaceInput(cdp, '>SQL Workbench: New Query');
  await cdp.waitForMainEval(`[...document.querySelectorAll('.quick-input-list .monaco-list-row')].some(x => x.offsetParent && x.innerText.includes('New Query'))`);
  await cdp.press('Enter');
  for (const [placeholder, label] of [
    ['Connection for the new query', profile.name],
    [`Choose a database or schema on ${profile.name}`, profile.database],
  ]) {
    await cdp.waitForMainEval(`[...document.querySelectorAll('.quick-input-widget input')].some(x => x.offsetParent && x.placeholder === ${JSON.stringify(placeholder)})`);
    await replaceInput(cdp, label);
    await cdp.waitForMainEval(`[...document.querySelectorAll('.quick-input-list .monaco-list-row')].some(x => x.offsetParent && x.innerText.includes(${JSON.stringify(label)}))`);
    await cdp.press('Enter');
  }
  await focusQueryText(cdp);
  const statement = `SELECT id, value AS just_edited_value, CONNECTION_ID() AS tab_session, UUID() AS run_id FROM ${quotedTable};`;
  await cdp.call('Input.insertText', { text: statement + '\n' });
  await cdp.press('Enter', 2 | 8);
  const firstRun = await readConfirmedQuery(cdp, profile);
  await focusQueryText(cdp);
  await cdp.press('s', 2);
  const savedQuery = await cdp.wait(async () => {
    const file = (await readdir(workspace)).find(name => name.endsWith('.sql'));
    const path = file && join(workspace, file);
    return path && (await readFile(path, 'utf8')).includes(statement) && path;
  }, 10_000, 'new query saved in the test workspace');
  return { savedQuery, firstRun };
}

async function focusQueryText(cdp) {
  await cdp.waitForWebEval(`(() => {
    const editor = document.querySelector('.cm-content[contenteditable="true"]');
    if (!editor) return null;
    editor.focus();
    return true;
  })()`);
}

async function renameOpenQuery(cdp, workspace, profile, previous, quotedTable) {
  await focusQueryText(cdp);
  await cdp.press('Home', 2);
  const update = `UPDATE ${quotedTable} SET value = 'rename-pending' WHERE id = 1`;
  await cdp.call('Input.insertText', { text: `START TRANSACTION;\n${update};\n` });
  await cdp.press('Enter', 2 | 8);
  const begin = await waitForDialog(cdp, 'START TRANSACTION');
  assertTarget(begin.text, profile, 'open transaction before rename');
  await clickDialogButton(cdp, 'Run');
  const write = await waitForDialog(cdp, update);
  assertTarget(write.text, profile, 'uncommitted update before rename');
  await clickDialogButton(cdp, 'Run');
  const pending = await readConfirmedQuery(cdp, profile, previous.nonce, 'rename-pending');
  assert.equal(pending.session, previous.session);
  await focusQueryText(cdp);
  await cdp.press('z', 2);
  await cdp.waitForWebEval("document.querySelector('.cm-content')?.innerText.startsWith('SELECT')");
  await cdp.press('s', 2);

  await cdp.press('F1');
  await cdp.waitForInput();
  const reveal = 'File: Reveal Active File in Explorer View';
  await replaceInput(cdp, '>' + reveal);
  await chooseQuickPick(cdp, reveal);
  await cdp.waitForMainEval("!!document.activeElement?.closest('.explorer-folders-view')");
  await cdp.press('F2');
  await cdp.waitForMainEval("!!document.activeElement?.closest('.explorer-folders-view input')");
  const name = 'renamed-session.sql';
  await replaceInput(cdp, name);
  await cdp.press('Enter');
  const path = join(workspace, name);
  await cdp.wait(() => readFile(path, 'utf8').then(text => text.includes('CONNECTION_ID()')), 10_000, 'renamed SQL file');
  await cdp.press('p', 2);
  await cdp.waitForInput();
  await replaceInput(cdp, name);
  await chooseQuickPick(cdp, name);
  await cdp.waitForMainEval("!!document.querySelector('.monaco-editor.focused')");
  await runVisibleSelection(cdp);
  await cdp.waitForMainText('SQL session for this query ended when it was renamed');
  await cdp.waitForNoDialog();
  await runVisibleSelection(cdp);
  const next = await readConfirmedQuery(cdp, profile, pending.nonce);
  assert.notEqual(next.session, previous.session, 'rename loss acknowledgement must precede a new session');
  return { path, run: next };
}

async function readConfirmedQuery(cdp, profile, previousNonce = '', expectedValue = 'grid-confirmed') {
  const dialog = await waitForDialog(cdp, 'AS just_edited_value');
  assertTarget(dialog.text, profile, 'query session check');
  await clickDialogButton(cdp, 'Run');
  return cdp.waitForWebEval(`(() => {
    const cells = document.querySelectorAll('tbody tr:first-child td');
    if (cells.length !== 4 || cells[1].textContent !== ${JSON.stringify(expectedValue)} || cells[3].textContent === ${JSON.stringify(previousNonce)}) return null;
    return { session: cells[2].textContent, nonce: cells[3].textContent };
  })()`);
}

async function checkCopiedQuery(cdp, workspace, savedQuery) {
  const name = 'copied-query.sql';
  const copy = join(workspace, name);
  await copyFile(savedQuery, copy);
  await cdp.press('p', 2);
  await cdp.waitForInput();
  await replaceInput(cdp, name);
  await chooseQuickPick(cdp, name);
  await cdp.waitForMainText('Choose Query Target');
  const comment = '-- independently saved copy';
  await cdp.press('Home', 2);
  await cdp.call('Input.insertText', { text: comment + '\n' });
  await cdp.press('s', 2);
  await cdp.wait(async () => (await readFile(copy, 'utf8')).includes(comment), 10_000, 'ordinary save of the copied SQL file');
  await runVisibleSelection(cdp);
  await cdp.waitForMainText('The SQL session for this query ended when its tab closed');
  await cdp.waitForNoDialog();
  await runVisibleSelection(cdp);
  await cdp.waitForMainEval(`[...document.querySelectorAll('.quick-input-widget input')].some(input =>
    input.offsetParent && input.placeholder === 'Choose a saved connection for this query')`);
  await cdp.press('Escape');
}

function connectionDetails(name, port, production) {
  return {
    id: `${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}-${process.pid}-${Math.random().toString(16).slice(2)}`,
    name,
    engine: 'mysql',
    host: '127.0.0.1',
    port: Number(port),
    user: 'root',
    password: env.DBCLIENT_TEST_ROOT_PASSWORD,
    database: testDatabase,
    production,
  };
}

async function mysqlConnection(c) {
  const { createConnection } = await import('mysql2/promise');
  const ssl = c.ca ? { ca: await readFile(c.ca), verifyIdentity: true } : undefined;
  return createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database, ssl });
}

async function verifyFixtureCredential(c) {
  const marker = await mysqlConnection({ ...c, database: undefined, user: env.DBCLIENT_TEST_MARKER_USER, password: env.DBCLIENT_TEST_MARKER_PASSWORD });
  try {
    await marker.query('SELECT 1');
  } finally {
    await marker.end();
  }
}

async function rowValue(connection, table, schema = testDatabase) {
  if (!await tableExistsIn(connection, table, schema)) return undefined;
  const [rows] = await connection.query(`SELECT value FROM ${qualified(schema, table)} WHERE id = 1`);
  return rows[0]?.value;
}

async function tableExistsIn(connection, table, schema) {
  const [rows] = await connection.query(
    'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [schema, table]);
  return Number(rows[0].n) === 1;
}

async function setupFixtures(db, staging, primarySchema, secondarySchema, switchTable, gridTable, uiUser) {
  await db.query(`CREATE USER IF NOT EXISTS ${quoteIdent(uiUser)}@'%' IDENTIFIED BY ''`);
  await staging.query(`CREATE USER IF NOT EXISTS ${quoteIdent(uiUser)}@'%' IDENTIFIED BY ''`);
  await db.query(`CREATE DATABASE ${quoteIdent(secondarySchema)}`);
  await db.query(`GRANT ALL PRIVILEGES ON ${quoteIdent(primarySchema)}.* TO ${quoteIdent(uiUser)}@'%'`);
  await db.query(`GRANT ALL PRIVILEGES ON ${quoteIdent(secondarySchema)}.* TO ${quoteIdent(uiUser)}@'%'`);
  await db.query(`GRANT PROCESS ON *.* TO ${quoteIdent(uiUser)}@'%'`);
  await db.query(`GRANT SELECT (PROCESSLIST_ID, ATTR_NAME, ATTR_VALUE) ON performance_schema.session_account_connect_attrs TO ${quoteIdent(uiUser)}@'%'`);
  await staging.query(`GRANT ALL PRIVILEGES ON ${quoteIdent(primarySchema)}.* TO ${quoteIdent(uiUser)}@'%'`);
  await db.query(`CREATE TABLE ${qualified(primarySchema, switchTable)} (id INT PRIMARY KEY, value VARCHAR(100) NOT NULL)`);
  await db.query(`INSERT INTO ${qualified(primarySchema, switchTable)} VALUES (1, 'primary-before')`);
  await db.query(`CREATE TABLE ${qualified(secondarySchema, switchTable)} (id INT PRIMARY KEY, value VARCHAR(100) NOT NULL)`);
  await db.query(`INSERT INTO ${qualified(secondarySchema, switchTable)} VALUES (1, 'secondary-before')`);
  const gridColumns = '(id INT PRIMARY KEY, value VARCHAR(100) NOT NULL, reviewed INT DEFAULT 0)';
  await db.query(`CREATE TABLE ${qualified(primarySchema, gridTable)} ${gridColumns}`);
  await db.query(`INSERT INTO ${qualified(primarySchema, gridTable)} (id, value) VALUES (1, 'grid-before')`);
  await staging.query(`CREATE TABLE ${qualified(primarySchema, gridTable)} ${gridColumns}`);
  await staging.query(`INSERT INTO ${qualified(primarySchema, gridTable)} (id, value) VALUES (1, 'staging-sentinel')`);
}

async function cleanupFixtures(db, staging, primarySchema, secondarySchema, switchTable, gridTable, uiUser) {
  await db?.query(`DROP TABLE IF EXISTS ${qualified(primarySchema, gridTable)}`).catch(() => {});
  await db?.query(`DROP TABLE IF EXISTS ${qualified(primarySchema, switchTable)}`).catch(() => {});
  await db?.query(`DROP DATABASE IF EXISTS ${quoteIdent(secondarySchema)}`).catch(() => {});
  await staging?.query(`DROP TABLE IF EXISTS ${qualified(primarySchema, gridTable)}`).catch(() => {});
  await db?.query(`DROP USER IF EXISTS ${quoteIdent(uiUser)}@'%'`).catch(() => {});
  await staging?.query(`DROP USER IF EXISTS ${quoteIdent(uiUser)}@'%'`).catch(() => {});
}

function quoteIdent(value) { return `\`${String(value).replaceAll('`', '``')}\``; }
function qualified(schema, table) { return `${quoteIdent(schema)}.${quoteIdent(table)}`; }

async function waitForDb(fn) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (await fn()) return;
    await delay(100);
  }
  assert.fail('database state did not settle within 10 seconds');
}

async function launchVscode(runDir, artifactDir, profiles, initialFile) {
  const vscodeBin = env.VSCODE_BIN;
  const useVsix = env.DBCLIENT_TEST_USE_VSIX === '1';
  if (!vscodeBin) throw new Error('Set VSCODE_BIN to a Linux VS Code executable');
  // Never probe with --version: VS Code's single-instance client would otherwise
  // attach to the user's default profile before the isolated launch below.
  const probe = spawnSync('test', ['-x', vscodeBin], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    throw new Error(`Set VSCODE_BIN to a Linux VS Code executable (not executable: ${vscodeBin})`);
  }
  const cdpPort = await freePort();
  const dataDir = join(runDir, 'user-data');
  const extensionsDir = join(runDir, 'extensions');
  const workspace = join(runDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  await mkdir(join(dataDir, 'User', 'globalStorage'), { recursive: true });
  await writeFile(join(dataDir, 'User', 'settings.json'), JSON.stringify({
    'window.dialogStyle': 'custom',
    'files.simpleDialog.enable': true,
  }));
  if (useVsix) await installVsix(vscodeBin, dataDir, extensionsDir);
  if (profiles) seedGlobalState(dataDir, profiles);
  const logFd = openSync(join(artifactDir, 'vscode.log'), 'w');
  const args = [
    '--no-sandbox', '--disable-gpu', '--disable-crashpad', '--disable-features=Crashpad',
    '--user-data-dir=' + dataDir, '--extensions-dir=' + extensionsDir,
    '--remote-debugging-port=' + cdpPort, '--skip-welcome', '--skip-release-notes',
    '--disable-workspace-trust', '--disable-telemetry', '--new-window',
    ...(useVsix ? [] : ['--extensionDevelopmentPath=' + root]), workspace, '--goto', initialFile,
  ];
  const useXvfb = Boolean(spawnSync('sh', ['-c', 'command -v xvfb-run'], { encoding: 'utf8' }).stdout.trim());
  const command = useXvfb ? 'xvfb-run' : vscodeBin;
  const commandArgs = useXvfb ? ['-a', vscodeBin, ...args] : args;
  const child = spawn(command, commandArgs, { detached: true, stdio: ['ignore', logFd, logFd], env: { ...env } });
  closeSync(logFd);
  const cleanup = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    stopProcessGroup(child.pid);
    await exited;
  };
  return { bin: child, port: cdpPort, cleanup };
}

async function installVsix(vscodeBin, dataDir, extensionsDir) {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const vsix = join(root, `${manifest.name}-${manifest.version}.vsix`);
  const args = [
    join(dirname(vscodeBin), 'resources', 'app', 'out', 'cli.js'),
    '--user-data-dir=' + dataDir, '--extensions-dir=' + extensionsDir,
    '--install-extension', vsix, '--force',
  ];
  const result = spawnSync(vscodeBin, args, {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60_000,
  });
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.stdout || result.error || '').trim().slice(-1000);
    throw new Error(`Could not install the VSIX into the isolated test profile.${detail ? ` ${detail}` : ''}`);
  }
}

function seedGlobalState(dataDir, profiles) {
  const statePath = join(dataDir, 'User', 'globalStorage', 'state.vscdb');
  const state = new DatabaseSync(statePath);
  state.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  state.prepare('INSERT OR REPLACE INTO ItemTable(key, value) VALUES (?, ?)').run(
    'local.vscode-sql-workbench', JSON.stringify({ connections: profiles }));
  state.close();
}

async function waitForJsonTarget(port) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find(target => target.type === 'page' && target.url.includes('workbench.html'));
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await delay(100);
  }
  throw new Error('VS Code did not expose a workbench CDP target');
}

async function runVisibleSelection(cdp) {
  await cdp.waitForMainText('Run Selection or All');
  const clicked = await cdp.mainEval(`(() => {
    const button = [...document.querySelectorAll('[aria-label^="Run Selection or All"]')]
      .find(x => x.offsetParent !== null);
    const lens = [...document.querySelectorAll('.codelens-decoration,a,[role="button"]')]
      .find(x => x.offsetParent !== null && x.innerText.includes('Run Selection or All'));
    const control = button || lens;
    if (!control) return false;
    control.click(); return true;
  })()`);
  assert.equal(clicked, true, 'the SQL editor did not expose Run Selection or All');
}

async function switchActive(cdp, name) {
  const point = await cdp.mainEval(`(() => {
    const status = [...document.querySelectorAll('a.statusbar-item-label,[aria-label^="database"]')]
      .find(x => x.getAttribute('aria-label')?.startsWith('database'));
    if (!status) return null;
    const r = status.getBoundingClientRect();
    return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`);
  assert.ok(point, 'the workbench did not expose the database status item');
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await chooseQuickPick(cdp, name);
  await cdp.waitForMainEval(`[...document.querySelectorAll('a.statusbar-item-label')].some(x => x.innerText.includes(${JSON.stringify(name)}))`);
  const editor = await cdp.mainEval(`(() => { const x = document.querySelector('.monaco-editor'); if (!x) return null; const r=x.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  if (editor) {
    await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: editor.x, y: editor.y });
    await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: editor.x, y: editor.y, button: 'left', clickCount: 1 });
    await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: editor.x, y: editor.y, button: 'left', clickCount: 1 });
  }
  // The connection switch has already committed (status text changes); the
  // workbench may keep the picker shell mounted while the editor regains focus.
}

async function focusResultsPanel(cdp) {
  await cdp.mainEval(`(() => {
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const tab = tabs.find(x => /SQL Workbench|Query Results/i.test(x.innerText));
    if (!tab) return false;
    tab.click(); return true;
  })()`);
}

async function chooseQuickPick(cdp, label) {
  const point = await cdp.waitForMainEval(`(() => {
    const row = [...document.querySelectorAll('.quick-input-widget .monaco-list-row')]
      .find(x => x.offsetParent !== null && x.innerText.trim().startsWith(${JSON.stringify(label)}));
    if (!row) return null;
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

async function replaceInput(cdp, text) {
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 });
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 });
  await cdp.call('Input.insertText', { text: String(text) });
}

async function waitForDialog(cdp, fragment) {
  const value = await cdp.waitForMainEval(`(() => {
    const all = [...document.querySelectorAll('.monaco-dialog,[role="dialog"]')]
      .filter(el => getComputedStyle(el).display !== 'none' && el.innerText);
    return all.map(el => ({ text: el.innerText, buttons: [...el.querySelectorAll('button,.monaco-button,[role="button"]')].map(x => x.innerText.trim()).filter(Boolean) }))
      .find(x => x.text.includes(${JSON.stringify(fragment)})) || null;
  })()`);
  assert.ok(value, `expected visible dialog containing ${fragment}`);
  return value;
}

async function clickDialogButton(cdp, label) {
  const clicked = await cdp.mainEval(`(() => {
    const dialogs = [...document.querySelectorAll('.monaco-dialog,[role="dialog"]')];
    const dialog = dialogs.find(el => getComputedStyle(el).display !== 'none' && el.innerText);
    const button = dialog && [...dialog.querySelectorAll('button,.monaco-button,[role="button"]')].find(x => x.innerText.trim() === ${JSON.stringify(label)});
    if (!button) return false;
    button.click(); return true;
  })()`);
  assert.equal(clicked, true, `visible dialog has no ${label} button`);
}

async function editGridCell(cdp, value) {
  const changed = await cdp.webEval(`(() => {
    const td = document.querySelector('tbody tr td:nth-child(2)');
    if (!td) return false;
    td.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    td.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0 }));
    td.textContent = ${JSON.stringify(value)};
    td.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
    return true;
  })()`);
  assert.equal(changed, true, 'result grid did not expose an editable value cell');
  await cdp.waitForWebEval(`Boolean([...document.querySelectorAll('[aria-label="Apply"]')].find(x => !x.disabled))`);
}

async function clickGridAction(cdp, label) {
  const clicked = await cdp.webEval(`(() => {
    const button = [...document.querySelectorAll('button,[role="button"]')].find(x => x.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click(); return true;
  })()`);
  assert.equal(clicked, true, `result grid has no enabled ${label} action`);
}

function assertTarget(text, c, context, database = c.database) {
  assert.match(text, /production/i, `${context} omitted the production marker`);
  assert.match(text, new RegExp(escapeRegex(c.name)), `${context} omitted the connection profile`);
  assert.match(text, new RegExp(escapeRegex(`${c.host}:${c.port}`)), `${context} omitted host and port`);
  assert.match(text, new RegExp(escapeRegex(`Database ${database}`)), `${context} omitted the database`);
}

function record(observed, kind, dialog) {
  observed.push({ kind, text: dialog.text, buttons: dialog.buttons });
}

function escapeRegex(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function stopProcessGroup(pid) {
  if (!pid) return;
  try { process.kill(-pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.targets = new Map();
    ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
      }
    };
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = new Cdp(ws);
    await cdp.call('Runtime.enable');
    await cdp.call('Target.setDiscoverTargets', { discover: true });
    return cdp;
  }

  call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`CDP call timed out: ${method}`));
      }, 5_000).unref();
    });
  }

  async mainEval(expression) { return this.eval(expression); }

  async eval(expression, sessionId) {
    const result = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'CDP evaluation failed');
    return result.result?.value;
  }

  async webEval(expression) {
    const { targetInfos } = await this.call('Target.getTargets');
    const candidates = targetInfos.filter(x => x.type === 'iframe' || x.url.startsWith('vscode-webview://'));
    this.lastWebTargets = candidates.map(x => ({ type: x.type, url: x.url, targetId: x.targetId }));
    for (const target of candidates) {
      const { sessionId } = await this.call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      try {
        await this.call('Runtime.enable', {}, sessionId);
        // VS Code's webview wrapper hosts extension HTML in #active-frame.
        // Evaluate against that inner document when present; older workbench
        // builds render directly in the wrapper.
        const wrapped = `(() => { const frame = globalThis.document.querySelector('#active-frame'); const document = frame?.contentDocument || globalThis.document; return (${expression}); })()`;
        const value = await this.eval(wrapped, sessionId);
        if (value !== undefined && value !== null) return value;
      } catch {} finally {
        await this.call('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
    }
    throw new Error(`no matching result webview (${JSON.stringify(this.lastWebTargets)})`);
  }

  async waitForWebEval(expression, timeout = 15_000) {
    return this.wait(async () => {
      try { return (await this.webEval(expression)) || undefined; } catch { return undefined; }
    }, timeout, `result webview condition ${JSON.stringify(this.lastWebTargets || [])}`);
  }

  async waitForWebviewTarget(predicate) {
    return this.waitForWebEval(`(() => { const x = document.getElementById('result-target'); return x && !x.hidden ? x.textContent : null; })()`, 15_000)
      .then(text => { assert.ok(predicate(text), `unexpected result target: ${text}`); return text; });
  }

  async waitForInput() {
    return this.waitForMainEval("!!document.activeElement?.closest('.quick-input-widget')");
  }

  async waitForNoDialog() {
    return this.waitForMainEval('![...document.querySelectorAll(".monaco-dialog,[role=dialog]")].some(el => getComputedStyle(el).display !== "none" && el.innerText)');
  }

  async waitForMainText(text) {
    return this.waitForMainEval(`document.body.innerText.includes(${JSON.stringify(text)})`);
  }

  async waitForMainEval(expression) {
    return this.wait(() => this.mainEval(expression), 20_000, expression);
  }

  async wait(fn, timeout, description) {
    const end = Date.now() + timeout;
    let lastError;
    while (Date.now() < end) {
      try {
        const result = await fn();
        if (result) return result;
      } catch (error) { lastError = error; }
      await delay(100);
    }
    throw new Error(`timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
  }

  async press(key, modifiers = 0) {
    const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
    const vk = key.length === 1 ? key.toUpperCase().charCodeAt(0) : { Enter: 13, Escape: 27, Home: 36, F1: 112, F2: 113 }[key];
    await this.call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await this.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  }

  async close() {
    try { await this.call('Browser.close'); } catch {}
  }
}
