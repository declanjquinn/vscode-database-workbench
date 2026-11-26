import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { containsCredentialSql, historyBytes, historyCount, historyText } from './query-history.ts';

/** One result tab as the webview sees it. Cells are display text; null is SQL NULL. */
export interface GridSet {
  /** Unique per result, so a message from the webview cannot reach a result that replaced the one it was about. */
  id: number;
  title: string;
  targetLabel: string;
  fields: string[];
  rows: (string | null)[][];
  /** Why the grid cannot be edited; undefined when it can. */
  readOnly?: string;
  /** This read-only result may still contain edits from before its session ended. */
  frozen?: boolean;
  deleteDisabled?: string;
  truncation?: string;
  /** Columns that cannot be edited (binary data). */
  roCols: boolean[];
}

interface OutputEntry { n: number; time: string; sql: string; message: string; durationMs: number; fetchMs?: number; ok: boolean }

/** The Query Results and Query History share one webview in the bottom panel. */
export class ResultsView implements vscode.WebviewViewProvider {
  private media: vscode.Uri;
  private view?: vscode.WebviewView;
  private queryEditorVisible = false;
  private sets: GridSet[] | undefined;
  private busy = false;
  private busyRequest = 0;
  private busyAck?: { request: number; resolve: (dirty?: boolean) => void; timer: ReturnType<typeof setTimeout> };
  private output: { entry: OutputEntry; bytes: number }[] = [];
  private outputBytes = 0;
  private outputSequence = 0;
  onMessage: (m: any) => void = () => {};
  constructor(media: vscode.Uri) { this.media = media; }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const w = view.webview, nonce = randomBytes(16).toString('hex');
    const uri = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(this.media, f));
    w.options = { enableScripts: true, localResourceRoots: [this.media] };
    w.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${w.cspSource}; style-src ${w.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${uri('grid.css')}"><title>Query Results</title></head>
<body>
<section class="results" aria-labelledby="results-title">
  <header class="section-header">
    <h2 id="results-title">Query Results</h2>
    <button id="refresh-result" type="button" aria-label="Refresh Query Results" title="Rerun the original query for this result" disabled><span class="codicon" aria-hidden="true">&#xeb37;</span></button>
  </header>
  <div class="section-body">
    <div id="result-target" hidden></div>
    <div id="result-toolbar" hidden>
      <div id="result-actions" class="actions" role="group" aria-label="Query result actions"></div>
      <span id="result-count" role="status"></span>
    </div>
    <div id="app"></div>
  </div>
</section>
<section id="query-history" class="output" aria-labelledby="output-title">
  <div id="history-sash" role="separator" aria-label="Query History height" aria-orientation="horizontal" aria-controls="query-history" tabindex="0"></div>
  <header class="section-header">
    <h2 id="output-title">Query History</h2>
    <button id="clear-output" type="button" aria-label="Clear Query History" title="Clear Query History"><span class="codicon" aria-hidden="true">&#xeabf;</span></button>
  </header>
  <div class="section-body">
    <div id="output-scroll" tabindex="0" role="region" aria-label="Query history entries" hidden>
      <div class="output-line output-columns" aria-hidden="true">
        <span>Time</span><span>Statement</span><span>Message</span>
        <div class="output-timing"><span>Duration</span><span>Fetch</span></div>
      </div>
      <ol id="output-log"></ol>
    </div>
  </div>
</section>
<script nonce="${nonce}" src="${uri('grid.js')}"></script></body></html>`;
    w.onDidReceiveMessage(m => {
      if (this.view !== view) return;
      if (m?.type === 'ready') {
        w.postMessage({ type: 'busy', busy: this.busy, request: this.busyAck?.request });
        if (this.sets) w.postMessage({ type: 'sets', sets: this.sets });
        w.postMessage({ type: 'output', entries: this.output.map(item => item.entry) });
      } else if (m?.type === 'busyAck' && Number.isSafeInteger(m.request)) {
        const ack = this.busyAck;
        if (ack && ack.request === m.request && typeof m.dirty === 'boolean') {
          clearTimeout(ack.timer);
          this.busyAck = undefined;
          ack.resolve(m.dirty);
        }
      } else if (m?.type === 'clearOutput') this.clearOutput();
      else this.onMessage(m);
    });
    view.onDidDispose(() => {
      if (this.view !== view) return;
      this.view = undefined;
      const ack = this.busyAck;
      if (ack) {
        clearTimeout(ack.timer);
        this.busyAck = undefined;
        ack.resolve(undefined);
      }
    });
    view.onDidChangeVisibility(() => this.hideIfNoQuery());
    return this.hideIfNoQuery();
  }

  async setQueryEditorVisible(visible: boolean) {
    if (this.queryEditorVisible === visible) return;
    this.queryEditorVisible = visible;
    if (visible) await this.reveal();
    else await this.hideIfNoQuery();
  }

  private hideIfNoQuery() {
    if (!this.queryEditorVisible && this.view?.visible) {
      // Keeping the view mounted preserves pending grid edits.
      return vscode.commands.executeCommand<void>('workbench.action.closePanel');
    }
  }

  private reveal() {
    if (this.view) this.view.show(true);
    else return vscode.commands.executeCommand('dbClient.results.focus', { preserveFocus: true });
  }

  /** Replace all result tabs and reveal them while a query editor is visible. */
  async show(sets: GridSet[]) {
    this.sets = sets;
    const reveal = this.queryEditorVisible ? this.reveal() : undefined;
    this.view?.webview.postMessage({ type: 'sets', sets });
    await reveal;
  }
  /** Replace one tab, e.g. after its edits were applied. */
  replace(index: number, set: GridSet) {
    if (!this.sets) return;
    this.sets[index] = set;
    this.view?.webview.postMessage({ type: 'set', index, set });
  }
  /** Freeze one result without clearing the webview's pending edits. */
  freeze(index: number, set: GridSet) {
    if (!this.sets) return;
    set.frozen = true;
    this.sets[index] = set;
    this.view?.webview.postMessage({ type: 'freeze', index, set });
  }

  updateTarget(set: GridSet, label: string) {
    if (set.targetLabel === label) return;
    set.targetLabel = label;
    this.view?.webview.postMessage({ type: 'target', id: set.id, label });
  }

  refreshDone() {
    this.view?.webview.postMessage({ type: 'refreshDone' });
  }
  setBusy(busy: boolean): Promise<boolean | undefined> {
    this.busy = busy;
    if (!busy) {
      const ack = this.busyAck;
      if (ack) {
        clearTimeout(ack.timer);
        this.busyAck = undefined;
        ack.resolve(undefined);
      }
      this.view?.webview.postMessage({ type: 'busy', busy });
      return Promise.resolve(undefined);
    }
    const view = this.view;
    if (!view) return Promise.resolve(undefined);
    if (!this.sets?.some(set => !set.readOnly || set.frozen)) {
      void view.webview.postMessage({ type: 'busy', busy });
      return Promise.resolve(undefined);
    }
    const request = ++this.busyRequest;
    return new Promise<boolean | undefined>((resolve, reject) => {
      const unavailable = () => {
        if (this.busyAck?.request !== request) return;
        clearTimeout(timer);
        this.busyAck = undefined;
        if (view.visible) reject(new Error('The result grid did not confirm its pending edits. Retry once it responds.'));
        else resolve(undefined);
      };
      const timer = setTimeout(unavailable, 2_000);
      this.busyAck = { request, resolve, timer };
      void view.webview.postMessage({ type: 'busy', busy, request }).then(delivered => {
        if (!delivered) unavailable();
      }, unavailable);
    });
  }

  addOutput(sql: string, message: string, durationMs: number, ok: boolean, fetchMs?: number, sensitive = false) {
    if (sensitive || containsCredentialSql(sql) || containsCredentialSql(message)) {
      sql = 'Credential-related SQL hidden';
      message = ok ? 'Succeeded. Details hidden.' : 'Failed. Details hidden.';
    }
    sql = historyText(sql);
    message = historyText(message);
    const entry = { n: ++this.outputSequence, time: new Date().toLocaleTimeString([], { hour12: false }), sql, message, durationMs, fetchMs, ok };
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    this.output.push({ entry, bytes });
    this.outputBytes += bytes;
    while (this.output.length > historyCount || this.outputBytes > historyBytes) this.outputBytes -= this.output.shift()!.bytes;
    this.view?.webview.postMessage({ type: 'output', entries: [entry], append: true, oldest: this.output[0].entry.n });
  }
  clearOutput() {
    this.output = [];
    this.outputBytes = 0;
    this.view?.webview.postMessage({ type: 'output', entries: [] });
  }
}
