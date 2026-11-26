/// <reference lib="dom" />

import { acceptCompletion, autocompletion } from '@codemirror/autocomplete';
import { MariaSQL, MySQL, PostgreSQL } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView, highlightSpecialChars, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { tags } from '@lezer/highlight';
import '@vscode-elements/elements/dist/vscode-single-select/index.js';
import '@vscode-elements/elements/dist/vscode-option/index.js';
import type { VscodeSingleSelect } from '@vscode-elements/elements/dist/vscode-single-select/vscode-single-select.js';
import { functionPicks, sqlCompletion } from './sql-completion.ts';
import { columnCompletion, tableCompletion, type TableReference } from './column-completion.ts';

type Dialect = 'mysql' | 'mariadb' | 'postgres';

interface StateMessage {
  type: 'state';
  text: string;
  version: number;
  running: boolean;
  dialect: Dialect;
  targetKey: string;
}

interface EditResultMessage {
  type: 'editResult';
  id: number;
  version: number;
  text: string;
  accepted: boolean;
}

interface RunningMessage { type: 'running'; running: boolean }
interface ActionMessage { type: 'action'; action: 'execute' | 'executeCurrent' | 'buildSelect' | 'saveAs' }
interface BuildSelectResultMessage { type: 'buildSelectResult'; sql?: string }
interface RowLimitMessage { type: 'rowLimit'; value: number; label: string }
interface CursorWidthMessage { type: 'cursorWidth'; value: number }
interface NamesMessage { type: 'names'; id: number; names: string[] }
interface CompletionTargetMessage { type: 'completionTarget'; dialect: Dialect; targetKey: string }
type HostMessage = StateMessage | EditResultMessage | RunningMessage | ActionMessage | BuildSelectResultMessage | RowLimitMessage | CursorWidthMessage | NamesMessage | CompletionTargetMessage;

interface RunSelection { currentOnly: boolean; start: number; end: number; cursor: number }
type SaveAction = 'save' | 'saveAs';
type BrowserMessage =
  | { type: 'ready' }
  | { type: 'edit'; id: number; version: number; text: string }
  | ({ type: 'run'; version: number } & RunSelection)
  | { type: 'buildSelect' }
  | ({ type: 'columns'; id: number } & TableReference)
  | { type: 'tables'; id: number; schema?: string }
  | { type: 'setRowLimit'; value: number }
  | { type: 'stop' }
  | { type: SaveAction };

interface PendingEdit {
  id: number;
  baseVersion: number;
  baseText: string;
  submittedText: string;
}

interface VsCodeApi { postMessage(message: BrowserMessage): void }
declare function acquireVsCodeApi(): VsCodeApi;

const normalize = (text: string) => text.replace(/\r\n?/gu, '\n');
const body = document.body;
const nonce = body.dataset.nonce ?? '';
const editorHost = document.getElementById('query-editor');
const executeButton = document.getElementById('execute') as HTMLButtonElement | null;
const currentButton = document.getElementById('execute-current') as HTMLButtonElement | null;
const stopButton = document.getElementById('stop') as HTMLButtonElement | null;
const buildButton = document.getElementById('build-select') as HTMLButtonElement | null;
const rowLimit = document.getElementById('row-limit') as VscodeSingleSelect | null;
const conflict = document.getElementById('query-conflict');
const useUpdatedButton = document.getElementById('use-updated') as HTMLButtonElement | null;
const keepDraftButton = document.getElementById('keep-draft') as HTMLButtonElement | null;
const vscode = acquireVsCodeApi();

if (editorHost) {
  const dialectCompartment = new Compartment();
  const editableCompartment = new Compartment();
  const highlightStyle = HighlightStyle.define([
    { tag: [tags.keyword, tags.bool, tags.null], color: 'var(--query-sql-keyword)' },
    { tag: tags.typeName, color: 'var(--query-sql-type)' },
    { tag: tags.standard(tags.name), color: 'var(--query-sql-builtin)' },
    { tag: [tags.special(tags.string), tags.special(tags.name)], color: 'var(--query-sql-identifier)' },
    { tag: tags.string, color: 'var(--query-sql-string)' },
    { tag: tags.number, color: 'var(--query-sql-number)' },
    { tag: tags.comment, color: 'var(--query-sql-comment)', fontStyle: 'italic' },
  ]);

  const dialectSupport = (name: Dialect) => {
    const dialect = name === 'postgres' ? PostgreSQL : name === 'mariadb' ? MariaSQL : MySQL;
    return [dialect.extension, dialect.language.data.of({ autocomplete: sqlCompletion(dialect) }),
      dialect.language.data.of({ autocomplete: columnCompletion(dialect, ref => lookupNames({ type: 'columns', ...ref })) }),
      dialect.language.data.of({ autocomplete: tableCompletion(dialect, schema => lookupNames({ type: 'tables', schema })) })];
  };

  let view: EditorView;
  let initialized = false;
  let conflictActive = false;
  let running = false;
  let building = false;
  let serverText = '';
  let serverVersion = 0;
  let latestStateVersion = -1;
  let nextEditId = 0;
  let pending: PendingEdit | undefined;
  let saveAfterAck: SaveAction | undefined;
  let runAfterAck: { text: string; selection: RunSelection } | undefined;
  let currentDialect: Dialect = 'mysql';
  let currentTarget: string | undefined;

  const text = () => normalize(view.state.doc.toString());
  const post = (message: BrowserMessage) => vscode.postMessage(message);
  let nextLookupId = 0;
  const lookups = new Map<number, (names: string[]) => void>();
  type Lookup = ({ type: 'columns' } & TableReference) | { type: 'tables'; schema?: string };
  const lookupNames = (request: Lookup) => new Promise<string[]>(resolve => {
    const id = ++nextLookupId;
    lookups.set(id, resolve);
    post({ ...request, id });
  });

  const setEditorText = (value: string) => {
    const next = normalize(value);
    const selection = view.state.selection.main;
    const anchor = Math.min(selection.anchor, next.length);
    const head = Math.min(selection.head, next.length);
    if (text() === next) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: next },
      selection: { anchor, head },
      annotations: Transaction.addToHistory.of(false),
    });
  };

  const setConflict = (value: boolean) => {
    conflictActive = value;
    if (value) runAfterAck = undefined;
    if (conflict) conflict.hidden = !value;
    updateButtons();
  };

  const updateButtons = () => {
    const blocked = !initialized || conflictActive;
    if (executeButton) executeButton.disabled = blocked || running;
    if (currentButton) currentButton.disabled = blocked || running;
    if (stopButton) stopButton.disabled = !running;
    if (buildButton) buildButton.disabled = blocked || building;
    if (useUpdatedButton) useUpdatedButton.disabled = !conflictActive || !!pending;
    if (keepDraftButton) keepDraftButton.disabled = !conflictActive || !!pending;
  };

  const submitEdit = (value: string, baseVersion = serverVersion) => {
    if (!initialized || conflictActive || pending) return;
    const next = normalize(value);
    if (next === serverText) return;
    const id = ++nextEditId;
    pending = { id, baseVersion, baseText: serverText, submittedText: next };
    post({ type: 'edit', id, version: baseVersion, text: next });
  };

  const onDocumentChanged = () => {
    const current = text();
    if (runAfterAck?.text !== current) runAfterAck = undefined;
    if (!initialized) {
      return;
    }
    if (conflictActive) return;
    if (pending) return; // The current document is the queued latest draft.
    submitEdit(current);
  };

  const runWhenAcknowledged = () => {
    if (!runAfterAck || pending || conflictActive || running) return;
    const run = runAfterAck;
    runAfterAck = undefined;
    if (run.text === serverText && run.text === text()) post({ type: 'run', version: serverVersion, ...run.selection });
  };

  const triggerRun = (currentOnly: boolean) => {
    if (!initialized || conflictActive || running) return;
    const selection = view.state.selection.main;
    const draft = text();
    runAfterAck = { text: draft, selection: { currentOnly, start: selection.from, end: selection.to, cursor: selection.head } };
    submitEdit(draft);
    runWhenAcknowledged();
    view.focus();
  };

  const triggerBuildSelect = () => {
    if (!initialized || conflictActive || building) return;
    building = true;
    updateButtons();
    post({ type: 'buildSelect' });
  };

  const finishBuildSelect = (sql?: string) => {
    building = false;
    updateButtons();
    if (conflictActive || typeof sql !== 'string') return;
    const { from, to } = view.state.selection.main;
    const statement = normalize(sql);
    view.dispatch({
      changes: { from, to, insert: statement + ';' },
      selection: { anchor: from + statement.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    view.focus();
  };

  const triggerSave = (action: SaveAction = 'save') => {
    if (!initialized || conflictActive) return;
    if (pending) {
      saveAfterAck = action;
      return;
    }
    if (text() !== serverText) {
      saveAfterAck = action;
      submitEdit(text());
      return;
    }
    post({ type: action });
  };

  const finishPending = (message: EditResultMessage) => {
    if (!pending || message.id !== pending.id) return;
    const edit = pending;
    pending = undefined;
    const resultText = normalize(message.text);
    if (message.version < serverVersion) {
      runAfterAck = undefined;
      if (message.accepted && !conflictActive && text() !== serverText) submitEdit(text(), serverVersion);
      updateButtons();
      return;
    }
    serverVersion = message.version;
    serverText = resultText;
    latestStateVersion = Math.max(latestStateVersion, message.version);

    if (!message.accepted) {
      // Keep the user's current draft visible until they explicitly choose a side.
      setConflict(true);
      return;
    }

    // Do not overwrite typing that happened while the host was applying this edit.
    if (text() === edit.submittedText) setEditorText(resultText);
    if (!conflictActive && text() !== serverText) submitEdit(text());
    runWhenAcknowledged();
    if (saveAfterAck && !pending && !conflictActive) {
      if (text() === serverText) {
        post({ type: saveAfterAck });
        saveAfterAck = undefined;
      }
    }
    updateButtons();
  };

  const receiveState = (message: StateMessage) => {
    const nextText = normalize(message.text);
    if (message.version < latestStateVersion) return;
    latestStateVersion = message.version;
    running = message.running;

    if (!initialized) {
      initialized = true;
      serverText = nextText;
      serverVersion = message.version;
      setEditorText(nextText);
      view.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(true)) });
      updateButtons();
      return;
    }

    if (pending) {
      const edit = pending;
      if (message.version < edit.baseVersion) return;
      if (message.version === edit.baseVersion && nextText === edit.baseText) {
        updateButtons();
        return;
      }
      if (message.version === edit.baseVersion) {
        serverText = nextText;
        serverVersion = message.version;
        setConflict(true);
        return;
      }
      // A different version/text while an edit is in flight is an external update.
      if (message.version > edit.baseVersion && nextText !== edit.submittedText) {
        serverText = nextText;
        serverVersion = message.version;
        setConflict(true);
        return;
      }
      serverText = nextText;
      serverVersion = Math.max(serverVersion, message.version);
      updateButtons();
      return;
    }

    if (conflictActive) {
      serverText = nextText;
      serverVersion = message.version;
      updateButtons();
      return;
    }

    const wasClean = text() === serverText;
    if (serverVersion !== message.version) runAfterAck = undefined;
    serverText = nextText;
    serverVersion = message.version;
    if (!wasClean) {
      // An edit not acknowledged by this webview is a concurrent workspace edit.
      setConflict(true);
    } else {
      setEditorText(nextText);
    }
    updateButtons();
  };

  const useUpdated = () => {
    if (!conflictActive) return;
    pending = undefined;
    saveAfterAck = undefined;
    setEditorText(serverText);
    setConflict(false);
    view.focus();
  };

  const keepDraft = () => {
    if (!conflictActive) return;
    const draft = text();
    setConflict(false);
    submitEdit(draft, serverVersion);
    view.focus();
  };

  const editorUpdate = EditorView.updateListener.of(update => {
    if (update.docChanged) onDocumentChanged();
  });

  view = new EditorView({
    state: EditorState.create({
      extensions: [
        basicSetup,
        autocompletion({ interactionDelay: 0 }),
        functionPicks,
        dialectCompartment.of(dialectSupport('mysql')),
        editableCompartment.of(EditorView.editable.of(false)),
        syntaxHighlighting(highlightStyle),
        // Also mark spaces other than U+0020, the braille blank and text-direction embeddings, which read as plain text.
        highlightSpecialChars({ addSpecialChars: /[\u00a0\u1680\u2000-\u200a\u202a-\u202c\u202f\u205f\u2068\u2800\u3000]/ }),
        EditorView.cspNonce.of(nonce),
        editorUpdate,
        Prec.highest(keymap.of([
          { key: 'Tab', run: acceptCompletion },
          { key: 'Mod-Enter', run: () => { triggerRun(true); return true; } },
          { key: 'Mod-Shift-Enter', run: () => { triggerRun(false); return true; } },
          { key: 'Mod-s', run: () => { triggerSave(); return true; } },
        ])),
      ],
    }),
    parent: editorHost,
  });
  // VS Code runs its own Undo, Redo and Save for these keys when a webview lets them through, on this editor's document,
  // next to the editor's own undo and save. Ctrl+S outside the text still saves through the editor.
  document.addEventListener('keydown', e => {
    const letter = (/^[a-z]$/i.test(e.key) ? e.key : e.code.slice(3)).toLowerCase();
    if (!(e.ctrlKey || e.metaKey) || !['s', 'y', 'z'].includes(letter)) return;
    if (letter === 's' && !e.defaultPrevented) triggerSave();
    e.preventDefault();
    e.stopPropagation();
  });

  const preserveSelection = (action: () => void) => {
    const selection = view.state.selection;
    action();
    view.focus();
    // An external choice may shorten the document; setEditorText already clamped the cursor.
    if (selection.ranges.every(range => range.to <= view.state.doc.length)) view.dispatch({ selection });
  };

  const bindAction = (element: HTMLButtonElement | null, action: () => void) => {
    if (!element) return;
    element.addEventListener('mousedown', event => event.preventDefault());
    element.addEventListener('click', () => preserveSelection(action));
  };

  bindAction(executeButton, () => triggerRun(false));
  bindAction(currentButton, () => triggerRun(true));
  bindAction(stopButton, () => post({ type: 'stop' }));
  bindAction(buildButton, triggerBuildSelect);
  bindAction(useUpdatedButton, useUpdated);
  bindAction(keepDraftButton, keepDraft);
  rowLimit?.addEventListener('change', () => post({ type: 'setRowLimit', value: Number(rowLimit.value) }));
  updateButtons();

  window.addEventListener('message', event => {
    const message = event.data as Partial<HostMessage> | undefined;
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'state' && typeof message.text === 'string' && typeof message.version === 'number') {
      receiveState(message as StateMessage);
    } else if (message.type === 'editResult' && typeof message.id === 'number') {
      finishPending(message as EditResultMessage);
    } else if (message.type === 'running' && typeof message.running === 'boolean') {
      running = message.running;
      if (running) runAfterAck = undefined;
      updateButtons();
    } else if (message.type === 'buildSelectResult') {
      finishBuildSelect(message.sql);
    } else if (message.type === 'names' && typeof message.id === 'number') {
      lookups.get(message.id)?.(Array.isArray(message.names) ? message.names : []);
      lookups.delete(message.id);
    } else if (message.type === 'cursorWidth') {
      const width = message.value;
      if (typeof width === 'number' && Number.isFinite(width) && width > 0) {
        editorHost.style.setProperty('--query-cursor-width', `${width}px`);
      } else {
        editorHost.style.removeProperty('--query-cursor-width');
      }
    } else if (message.type === 'rowLimit' && rowLimit && typeof message.value === 'number' && typeof message.label === 'string') {
      const value = String(message.value);
      rowLimit.querySelector('[data-configured], [data-placeholder]')?.remove();
      if (!Array.from(rowLimit.querySelectorAll('vscode-option')).some(option => option.value === value)) {
        const option = document.createElement('vscode-option');
        option.value = value;
        option.textContent = message.label;
        option.dataset.configured = '';
        rowLimit.append(option);
      }
      rowLimit.value = value;
      rowLimit.disabled = false;
    } else if (message.type === 'action') {
      if (message.action === 'execute') triggerRun(false);
      else if (message.action === 'executeCurrent') triggerRun(true);
      else if (message.action === 'buildSelect') triggerBuildSelect();
      else if (message.action === 'saveAs') triggerSave('saveAs');
    }
    if (message.type === 'state' || message.type === 'completionTarget') {
      const { dialect, targetKey } = message;
      if ((dialect === 'mysql' || dialect === 'mariadb' || dialect === 'postgres') &&
          (dialect !== currentDialect || targetKey !== currentTarget)) {
        currentTarget = targetKey;
        currentDialect = dialect;
        for (const resolve of lookups.values()) resolve([]);
        lookups.clear();
        view.dispatch({ effects: dialectCompartment.reconfigure(dialectSupport(dialect)) });
      }
    }
  });

  post({ type: 'ready' });
}
