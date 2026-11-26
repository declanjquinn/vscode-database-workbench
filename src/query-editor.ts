import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { ConnConfig } from './drivers.ts';
import type { TableReference } from './column-completion.ts';

export const queryEditorId = 'dbClient.queryEditor';
export const rowLimits = [0, 10, 50, 100, 200, 300, 400, 500, 1000, 2000, 5000, 10000, 50000];
export const rowLimitLabel = (rows: number) => rows ? `Show up to ${rows.toLocaleString('en-US')} rows` : 'No limit';

export interface QueryText {
  text: string;
  version: number;
  start: number;
  end: number;
  cursor: number;
}

interface QueryActions {
  run: (currentOnly: boolean, document: vscode.TextDocument, selection: QueryText) => Promise<void>;
  buildSelect: (document: vscode.TextDocument) => Promise<string | undefined>;
  columns: (document: vscode.TextDocument, ref: TableReference) => Promise<string[]>;
  tables: (document: vscode.TextDocument, schema?: string) => Promise<string[]>;
  stop: () => Promise<void> | undefined;
  rowLimit: (document: vscode.TextDocument) => number;
  setRowLimit: (rows: number, document: vscode.TextDocument) => Promise<void>;
  completionTarget: (document: vscode.TextDocument) => { dialect: ConnConfig['engine']; targetKey: string };
  beginSave: (document: vscode.TextDocument) => {
    expected?: GeneratedSave;
    finish: (destination?: vscode.Uri) => Promise<void>;
  };
  activeChanged: () => void;
  fail: (error: unknown) => void;
}

type GeneratedSave = { uri: vscode.Uri; text: string };
const editorText = (doc: vscode.TextDocument) => doc.getText().replace(/\r\n/g, '\n');
const crlfOffset = (text: string, offset: number) => offset + (text.slice(0, offset).match(/\n/g)?.length ?? 0);

/** The span of `previous` that `text` replaces to make `next`. It never splits a surrogate pair: VS Code widens such a
 * range to the whole character but inserts only the half given, corrupting the text. */
export function changedSpan(previous: string, next: string) {
  let start = 0;
  let end = previous.length;
  let nextEnd = next.length;
  while (start < end && start < nextEnd && previous[start] === next[start]) start++;
  if (/[\uD800-\uDBFF]/.test(previous[start - 1] ?? '')) start--;
  while (end > start && nextEnd > start && previous[end - 1] === next[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  if (/[\uDC00-\uDFFF]/.test(previous[end] ?? '')) {
    end++;
    nextEnd++;
  }
  return { start, end, text: next.slice(start, nextEnd) };
}

async function updateDocument(doc: vscode.TextDocument, previous: string, next: string) {
  if (previous === next) return true;
  const { start, end, text } = changedSpan(previous, next);
  const position = (offset: number) => doc.positionAt(doc.eol === vscode.EndOfLine.CRLF
    ? crlfOffset(previous, offset)
    : offset);
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(position(start), position(end)), text);
  return vscode.workspace.applyEdit(edit);
}

async function saveDocument(doc: vscode.TextDocument, expected?: GeneratedSave) {
  if (!expected) return vscode.workspace.save(doc.uri);
  const key = expected.uri.toString();
  let destination: vscode.Uri | undefined;
  let sourceFinished = false;
  const startedDirty = doc.isDirty;
  let resolveSave!: (uri: vscode.Uri) => void;
  const observed = new Promise<vscode.Uri>(resolve => { resolveSave = resolve; });
  const finish = () => { if (sourceFinished && destination) resolveSave(destination); };
  const observers = [
    vscode.workspace.onDidSaveTextDocument(saved => {
      if (saved.uri.toString() !== key || editorText(saved) !== expected.text) return;
      destination = saved.uri;
      finish();
    }),
    vscode.workspace.onDidCloseTextDocument(closed => {
      if (closed !== doc) return;
      sourceFinished = true;
      finish();
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document !== doc || !startedDirty || doc.isDirty) return;
      sourceFinished = true;
      finish();
    }),
  ];
  const timeout = new AbortController();
  try {
    const saved = await vscode.workspace.save(doc.uri);
    if (saved) return saved;
    // VS Code can finish replacing the generated untitled editor after its save call returns.
    return await Promise.race([observed, wait(1000, undefined, { signal: timeout.signal })]);
  } finally {
    for (const observer of observers) observer.dispose();
    timeout.abort();
  }
}

export class QueryEditor implements vscode.CustomTextEditorProvider {
  private readonly panels = new Map<vscode.WebviewPanel, vscode.TextDocument>();
  private readonly editing = new WeakSet<vscode.TextDocument>();
  private running = false;

  private readonly extensionUri: vscode.Uri;
  private readonly actions: QueryActions;

  constructor(extensionUri: vscode.Uri, actions: QueryActions) {
    this.extensionUri = extensionUri;
    this.actions = actions;
  }

  private get activePanel() {
    return [...this.panels.keys()].find(panel => panel.active);
  }

  get activeDocument() {
    const panel = this.activePanel;
    return panel && this.panels.get(panel);
  }

  runActive(currentOnly: boolean) {
    return this.activePanel?.webview.postMessage({ type: 'action', action: currentOnly ? 'executeCurrent' : 'execute' });
  }

  buildActive() {
    return this.activePanel?.webview.postMessage({ type: 'action', action: 'buildSelect' });
  }

  saveAsActive() {
    return this.activePanel?.webview.postMessage({ type: 'action', action: 'saveAs' });
  }

  setRunning(running: boolean) {
    this.running = running;
    for (const panel of this.panels.keys()) void panel.webview.postMessage({ type: 'running', running });
  }

  private rowLimitMessage(doc: vscode.TextDocument) {
    const value = this.actions.rowLimit(doc);
    return { type: 'rowLimit', value, label: rowLimitLabel(value) };
  }

  syncRowLimit(document?: vscode.TextDocument) {
    for (const [panel, doc] of this.panels) {
      if (!document || document === doc) void panel.webview.postMessage(this.rowLimitMessage(doc));
    }
  }

  syncCompletionTarget() {
    for (const [panel, doc] of this.panels) {
      void panel.webview.postMessage({ type: 'completionTarget', ...this.actions.completionTarget(doc) });
    }
  }

  private async save(doc: vscode.TextDocument, panel: vscode.WebviewPanel, saveAs: boolean) {
    const viewColumn = panel.viewColumn;
    const tabs = () => vscode.window.tabGroups.all.find(group => group.viewColumn === viewColumn)?.tabs ?? [];
    const nativeFiles = tabs().flatMap(tab => tab.input instanceof vscode.TabInputText ? [tab.input.uri.toString()] : []);
    const wasActive = panel.active;
    const { expected, finish } = this.actions.beginSave(doc);
    let saved: vscode.Uri | undefined;
    try { saved = await (saveAs ? vscode.workspace.saveAs(doc.uri) : saveDocument(doc, expected)); }
    finally { await finish(saved); }
    if (!saved || saved.toString() === doc.uri.toString() || !saved.path.toLowerCase().endsWith('.sql')) return;

    const key = saved.toString();
    if (tabs().some(tab => tab.input instanceof vscode.TabInputCustom
      && tab.input.viewType === queryEditorId && tab.input.uri.toString() === key && (tab.isActive || !wasActive))) return;

    // VS Code can resolve a saved untitled query with the default text editor.
    const replacement = tabs().find(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key);
    await vscode.commands.executeCommand('vscode.openWith', saved, queryEditorId, { viewColumn, preview: false, preserveFocus: !wasActive });
    if (replacement && !replacement.isDirty && !nativeFiles.includes(key)) await vscode.window.tabGroups.close(replacement, true);
  }

  resolveCustomTextEditor(doc: vscode.TextDocument, panel: vscode.WebviewPanel) {
    this.panels.set(panel, doc);
    const webview = panel.webview;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const nonce = randomBytes(16).toString('hex');
    webview.options = { enableScripts: true, localResourceRoots: [media, dist] };
    const stylesheet = webview.asWebviewUri(vscode.Uri.joinPath(media, 'query-editor.css'));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'query-editor.js'));

    const postState = () => webview.postMessage({
      type: 'state', text: editorText(doc), version: doc.version,
      running: this.running, ...this.actions.completionTarget(doc),
    });
    const postCursorWidth = () => webview.postMessage({
      type: 'cursorWidth', value: vscode.workspace.getConfiguration('editor', doc).get<number>('cursorWidth', 0),
    });
    const settings = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('editor.cursorWidth', doc)) void postCursorWidth();
    });
    let pendingText: string | undefined;
    const changes = vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document === doc && event.contentChanges.length && pendingText !== editorText(doc)) void postState();
    });
    const messages = webview.onDidReceiveMessage(async message => {
      if (!message || doc.isClosed) return;
      try {
        switch (message.type) {
          case 'columns': {
            const { id, table, schema } = message;
            if (!Number.isSafeInteger(id) || typeof table !== 'string' || !table ||
                (schema !== undefined && typeof schema !== 'string')) break;
            const names = await this.actions.columns(doc, { table, schema }).catch(() => []);
            if (this.panels.has(panel)) await webview.postMessage({ type: 'names', id, names });
            break;
          }
          case 'tables': {
            const { id, schema } = message;
            if (!Number.isSafeInteger(id) || (schema !== undefined && typeof schema !== 'string')) break;
            const names = await this.actions.tables(doc, schema).catch(() => []);
            if (this.panels.has(panel)) await webview.postMessage({ type: 'names', id, names });
            break;
          }
          case 'ready':
            await postCursorWidth();
            await postState();
            await webview.postMessage(this.rowLimitMessage(doc));
            break;
          case 'setRowLimit':
            try {
              if (rowLimits.includes(message.value)) await this.actions.setRowLimit(message.value, doc);
            } finally {
              await webview.postMessage(this.rowLimitMessage(doc));
            }
            break;
          case 'edit': {
            const { id, version, text } = message;
            if (!Number.isInteger(id) || !Number.isInteger(version) || typeof text !== 'string') break;
            let accepted = false;
            if (version === doc.version && !this.editing.has(doc)) {
              this.editing.add(doc);
              pendingText = text;
              try {
                accepted = await updateDocument(doc, editorText(doc), text) && editorText(doc) === text;
              } catch (error) {
                this.actions.fail(error);
              } finally {
                this.editing.delete(doc);
                pendingText = undefined;
              }
            }
            await webview.postMessage({ type: 'editResult', id, accepted, version: doc.version, text: editorText(doc) });
            break;
          }
          case 'run': {
            const { currentOnly, version, start, end, cursor } = message;
            if (typeof currentOnly !== 'boolean' || !Number.isSafeInteger(version)) break;
            if (version !== doc.version || this.editing.has(doc)) {
              void postState();
              throw new Error('The SQL document changed. Run the statement again from the current editor.');
            }
            const text = editorText(doc);
            if (![start, end, cursor].every(offset => Number.isInteger(offset) && offset >= 0 && offset <= text.length)
              || start > end || (cursor !== start && cursor !== end)) break;
            const selection = doc.eol === vscode.EndOfLine.CRLF ? {
              text: doc.getText(), version,
              start: crlfOffset(text, start), end: crlfOffset(text, end), cursor: crlfOffset(text, cursor),
            } : { text, version, start, end, cursor };
            await this.actions.run(currentOnly, doc, selection);
            break;
          }
          case 'stop':
            await this.actions.stop();
            break;
          case 'buildSelect': {
            let sql: string | undefined;
            try {
              sql = await this.actions.buildSelect(doc);
            } finally {
              if (!doc.isClosed && this.panels.has(panel)) await webview.postMessage({ type: 'buildSelectResult', sql });
            }
            break;
          }
          case 'save':
          case 'saveAs':
            await this.save(doc, panel, message.type === 'saveAs');
            break;
        }
      } catch (error) {
        this.actions.fail(error);
      }
    });
    const viewState = panel.onDidChangeViewState(() => this.actions.activeChanged());
    panel.onDidDispose(() => {
      this.panels.delete(panel);
      viewState.dispose();
      changes.dispose();
      settings.dispose();
      messages.dispose();
      this.actions.activeChanged();
    });

    webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${webview.cspSource}; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${stylesheet}"><title>SQL Query Editor</title></head>
<body data-nonce="${nonce}">
<header class="query-toolbar" aria-label="SQL tools">
  <div class="query-run-actions" role="group" aria-label="Query execution">
    <button id="execute-current" type="button" disabled aria-label="Run Statement" title="Run Statement (Ctrl/Cmd+Enter)">
      <span class="codicon" aria-hidden="true">&#xeb2c;</span>
    </button>
    <button id="execute" type="button" disabled aria-label="Run Selection or All" title="Run Selection or All (Ctrl/Cmd+Shift+Enter)">
      <span class="codicon" aria-hidden="true">&#xeb9e;</span>
    </button>
    <button id="stop" type="button" disabled aria-label="Stop Query" title="Stop Query">
      <span class="codicon" aria-hidden="true">&#xead7;</span>
    </button>
  </div>
  <button id="build-select" type="button" disabled aria-label="Build SELECT" title="Build SELECT">
    <span class="codicon" aria-hidden="true">&#xebb7;</span>
  </button>
  <vscode-single-select id="row-limit" class="query-limit" disabled aria-label="Result limit" title="Default row limit for SELECT queries">
    <vscode-option value="" selected data-placeholder>Result limit</vscode-option>
    ${rowLimits.map(rows => `<vscode-option value="${rows}">${rowLimitLabel(rows)}</vscode-option>`).join('')}
  </vscode-single-select>
</header>
<div id="query-conflict" hidden role="group" aria-label="Resolve conflicting SQL edits">
  <span role="status">The SQL document changed while you were editing.</span>
  <button id="use-updated" type="button">Use Updated SQL</button>
  <button id="keep-draft" type="button">Keep My Draft</button>
</div>
<div id="query-editor"></div>
<script nonce="${nonce}" src="${script}"></script></body></html>`;
    this.actions.activeChanged();
  }
}
