// Database content in the result grid and action output is rendered as plain text.
const vscode = acquireVsCodeApi();
const app = document.getElementById('app');
const resultToolbar = document.getElementById('result-toolbar');
const resultTarget = document.getElementById('result-target');
const resultCount = document.getElementById('result-count');
const resultActions = document.getElementById('result-actions');
const refreshResult = document.getElementById('refresh-result');
const resultsSection = document.querySelector('.results');
const historySection = document.getElementById('query-history');
const historySash = document.getElementById('history-sash');
const outputLog = document.getElementById('output-log');
const outputScroll = document.getElementById('output-scroll');
document.getElementById('clear-output').onclick = () => vscode.postMessage({ type: 'clearOutput' });

let sets;           // result tabs from the extension, undefined before the first run
let pend = [];      // per tab: { edits: {row: {col: value}}, inserts: [{col: value}], deletes: Set<row> }
let sorts = [];     // active sort per result tab
let cur = 0;        // active tab
let sel = null;     // selected cell [row, col]; rows past the result are pending inserts
let rowElements = []; // indexed by original row ID, regardless of display order
let wasDirty = false;
let editingDirty = false;
let refreshing = false;
let busy = false;

const fresh = () => ({ edits: {}, inserts: [], deletes: new Set() });
const isDirty = p => Object.keys(p.edits).length > 0 || p.inserts.length > 0 || p.deletes.size > 0;
const currentDirty = () => editingDirty || pend.some(isDirty);

function setRefreshing(value) {
  refreshing = value;
  updateBusyUi();
}

function updateBusyUi() {
  const disabled = refreshing || busy;
  refreshResult.ariaDisabled = String(disabled);
  refreshResult.disabled = !sets?.[cur] || disabled;
  app.inert = resultActions.inert = disabled;
}

function setBusy(value, request) {
  busy = value;
  // Commit an in-progress cell before locking the grid, including when a query was
  // started from another VS Code surface while this webview still had focus.
  if (busy && document.activeElement?.isContentEditable) document.activeElement.blur();
  updateBusyUi();
  if (busy && Number.isSafeInteger(request)) {
    vscode.postMessage({ type: 'busyAck', request, dirty: currentDirty() });
  }
}

refreshResult.onclick = () => {
  if (!sets?.[cur] || refreshing || busy) return;
  if (document.activeElement?.isContentEditable) document.activeElement.blur();
  setRefreshing(true);
  vscode.postMessage({ type: 'refresh', id: sets[cur].id, dirty: isDirty(pend[cur]) });
};

function historyBounds() {
  const min = Math.ceil(parseFloat(getComputedStyle(historySection).minHeight));
  const max = Math.floor(document.body.clientHeight - parseFloat(getComputedStyle(resultsSection).minHeight));
  return { min, max: Math.max(min, max) };
}

function resizeHistory(height, { min, max }) {
  historySection.style.setProperty('--history-height', `${Math.max(min, Math.min(max, height))}px`);
}

const historySizeObserver = new ResizeObserver(() => {
  const { min, max } = historyBounds();
  historySash.ariaValueMin = String(min);
  historySash.ariaValueMax = String(max);
  historySash.ariaValueNow = String(historySection.offsetHeight);
});
historySizeObserver.observe(document.body);
historySizeObserver.observe(historySection);

let historyDrag;
historySash.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  historySash.setPointerCapture(event.pointerId);
  historyDrag = { id: event.pointerId, y: event.clientY, height: historySection.offsetHeight, bounds: historyBounds() };
};
historySash.onpointermove = event => {
  if (historyDrag?.id === event.pointerId) resizeHistory(historyDrag.height + historyDrag.y - event.clientY, historyDrag.bounds);
};
historySash.onlostpointercapture = event => {
  if (historyDrag?.id === event.pointerId) historyDrag = undefined;
};
historySash.onkeydown = event => {
  const { min, max } = historyBounds();
  const height = historySection.offsetHeight;
  const next = { ArrowUp: height + 16, ArrowDown: height - 16, Home: min, End: max }[event.key];
  if (typeof next !== 'number') return;
  event.preventDefault();
  resizeHistory(next, { min, max });
};

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

// undefined = a new row's cell that was never filled in (left out of the INSERT)
function value(r, c) {
  const s = sets[cur], p = pend[cur], n = s.rows.length;
  if (r >= n) return p.inserts[r - n][c];
  const e = p.edits[r];
  return e && c in e ? e[c] : s.rows[r][c];
}

const textOrder = new Intl.Collator();
// VS Code runs its own Undo, Redo and Save for these keys when a webview lets them through, on the active query document.
const hostEditKey = e => (e.ctrlKey || e.metaKey) && /^[syz]$/i.test(/^[a-z]$/i.test(e.key) ? e.key : e.code.slice(3));
document.addEventListener('keydown', e => { if (hostEditKey(e)) { e.preventDefault(); e.stopPropagation(); } });

const decimalPattern = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

// Keep database integer and decimal precision by comparing significant digits as text.
function decimalKey(text) {
  const match = decimalPattern.exec(text);
  if (!match || !(match[2] || match[3])) return null;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const digits = whole + fraction;
  const first = digits.search(/[1-9]/);
  if (first === -1) return { sign: 0, magnitude: 0, digits: '' };
  const magnitude = whole.length - first + Number(exponent);
  if (!Number.isSafeInteger(magnitude)) return null;
  let end = digits.length; // A loop: /0+$/ backtracks quadratically on a long run of zeros before another digit.
  while (end > first && digits[end - 1] === '0') end--;
  return { sign: sign === '-' ? -1 : 1, magnitude, digits: digits.slice(first, end) };
}

function compareDecimals(a, b) {
  if (a.sign !== b.sign) return a.sign - b.sign;
  if (a.magnitude !== b.magnitude) return a.sign * (a.magnitude - b.magnitude);
  if (a.digits === b.digits) return 0;
  return a.digits < b.digits ? -a.sign : a.sign;
}

function orderedRows(count, sort) {
  const rows = Array.from({ length: count }, (_, r) => r);
  if (!sort) return rows;
  const values = rows.map(r => value(r, sort.column));
  const numbers = values.map(v => v === null ? null : decimalKey(v));
  const numeric = numbers.every((key, r) => key !== null || values[r] === null);
  return rows.sort((a, b) => {
    const left = values[a], right = values[b];
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    const comparison = numeric ? compareDecimals(numbers[a], numbers[b]) : textOrder.compare(left, right);
    return sort.direction * comparison;
  });
}

function setValue(r, c, v) {
  const s = sets[cur], p = pend[cur], n = s.rows.length;
  if (r >= n) p.inserts[r - n][c] = v;
  else if (v === s.rows[r][c]) {
    if (p.edits[r]) delete p.edits[r][c];
    if (p.edits[r] && !Object.keys(p.edits[r]).length) delete p.edits[r];
  } else (p.edits[r] ??= {})[c] = v;
  update(r, c);
}

// An edit changes one cell and what depends on dirtiness; sorted by its column, the rows can move, so render them all.
function update(r, c) {
  const td = cellAt([r, c]);
  if (!td || sorts[cur]?.column === c) return render();
  td.replaceWith(cell(r, c));
  for (const b of resultActions.querySelectorAll('button.needs-dirty')) b.disabled = !isDirty(pend[cur]);
  select(sel);
  tellDirty();
}

function cell(r, c) {
  const v = value(r, c), td = el('td'), edits = pend[cur].edits[r];
  if (v == null) { td.className = 'null'; td.textContent = v === null ? 'NULL' : 'DEFAULT'; }
  else { td.textContent = v; if (v.length > 40) td.title = v.slice(0, 2000); }
  if (r < sets[cur].rows.length && edits && c in edits) td.classList.add('dirty');
  return td;
}

function tellDirty() {
  const d = currentDirty();
  if (d !== wasDirty) vscode.postMessage({ type: 'dirty', value: (wasDirty = d) });
}

const cellAt = rc => rc && rowElements[rc[0]]?.cells[rc[1]];

function select(rc) {
  cellAt(sel)?.classList.remove('sel');
  sel = rc;
  const td = cellAt(sel);
  td?.classList.add('sel');
  td?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const s = sets?.[cur];
  for (const b of resultActions.querySelectorAll('button.needs-cell')) {
    b.disabled = !td
      || (b.classList.contains('delete-row') && !!s.deleteDisabled && sel[0] < s.rows.length)
      || (b.classList.contains('set-empty') && (s.roCols[sel[1]] || pend[cur].deletes.has(sel[0])));
  }
}

function startEdit() {
  const s = sets[cur], p = pend[cur], td = cellAt(sel);
  if (!td || s.readOnly || s.roCols[sel[1]] || p.deletes.has(sel[0])) return;
  const [r, c] = sel, before = value(r, c) ?? '';
  let done = false;
  editingDirty = false;
  // shortcut: single-line editor. Add a multi-line editor when long text needs editing in place.
  const finish = save => {
    if (done) return;
    done = true;
    editingDirty = false;
    // A new result can replace this one mid-edit (its render blurs the cell): never move the typed value onto it.
    if (sets?.[cur] !== s) return;
    const v = td.textContent;
    if (save && v !== before) setValue(r, c, v); else update(r, c);
    app.querySelector('table')?.focus();
  };
  td.classList.remove('null');
  td.textContent = before;
  td.contentEditable = 'plaintext-only';
  td.focus();
  getSelection().selectAllChildren(td);
  td.oninput = () => {
    editingDirty = td.textContent !== before;
    tellDirty();
  };
  td.onblur = () => finish(true);
  td.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  };
}

function render() {
  const s = sets?.[cur];
  resultTarget.hidden = !s;
  resultTarget.textContent = s?.targetLabel ?? '';
  rowElements = [];
  resultToolbar.hidden = !s;
  refreshResult.disabled = !s || refreshing || busy;
  if (!s) {
    resultActions.replaceChildren();
    resultCount.textContent = '';
    const textContent = sets ? 'No records returned.' : '';
    app.replaceChildren(el('p', { className: 'empty', textContent }));
    return;
  }
  const p = pend[cur], n = s.rows.length, total = n + p.inserts.length;
  const btn = (text, title, onclick, props = {}) => el('button', { type: 'button', textContent: text, title, onclick, ...props });
  const action = (label, glyph, title, onclick, props) => {
    const button = btn('', title, onclick, { ariaLabel: label, ...props });
    button.append(el('span', { className: 'codicon', textContent: glyph, ariaHidden: 'true' }));
    return button;
  };

  const exportCsv = action('Export', '\uebac', 'Export to CSV', () => vscode.postMessage({ type: 'export', id: s.id }));
  if (s.readOnly) resultActions.replaceChildren(exportCsv, el('span', { className: 'ro', textContent: s.readOnly, title: s.readOnly }));
  else resultActions.replaceChildren(
    action('Add Row', '\uea60', 'Add Row', () => { p.inserts.push({}); render(); select([total, 0]); }),
    action('Set NULL', '\ueabd', 'Set the selected cell to NULL', () => { if (!s.roCols[sel[1]]) setValue(sel[0], sel[1], null); }, { className: 'needs-cell' }),
    btn("''", 'Set the selected cell to an empty string', () => {
      if (document.activeElement?.isContentEditable) document.activeElement.blur();
      setValue(sel[0], sel[1], '');
      app.querySelector('table')?.focus();
    }, {
      ariaLabel: 'Set Empty String', className: 'needs-cell set-empty',
      onmousedown: e => { if (document.activeElement?.isContentEditable) e.preventDefault(); },
    }),
    action('Delete Row', '\uea81', s.deleteDisabled ?? 'Mark the selected row for deletion (click again to undo)', () => {
      const r = sel[0];
      if (r >= n) { p.inserts.splice(r - n, 1); sel = null; }
      else if (s.deleteDisabled) return;
      else if (!p.deletes.delete(r)) p.deletes.add(r);
      render();
    }, { className: 'needs-cell delete-row' }),
    exportCsv,
    el('div', { className: 'commit-actions' },
      action('Apply', '\ueab2', 'Apply changes to the database', () => {
        if (busy || refreshing) return;
        if (document.activeElement?.isContentEditable) document.activeElement.blur();
        setBusy(true);
        vscode.postMessage({ type: 'apply', id: s.id, changes: { updates: p.edits, inserts: p.inserts, deletes: [...p.deletes] } });
      }, { className: 'needs-dirty', disabled: !isDirty(p) }),
      action('Revert', '\ueae2', 'Discard the pending changes', () => { pend[cur] = fresh(); render(); }, { className: 'needs-dirty', disabled: !isDirty(p) }),
    ),
    ...(s.deleteDisabled ? [el('span', { className: 'ro', textContent: s.deleteDisabled })] : []),
  );
  const count = `${n} ${n === 1 ? 'row' : 'rows'}` + (s.truncation ? ` · ${s.truncation}` : '');
  if (resultCount.textContent !== count) resultCount.textContent = count;

  const sort = sorts[cur];
  const head = el('tr', {}, ...s.fields.map((f, column) => {
    const direction = sort?.column === column ? sort.direction : 0;
    const next = direction === 1 ? -1 : 1;
    const button = btn('', `Sort by ${f} ${next === 1 ? 'ascending' : 'descending'}`, () => {
      const left = table.parentElement.scrollLeft;
      sorts[cur] = { column, direction: next };
      // Blurring a cell editor commits its value, which may update only that cell.
      if (document.activeElement?.isContentEditable) document.activeElement.blur();
      render();
      app.querySelector('.wrap').scrollTo(left, 0);
      app.querySelectorAll('thead button')[column].focus({ preventScroll: true });
    }, {
      // Keep the editor mounted until the header receives its click.
      onmousedown: e => { if (document.activeElement?.isContentEditable) e.preventDefault(); },
    });
    const icon = el('span', { className: 'sort-icon', ariaHidden: 'true' });
    button.append(el('span', { className: 'column-name', textContent: f }), icon);
    const th = el('th', { scope: 'col' }, button);
    if (direction) th.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
    return th;
  }));
  const body = el('tbody');
  const order = orderedRows(n, sort);
  for (let r = n; r < total; r++) order.push(r);
  for (const r of order) {
    const tr = el('tr', { className: p.deletes.has(r) ? 'del' : r >= n ? 'new' : '' });
    for (let c = 0; c < s.fields.length; c++) tr.append(cell(r, c));
    rowElements[r] = tr;
    body.append(tr);
  }
  const table = el('table', { tabIndex: 0, ariaLabel: `${s.title}, ${count}` }, el('thead', {}, head), body);
  const pos = td => [order[td.parentElement.sectionRowIndex], td.cellIndex];
  // The first click of a double-click can commit an edit that re-sorts the rows: edit the cell it selected.
  table.onmousedown = e => { const td = e.target.closest('td'); if (td && !td.isContentEditable && e.detail < 2) select(pos(td)); };
  table.ondblclick = e => { if (e.target.closest('td')) startEdit(); };
  table.onkeydown = e => {
    if (e.target.closest('th')) return;
    const move = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (move && total) {
      const row = sel ? cellAt(sel).parentElement.sectionRowIndex + move[0] : 0;
      const column = sel ? sel[1] + move[1] : 0;
      select([order[Math.max(0, Math.min(total - 1, row))], Math.max(0, Math.min(s.fields.length - 1, column))]);
      e.preventDefault();
    } else if ((e.key === 'Enter' || e.key === 'F2') && sel) { startEdit(); e.preventDefault(); }
  };

  const grid = el('div', { className: 'wrap', id: 'result-grid' }, table);
  if (!total) grid.append(el('p', { className: 'empty', textContent: 'No rows returned.' }));
  if (sets.length > 1) {
    const activate = index => {
      cur = index;
      sel = null;
      render();
      document.getElementById(`result-tab-${cur}`).focus();
    };
    const tabs = el('div', { className: 'tabs', role: 'tablist', ariaLabel: 'Result sets' }, ...sets.map((t, i) => {
      const tab = btn(t.title, '', () => activate(i), { id: `result-tab-${i}`, role: 'tab', tabIndex: i === cur ? 0 : -1 });
      tab.setAttribute('aria-selected', String(i === cur));
      tab.setAttribute('aria-controls', grid.id);
      return tab;
    }));
    tabs.onkeydown = e => {
      const index = { ArrowLeft: (cur - 1 + sets.length) % sets.length, ArrowRight: (cur + 1) % sets.length, Home: 0, End: sets.length - 1 }[e.key];
      if (typeof index !== 'number') return;
      e.preventDefault();
      activate(index);
    };
    grid.setAttribute('role', 'tabpanel');
    grid.setAttribute('aria-labelledby', `result-tab-${cur}`);
    app.replaceChildren(tabs, grid);
  } else app.replaceChildren(grid);
  select(sel && sel[0] < total ? sel : null);
  tellDirty();
}

function renderOutput(entries, append, oldest) {
  if (!append) outputLog.replaceChildren();
  // Mirror the extension's count and byte eviction when adding entries to the retained view.
  while (outputLog.firstElementChild && Number(outputLog.firstElementChild.dataset.sequence) < oldest) {
    outputLog.firstElementChild.remove();
  }
  const timing = (label, ms, description) => el('span', { className: 'timing-value', title: description },
    el('span', { className: 'timing-label', textContent: `${label} ` }),
    ms === undefined ? el('span', { textContent: '—', role: 'img', ariaLabel: 'No rows fetched' }) : `${(ms / 1000).toFixed(3)} sec`,
  );
  for (const { n, time, sql, message, durationMs, fetchMs, ok } of entries) {
    if (n <= Number(outputLog.lastElementChild?.dataset.sequence)) continue;
    const status = ok ? 'Succeeded' : 'Failed';
    const entry = el('li', { className: 'output-line output-entry', title: `${sql}\n\n${message}` },
      el('span', { className: `codicon output-status ${ok ? 'output-success' : 'output-error'}`, textContent: ok ? '\ueba4' : '\uea87', role: 'img', ariaLabel: status, title: status }),
      el('span', { textContent: String(n) }),
      el('span', { textContent: time }),
      el('span', { className: 'output-sql', textContent: sql.replace(/\s+/g, ' ') }),
      el('span', { className: ok ? '' : 'output-error', textContent: message.replace(/\s+/g, ' '), title: message }),
      el('div', { className: 'output-timing' },
        timing('Duration', durationMs, 'Time until row fetching starts or the statement finishes'),
        timing('Fetch', fetchMs, fetchMs === undefined ? 'No rows fetched' : 'Time to finish receiving results after row fetching starts'),
      ),
    );
    entry.dataset.sequence = String(n);
    outputLog.append(entry);
  }
  outputScroll.hidden = !outputLog.childElementCount;
  outputScroll.scrollTop = outputScroll.scrollHeight;
}

window.addEventListener('message', ({ data: m }) => {
  // Commit an open cell edit to the result it belongs to before any result is replaced and re-rendered.
  if ((m.type === 'set' || m.type === 'sets' || m.type === 'freeze') && document.activeElement?.isContentEditable) document.activeElement.blur();
  if (m.type === 'target') {
    const set = sets?.find(item => item.id === m.id);
    if (set) set.targetLabel = m.label;
    if (set && sets[cur] === set) resultTarget.textContent = m.label;
    return;
  }
  if (m.type === 'refreshDone') {
    setRefreshing(false);
    return;
  }
  if (m.type === 'busy' && typeof m.busy === 'boolean') {
    setBusy(m.busy, m.request);
    return;
  }
  if (m.type === 'output') {
    renderOutput(m.entries, m.append, m.oldest);
    return;
  }
  if (m.type === 'sets') { sets = m.sets; pend = sets.map(fresh); sorts = []; cur = 0; sel = null; }
  else if (m.type === 'set') {
    const column = sorts[m.index]?.column;
    if (column !== undefined && sets[m.index].fields[column] !== m.set.fields[column]) sorts[m.index] = undefined;
    sets[m.index] = m.set;
    pend[m.index] = fresh();
    if (m.index === cur) sel = null;
  }
  else if (m.type === 'freeze') sets[m.index] = m.set;
  render();
  tellDirty();
});
render();
vscode.postMessage({ type: 'ready' });
