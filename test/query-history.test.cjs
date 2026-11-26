'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { containsCredentialSql, historyBytes, historyCount } = require('../src/query-history.ts');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return {
      url: 'data:text/javascript,' + encodeURIComponent("export const Uri = { joinPath: (base, file) => base + '/' + file };"), shortCircuit: true,
    };
    return nextResolve(specifier, context);
  },
});
const { ResultsView } = require('../src/results.ts');

class Element {
  children = [];
  dataset = {};
  constructor(tag) { this.tag = tag; }
  append(...children) {
    this.children.push(...children);
    for (const child of children) if (child instanceof Element) child.parent = this;
  }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  replaceWith(node) { this.parent.children[this.parent.children.indexOf(this)] = node; node.parent = this.parent; }
  scrollIntoView() {}
  scrollTo() {}
  setAttribute(name, value) { this[name] = value; }
  closest(tag) { return this.tag === tag ? this : this.parent?.closest(tag); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  querySelectorAll(selector) {
    const [outer, inner] = selector.split(' ');
    if (inner) return this.querySelectorAll(outer).flatMap(node => node.querySelectorAll(inner));
    const [tag, className] = selector.split('.');
    return this.children.flatMap(child => {
      if (!(child instanceof Element)) return [];
      const matches = (!tag || child.tag === tag) && (!className || child.classList.contains(className));
      return [...(matches ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  get classList() {
    const names = new Set(this.className?.split(' ').filter(Boolean));
    return {
      contains: name => names.has(name),
      add: name => { names.add(name); this.className = [...names].join(' '); },
      remove: name => { names.delete(name); this.className = [...names].join(' '); },
    };
  }
  get cells() { return this.children; }
  get parentElement() { return this.parent; }
  get cellIndex() { return this.parent.children.indexOf(this); }
  get sectionRowIndex() { return this.parent.children.indexOf(this); }
  get isContentEditable() { return this.contentEditable === 'plaintext-only'; }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  get childElementCount() { return this.children.length; }
}

function resultsView() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const applyMessages = [];
  let activeElement, receive, hostMessage, latest, latestBusy;
  runInNewContext(readFileSync(join(__dirname, '../media/grid.js'), 'utf8'), {
    acquireVsCodeApi: () => ({ postMessage(message) {
      if (message?.type === 'busyAck') hostMessage?.(message);
      if (message?.type === 'apply') applyMessages.push(structuredClone(message));
    } }),
    document: {
      body: node('body'), getElementById: node, querySelector: node, addEventListener() {},
      get activeElement() { return activeElement; },
      createElement(tag) {
        const element = new Element(tag);
        element.focus = () => { activeElement = element; };
        element.blur = () => { activeElement = undefined; element.onblur?.(); };
        return element;
      },
    },
    getSelection: () => ({ selectAllChildren() {} }),
    window: { addEventListener: (_type, listener) => { receive = listener; } },
    ResizeObserver: class { observe() {} },
  });
  const view = new ResultsView('/media');
  const mount = () => view.resolveWebviewView({
    visible: false, onDidDispose() {}, onDidChangeVisibility() {},
    webview: {
      cspSource: 'test', asWebviewUri: path => path,
      onDidReceiveMessage(listener) { hostMessage = listener; },
      postMessage(data) { latest = data; if (data.type === 'busy') latestBusy = data.busy; receive({ data }); },
    },
  });
  mount();
  return {
    view, mount, log: node('output-log'), grid: node('app'), actions: node('result-actions'), applyMessages,
    snapshot() { hostMessage({ type: 'ready' }); return latest.entries; },
    busySnapshot() { hostMessage({ type: 'ready' }); return latestBusy; },
  };
}

test('history and its mounted view evict old entries by count and UTF-8 bytes', () => {
  const { view, log, snapshot } = resultsView();
  const count = historyCount + 10;
  for (let i = 0; i < count; i++) view.addOutput('SELECT 1', '1 row', 0, true);
  assert.equal(log.childElementCount, historyCount);
  assert.equal(log.firstElementChild.dataset.sequence, '11');
  assert.equal(snapshot().length, historyCount);

  view.clearOutput();
  assert.equal(log.childElementCount, 0);
  for (let i = 0; i < 48; i++) view.addOutput(`SELECT '${'é'.repeat(5_000)}'`, 'One result', 0, true);
  const beforeReload = log.children.map(entry => Number(entry.dataset.sequence));
  const retained = snapshot();
  assert.ok(retained.length > 1 && retained.length < 48);
  assert.ok(retained.reduce((bytes, entry) => bytes + Buffer.byteLength(JSON.stringify(entry)), 0) <= historyBytes);
  assert.deepEqual(retained.map(entry => entry.n), beforeReload);
  assert.equal(retained.at(-1).n, count + 48);
  assert.ok(retained.every(entry => entry.sql.endsWith('…')));
});

test('the result grid can stage empty strings separately from NULL and omitted defaults', async () => {
  const { view, grid, actions, applyMessages } = resultsView();
  await view.show([{ id: 1, title: 'Results', fields: ['value', 'note', 'generated'], rows: [[null, 'original', 'computed']], roCols: [false, false, true] }]);
  const button = label => actions.querySelectorAll('button').find(node => node.ariaLabel === label);
  const cell = (row, col) => grid.querySelector('tbody').children[row].cells[col];
  const selectCell = (row, col) => grid.querySelector('table').onmousedown({ target: cell(row, col), detail: 1 });
  const startEdit = () => {
    const table = grid.querySelector('table');
    table.onkeydown({ key: 'F2', target: table, preventDefault() {} });
  };

  assert.equal(button('Set Empty String').disabled, true);
  selectCell(0, 2);
  assert.equal(button('Set Empty String').disabled, true);
  selectCell(0, 0);
  startEdit();
  cell(0, 0).blur();
  assert.equal(cell(0, 0).textContent, 'NULL');
  assert.equal(button('Apply').disabled, true);
  assert.equal(button('Set Empty String').disabled, false);
  button('Set Empty String').onclick();
  assert.equal(cell(0, 0).textContent, '');
  selectCell(0, 1);
  button('Set NULL').onclick();

  button('Add Row').onclick();
  selectCell(1, 1);
  startEdit();
  cell(1, 1).onkeydown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(cell(1, 1).textContent, 'DEFAULT');
  selectCell(1, 0);
  startEdit();
  cell(1, 0).textContent = 'temporary';
  cell(1, 0).oninput();
  const empty = button('Set Empty String');
  let keptEditorOpen = false;
  empty.onmousedown({ preventDefault() { keptEditorOpen = true; } });
  assert.equal(keptEditorOpen, true);
  empty.onclick();
  assert.equal(cell(1, 0).textContent, '');
  button('Apply').onclick();
  assert.deepEqual(applyMessages, [
    { type: 'apply', id: 1, changes: { updates: { 0: { 0: '', 1: null } }, inserts: [{ 0: '' }], deletes: [] } },
  ]);
});

test('a grid cell edit updates only that cell unless the rows are sorted by its column', async () => {
  const { view, grid, actions, applyMessages } = resultsView();
  await view.show([{ id: 1, title: 'Results', fields: ['id', 'note'], rows: [['2', 'b'], ['1', 'a']], roCols: [true, false] }]);
  const button = label => actions.querySelectorAll('button').find(node => node.ariaLabel === label);
  const cell = (row, col) => grid.querySelector('tbody').children[row].cells[col];
  const column = col => grid.querySelector('tbody').children.map(row => row.cells[col].textContent);
  const edit = (row, col, text, sort) => {
    const table = grid.querySelector('table');
    table.onmousedown({ target: cell(row, col), detail: 1 });
    table.onkeydown({ key: 'F2', target: table, preventDefault() {} });
    cell(row, col).textContent = text;
    if (sort === undefined) return cell(row, col).onkeydown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
    // A header click keeps the editor open until it commits the value and renders the new order.
    const header = grid.querySelectorAll('thead button')[sort];
    let kept = false;
    header.onmousedown({ preventDefault() { kept = true; } });
    assert.equal(kept, true);
    header.onclick();
  };
  const table = grid.querySelector('table'), long = 'x'.repeat(41);
  edit(1, 1, long);
  assert.equal(grid.querySelector('table'), table);
  const td = cell(1, 1);
  assert.deepEqual([td.textContent, td.title, td.className, td.contentEditable, td.onblur], [long, long, 'dirty sel', undefined, undefined]);
  assert.deepEqual([button('Apply').disabled, button('Revert').disabled], [false, false]);
  edit(1, 1, 'a'); // back to the original value
  assert.deepEqual([cell(1, 1).textContent, cell(1, 1).className, cell(1, 1).title, button('Apply').disabled], ['a', 'sel', undefined, true]);
  edit(0, 1, 'b'); // unchanged
  edit(1, 1, long);
  assert.equal(grid.querySelector('table'), table);
  edit(0, 1, 'c', 0);
  assert.deepEqual([column(0), column(1)], [['1', '2'], [long, 'c']]);
  // Sorted by the edited column, the whole table renders in the new order.
  edit(1, 1, 'z', 1);
  assert.deepEqual([column(0), column(1)], [['1', '2'], [long, 'z']]);
  const sorted = grid.querySelector('table');
  edit(0, 1, 'zz');
  assert.notEqual(grid.querySelector('table'), sorted);
  assert.deepEqual([column(0), column(1)], [['2', '1'], ['z', 'zz']]);
  button('Apply').onclick();
  assert.deepEqual(applyMessages, [{ type: 'apply', id: 1, changes: { updates: { 0: { 1: 'z' }, 1: { 1: 'zz' } }, inserts: [], deletes: [] } }]);
});

test('history stores redacted SQL and error details before first rendering or view restore', () => {
  const { view, log, snapshot } = resultsView();
  const value = 'fixture-only-value';
  for (const sql of [
    `/*${'x'.repeat(5_000)}*/ ALTER\nROLE example PASSWORD '${value}'`,
    `CREATE /* account */ USER example\nIDENTIFIED WITH auth_plugin AS '${value}'`,
    `SELECT 'postgresql://example:${value}@database'`,
    `SELECT 1;\nCHANGE REPLICATION SOURCE TO SOURCE_PASSWORD='${value}'`,
    `SET GLOBAL wsrep_sst_auth = 'sst:${value}'`,
    `UPDATE mysql.user SET authentication_string = '${value}' WHERE User = 'app'`,
    `SET PERSIST authentication_ldap_sasl_bind_root_pwd = '${value}'`,
  ]) view.addOutput(sql, `DB error quoted ${value}`, 0, false);
  view.addOutput('SELECT 1', `DB error quoted ${value}`, 0, false, undefined, true);
  assert.ok(log.children.every(entry => !entry.title.includes(value)));
  assert.ok(snapshot().every(entry => entry.sql.includes('hidden') && entry.message.includes('hidden')));
  view.addOutput('SELECT 1', 'One result', 0, true);
  assert.equal(snapshot().at(-1).sql, 'SELECT 1');
});

test('credential classification recognizes camelCase key names', () => {
  for (const sql of [
    "UPDATE app_settings SET apiKey = 'fixture-only-value'",
    "UPDATE app_settings SET accessKey = 'fixture-only-value'",
    "UPDATE app_settings SET privateKey = 'fixture-only-value'",
  ]) assert.equal(containsCredentialSql(sql), true, sql);
});

test('result busy state is retained for a later webview mount and released', () => {
  const { view, mount, busySnapshot } = resultsView();
  view.setBusy(true);
  mount();
  assert.equal(busySnapshot(), true);
  view.setBusy(false);
  assert.equal(busySnapshot(), false);
});

test('a visible editable grid must acknowledge its edits before a result can be replaced', async () => {
  const view = new ResultsView('/media');
  let visible = false, deliver = false, receive;
  view.resolveWebviewView({
    get visible() { return visible; }, onDidDispose() {}, onDidChangeVisibility() {},
    webview: {
      cspSource: 'test', asWebviewUri: path => path,
      onDidReceiveMessage(listener) { receive = listener; },
      async postMessage(message) {
        if (deliver && message.request) receive({ type: 'busyAck', request: message.request, dirty: true });
        return deliver;
      },
    },
  });
  await view.show([{ id: 1 }]);
  visible = true;
  await assert.rejects(view.setBusy(true), /did not confirm its pending edits/);
  await view.setBusy(false);
  deliver = true;
  assert.equal(await view.setBusy(true), true);
  await view.setBusy(false);
  view.freeze(0, { id: 2, readOnly: 'Connection changed' });
  assert.equal(await view.setBusy(true), true);
  await view.setBusy(false);
});
