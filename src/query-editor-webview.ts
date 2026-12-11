/// <reference lib="dom" />

import { acceptCompletion, autocompletion } from '@codemirror/autocomplete';
import type { CompletionContext } from '@codemirror/autocomplete';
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

interface ChangesMessage {
  type: 'changes';
  version: number;
  changes: DocumentChange[];
}

interface EditResultMessage {
  type: 'editResult';
  id: number;
  version: number;
  text?: string;
  accepted: boolean;
}

interface RunningMessage { type: 'running'; running: boolean }
interface ActionMessage { type: 'action'; action: 'execute' | 'executeCurrent' | 'buildSelect' | 'saveAs' }
interface BuildSelectResultMessage { type: 'buildSelectResult'; sql?: string }
interface RowLimitMessage { type: 'rowLimit'; value: number; label: string }
interface CursorWidthMessage { type: 'cursorWidth'; value: number }
interface NamesMessage { type: 'names'; id: number; names: string[] }
interface CompletionTargetMessage { type: 'completionTarget'; dialect: Dialect; targetKey: string }
type HostMessage = StateMessage | ChangesMessage | EditResultMessage | RunningMessage | ActionMessage | BuildSelectResultMessage | RowLimitMessage | CursorWidthMessage | NamesMessage | CompletionTargetMessage;

interface RunSelection { currentOnly: boolean; start: number; end: number; cursor: number }
type SaveAction = 'save' | 'saveAs';
type BrowserMessage =
  | { type: 'ready' }
  | { type: 'requestState' }
  | { type: 'edit'; id: number; version: number; changes: DocumentChange[] }
  | ({ type: 'run'; version: number } & RunSelection)
  | { type: 'buildSelect' }
  | ({ type: 'columns'; id: number } & TableReference)
  | { type: 'tables'; id: number; schema?: string }
  | { type: 'cancelNames'; id: number }
  | { type: 'setRowLimit'; value: number }
  | { type: 'stop' }
  | { type: SaveAction };

interface PendingEdit {
  id: number;
  baseVersion: number;
  baseText: string;
  changes: DocumentChange[];
  submittedText?: string;
}

interface DocumentChange {
  from: number;
  to: number;
  text: string;
}

interface VsCodeApi { postMessage(message: BrowserMessage): void }
declare function acquireVsCodeApi(): VsCodeApi;

const normalize = (text: string) => text.replace(/\r\n?/gu, '\n');
const applyChanges = (previous: string, changes: DocumentChange[]) => {
  if (!changes.length) return undefined;
  let cursor = 0;
  let next = '';
  for (const change of changes) {
    if (!Number.isSafeInteger(change.from) || !Number.isSafeInteger(change.to) || change.from < cursor || change.to < change.from || change.to > previous.length) return undefined;
    next += previous.slice(cursor, change.from) + normalize(change.text);
    cursor = change.to;
  }
  return next + previous.slice(cursor);
};
const changedText = (previous: string, next: string): DocumentChange[] => {
  let start = 0;
  let end = previous.length;
  let nextEnd = next.length;
  while (start < end && start < nextEnd && previous[start] === next[start]) start++;
  if (/[\uD800-\uDBFF]/u.test(previous[start - 1] ?? '')) start--;
  while (end > start && nextEnd > start && previous[end - 1] === next[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  if (/[\uDC00-\uDFFF]/u.test(previous[end] ?? '')) {
    end++;
    nextEnd++;
  }
  return [{ from: start, to: end, text: next.slice(start, nextEnd) }];
};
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
      dialect.language.data.of({ autocomplete: columnCompletion(dialect, (ref, context) => lookupNames({ type: 'columns', ...ref }, context)) }),
      dialect.language.data.of({ autocomplete: tableCompletion(dialect, (schema, context) => lookupNames({ type: 'tables', schema }, context)) })];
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
  let queuedWhilePending = false;
  let synchronizing = false;
  let stateRequestPending = false;
  let saveAfterAck: SaveAction | undefined;
  let runAfterAck: { text: string; selection: RunSelection } | undefined;
  let currentDialect: Dialect = 'mysql';
  let currentTarget: string | undefined;

  const text = () => normalize(view.state.doc.toString());
  const post = (message: BrowserMessage) => vscode.postMessage(message);
  let nextLookupId = 0;
  const lookups = new Map<number, (names: string[]) => void>();
  type Lookup = ({ type: 'columns' } & TableReference) | { type: 'tables'; schema?: string };
  const cancelLookup = (id: number) => {
    const resolve = lookups.get(id);
    if (!resolve) return;
    lookups.delete(id);
    resolve([]);
    post({ type: 'cancelNames', id });
  };
  const lookupNames = (request: Lookup, context: CompletionContext) => new Promise<string[]>(resolve => {
    if (context.aborted || lookups.size >= 8) return resolve([]);
    const id = ++nextLookupId;
    lookups.set(id, resolve);
    context.addEventListener('abort', () => cancelLookup(id), { onDocChange: true });
    post({ ...request, id });
  });

  const setEditorText = (value: string) => {
    const next = normalize(value);
    const selection = view.state.selection.main;
    const anchor = Math.min(selection.anchor, next.length);
    const head = Math.min(selection.head, next.length);
    if (text() === next) return;
    synchronizing = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: next },
        selection: { anchor, head },
        annotations: Transaction.addToHistory.of(false),
      });
    } finally {
      synchronizing = false;
    }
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

  const submitEdit = (value: string | undefined, baseVersion = serverVersion, changes?: DocumentChange[]) => {
    if (!initialized || conflictActive || pending) return;
    const next = value === undefined ? undefined : normalize(value);
    if (next !== undefined && next === serverText) return;
    if (next === undefined && !changes?.length) return;
    const id = ++nextEditId;
    pending = { id, baseVersion, baseText: serverText, changes: changes ?? changedText(serverText, next ?? ''), submittedText: next };
    queuedWhilePending = false;
    post({ type: 'edit', id, version: baseVersion, changes: pending.changes });
  };

  const submittedText = (edit: PendingEdit) => edit.submittedText ??= applyChanges(edit.baseText, edit.changes) ?? edit.baseText;

  const onDocumentChanged = (changes?: DocumentChange[]) => {
    if (synchronizing) return;
    runAfterAck = undefined;
    if (!initialized) {
      return;
    }
    if (conflictActive) return;
    if (pending) {
      queuedWhilePending = true;
      return;
    }
    submitEdit(undefined, serverVersion, changes);
  };

  const runWhenAcknowledged = (currentText?: string) => {
    if (!runAfterAck || pending || conflictActive || running) return;
    const run = runAfterAck;
    runAfterAck = undefined;
    if (run.text === serverText && (currentText === undefined || run.text === currentText)) {
      post({ type: 'run', version: serverVersion, ...run.selection });
    }
  };

  const triggerRun = (currentOnly: boolean) => {
    if (!initialized || conflictActive || running) return;
    const selection = view.state.selection.main;
    const draft = text();
    runAfterAck = { text: draft, selection: { currentOnly, start: selection.from, end: selection.to, cursor: selection.head } };
    submitEdit(draft);
    runWhenAcknowledged(draft);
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
    const queued = queuedWhilePending;
    queuedWhilePending = false;
    pending = undefined;
    const editText = submittedText(edit);
    const resultText = message.text === undefined ? editText : normalize(message.text);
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
    let currentText: string | undefined;
    if (!queued) {
      if (resultText !== editText) setEditorText(resultText);
    } else {
      currentText = text();
      if (currentText === editText) setEditorText(resultText);
      if (!conflictActive && currentText !== serverText) submitEdit(currentText);
    }
    runWhenAcknowledged(currentText);
    if (saveAfterAck && !pending && !conflictActive) {
      if (currentText === undefined ? true : currentText === serverText) {
        post({ type: saveAfterAck });
        saveAfterAck = undefined;
      }
    }
    updateButtons();
  };

  const requestState = () => {
    if (stateRequestPending) return;
    stateRequestPending = true;
    post({ type: 'requestState' });
  };

  const receiveState = (message: StateMessage) => {
    const nextText = normalize(message.text);
    if (message.version < latestStateVersion) return;
    stateRequestPending = false;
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
      if (message.version > edit.baseVersion && nextText !== submittedText(edit)) {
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

  const receiveChanges = (message: ChangesMessage) => {
    if (message.version <= latestStateVersion) return;
    if (conflictActive || message.version !== serverVersion + 1) {
      requestState();
      return;
    }
    const nextText = applyChanges(serverText, message.changes);
    if (nextText === undefined) {
      requestState();
      return;
    }
    latestStateVersion = message.version;
    if (pending) {
      serverText = nextText;
      serverVersion = message.version;
      if (nextText !== submittedText(pending)) {
        setConflict(true);
        requestState();
      }
      else updateButtons();
      return;
    }
    serverText = nextText;
    serverVersion = message.version;
    synchronizing = true;
    try {
      view.dispatch({
        changes: message.changes.map(change => ({ from: change.from, to: change.to, insert: normalize(change.text) })),
        annotations: Transaction.addToHistory.of(false),
      });
    } finally {
      synchronizing = false;
    }
    updateButtons();
  };

  const useUpdated = () => {
    if (!conflictActive) return;
    pending = undefined;
    queuedWhilePending = false;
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
    if (!update.docChanged) return;
    const changes: DocumentChange[] = [];
    update.changes.iterChanges((from, to, _fromNew, _toNew, inserted) => {
      changes.push({ from, to, text: inserted.toString() });
    });
    onDocumentChanged(changes);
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
    // VS Code relays host messages from the webview shell frame, which shares this frame's origin; other frames do not.
    if (event.origin !== window.origin) return;
    const message = event.data as Partial<HostMessage> | undefined;
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'state' && typeof message.text === 'string' && typeof message.version === 'number') {
      receiveState(message as StateMessage);
    } else if (message.type === 'changes' && Number.isSafeInteger(message.version) && Array.isArray(message.changes) &&
        message.changes.every(change => change && typeof change === 'object' && Number.isSafeInteger(change.from) &&
          Number.isSafeInteger(change.to) && typeof change.text === 'string')) {
      receiveChanges(message as ChangesMessage);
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
        for (const id of lookups.keys()) cancelLookup(id);
        view.dispatch({ effects: dialectCompartment.reconfigure(dialectSupport(dialect)) });
      }
    }
  });

  post({ type: 'ready' });
}
