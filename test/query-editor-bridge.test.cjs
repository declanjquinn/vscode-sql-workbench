'use strict';

const assert = require('node:assert/strict');
const { before, test } = require('node:test');
const { registerHooks } = require('node:module');

const fixture = source => `data:text/javascript,${encodeURIComponent(source)}`;
const state = {
  changeListeners: [],
  configurationListeners: [],
  documents: new Map(),
  failures: [],
  lastEdit: undefined,
  deferApply: false,
  releaseApply: undefined,
  runs: [],
  stops: 0,
};

const vscodeFixture = fixture(`
  const state = globalThis.__queryEditorBridgeTest;
  const disposable = () => ({ dispose() {} });
  export class Uri {
    constructor(value) { this.value = String(value); this.path = this.value; }
    toString() { return this.value; }
    static joinPath(base, ...parts) { return new Uri([base.toString(), ...parts].join('/')); }
  }
  state.Uri = Uri;
  export class Position {
    constructor(line, character) { this.line = line; this.character = character; this.offset = line; }
  }
  export class Range {
    constructor(start, end) { this.start = start; this.end = end; }
  }
  export class WorkspaceEdit {
    replaces = [];
    replace(uri, range, text) { this.replaces.push({ uri, range, text }); }
  }
  export const EndOfLine = { LF: 0, CRLF: 1 };
  export const workspace = {
    getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    onDidChangeConfiguration(listener) { state.configurationListeners.push(listener); return disposable(); },
    onDidChangeTextDocument(listener) { state.changeListeners.push(listener); return disposable(); },
    async applyEdit(edit) {
      state.lastEdit = edit;
      const byDocument = new Map();
      for (const replacement of edit.replaces) {
        const key = replacement.uri.toString();
        const doc = state.documents.get(key);
        if (!doc) continue;
        if (!byDocument.has(doc)) byDocument.set(doc, []);
        byDocument.get(doc).push(replacement);
      }
      const versions = new Map([...byDocument].map(([doc]) => [doc, doc.version]));
      const apply = () => {
        if ([...byDocument].some(([doc]) => doc.version !== versions.get(doc))) return false;
        for (const [doc, replacements] of byDocument) {
          for (const { range, text } of [...replacements].sort((a, b) => b.range.start.offset - a.range.start.offset)) {
            doc.text = doc.text.slice(0, range.start.offset) + text + doc.text.slice(range.end.offset);
          }
          doc.version++;
          const event = {
            document: doc,
            contentChanges: replacements.map(({ range, text }) => ({
              range,
              rangeOffset: range.start.offset,
              rangeLength: range.end.offset - range.start.offset,
              text,
            })),
          };
          for (const listener of state.changeListeners) listener(event);
        }
        return true;
      };
      if (!state.deferApply) return apply();
      return new Promise(resolve => { state.releaseApply = () => resolve(apply()); });
    },
  };
  export const window = {
    tabGroups: { all: [] },
    onDidChangeViewState: disposable,
  };
`);

// Stands in for CodeMirror, the web components and the completion modules imported by the webview script.
const browserFixture = fixture(`
  const extension = () => ({});
  export const acceptCompletion = extension, autocompletion = extension, highlightSpecialChars = extension, syntaxHighlighting = extension;
  export const sqlCompletion = extension, columnCompletion = extension, tableCompletion = extension;
  export const MySQL = { extension: {}, language: { data: { of: extension } } }, MariaSQL = MySQL, PostgreSQL = MySQL;
  export const HighlightStyle = { define: extension }, EditorState = { create: extension }, Prec = { highest: extension };
  export const Transaction = { addToHistory: { of: extension } }, keymap = { of: extension };
  export const basicSetup = {}, functionPicks = {}, tags = new Proxy({}, { get: () => extension });
  export class Compartment { of(value) { return value; } reconfigure() { return {}; } }
  export class EditorView {
    static updateListener = { of: extension };
    static editable = { of: extension };
    static cspNonce = { of: extension };
    text = '';
    get state() {
      const main = { anchor: 0, head: 0, from: 0, to: 0 };
      return { doc: { toString: () => this.text, length: this.text.length }, selection: { main, ranges: [main] } };
    }
    dispatch(spec) { if (spec.changes) this.text = spec.changes.insert; }
    focus() {}
  }
`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: vscodeFixture, shortCircuit: true };
    if (context.parentURL?.endsWith('/src/query-editor-webview.ts')) return { url: browserFixture, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

globalThis.__queryEditorBridgeTest = state;
let QueryEditor;

before(async () => {
  ({ QueryEditor } = await import('../src/query-editor.ts'));
});

function resetState() {
  state.changeListeners = [];
  state.configurationListeners = [];
  state.documents = new Map();
  state.failures = [];
  state.lastEdit = undefined;
  state.deferApply = false;
  state.releaseApply = undefined;
  state.runs = [];
  state.stops = 0;
}

function document(text, eol = 0, uri = 'untitled:bridge.sql') {
  const doc = {
    eol,
    isClosed: false,
    languageId: 'sql',
    text,
    uri: new state.Uri(uri),
    version: 1,
    getText() { return this.text; },
    positionAt(offset) {
      const before = this.text.slice(0, offset);
      const line = [...before].filter(character => character === '\n').length;
      const lineStart = before.lastIndexOf('\n') + 1;
      return { line, character: before.slice(lineStart).replace(/\r/g, '').length, offset };
    },
  };
  state.documents.set(uri, doc);
  return doc;
}

function actions() {
  return {
    activeChanged() {},
    beginSave() { return { finish: async () => {} }; },
    buildSelect: async () => undefined,
    columns: async () => [],
    completionTarget: () => ({ dialect: 'mysql', targetKey: 'bridge' }),
    fail(error) { state.failures.push(error); },
    rowLimit: () => 0,
    run: async (...args) => { state.runs.push(args); },
    setRowLimit: async () => {},
    stop: async () => { state.stops++; },
    tables: async () => [],
  };
}

function panelMessages() {
  const messages = [];
  let receive;
  const webview = {
    asWebviewUri: uri => uri,
    cspSource: 'bridge-test',
    onDidReceiveMessage(listener) { receive = listener; return { dispose() {} }; },
    postMessage(message) { messages.push(structuredClone(message)); return Promise.resolve(true); },
  };
  const panel = {
    active: true,
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
    viewColumn: 1,
    webview,
  };
  return { messages, panel, async send(message) { return receive(message); } };
}

async function mount(text, eol = 0) {
  resetState();
  const doc = document(text, eol);
  const first = panelMessages();
  const provider = new QueryEditor(new state.Uri('file:///extension'), actions());
  provider.resolveCustomTextEditor(doc, first.panel);
  await first.send({ type: 'ready' });
  first.messages.length = 0;
  return {
    doc,
    messages: first.messages,
    provider,
    async send(message) { return first.send(message); },
    addPanel() {
      const sibling = panelMessages();
      provider.resolveCustomTextEditor(doc, sibling.panel);
      return sibling;
    },
  };
}

function lastMessage(messages, type) {
  return messages.filter(message => message.type === type).at(-1);
}

function externalChange(doc, text) {
  const end = doc.positionAt(doc.text.length);
  doc.text = text;
  doc.version++;
  const event = {
    document: doc,
    contentChanges: [{ range: { start: { line: 0, character: 0 }, end }, rangeOffset: 0, rangeLength: end.offset, text }],
  };
  for (const listener of state.changeListeners) listener(event);
}

test('ordinary edits use compact ranges and accepted acks omit the document', async () => {
  const bridge = await mount('SELECT 1');

  await bridge.send({ type: 'edit', id: 1, version: 1, changes: [{ from: 7, to: 8, text: '2' }] });

  assert.equal(bridge.doc.text, 'SELECT 2');
  assert.deepEqual(state.lastEdit.replaces.map(replacement => ({
    start: replacement.range.start.offset,
    end: replacement.range.end.offset,
    text: replacement.text,
  })), [{ start: 7, end: 8, text: '2' }]);
  assert.deepEqual(lastMessage(bridge.messages, 'editResult'), { type: 'editResult', id: 1, accepted: true, version: 2 });
  assert.equal(bridge.messages.some(message => message.type === 'state'), false);
});

test('a sibling editor receives compact content changes instead of a full SQL snapshot', async () => {
  const bridge = await mount('SELECT 1');
  const sibling = bridge.addPanel();
  await sibling.send({ type: 'ready' });
  sibling.messages.length = 0;

  await bridge.send({ type: 'edit', id: 1, version: 1, changes: [{ from: 7, to: 8, text: '2' }] });

  assert.equal(sibling.messages.some(message => message.type === 'state'), false);
  assert.deepEqual(lastMessage(sibling.messages, 'changes'), {
    type: 'changes', version: 2, changes: [{ from: 7, to: 8, text: '2' }],
  });
});

test('stale compact edits are rejected with the current snapshot for conflict recovery', async () => {
  const bridge = await mount('SELECT 1');
  await bridge.send({ type: 'edit', id: 1, version: 1, changes: [{ from: 7, to: 8, text: '2' }] });
  const editCount = state.lastEdit.replaces.length;
  bridge.messages.length = 0;

  await bridge.send({ type: 'edit', id: 2, version: 1, changes: [{ from: 7, to: 8, text: '3' }] });

  assert.equal(bridge.doc.text, 'SELECT 2');
  assert.equal(state.lastEdit.replaces.length, editCount);
  assert.deepEqual(lastMessage(bridge.messages, 'editResult'), {
    type: 'editResult', id: 2, accepted: false, version: 2, text: 'SELECT 2',
  });
});

test('an external edit during application is broadcast and rejects the in-flight patch', async () => {
  const bridge = await mount('SELECT 1');
  state.deferApply = true;
  bridge.messages.length = 0;

  const edit = bridge.send({ type: 'edit', id: 1, version: 1, changes: [{ from: 7, to: 8, text: '2' }] });
  externalChange(bridge.doc, 'SELECT external');
  assert.deepEqual(lastMessage(bridge.messages, 'state'), {
    type: 'state', text: 'SELECT external', version: 2, running: false, dialect: 'mysql', targetKey: 'bridge',
  });
  state.releaseApply();
  await edit;

  assert.deepEqual(lastMessage(bridge.messages, 'editResult'), {
    type: 'editResult', id: 1, accepted: false, version: 2, text: 'SELECT external',
  });
});

test('external workspace edits use compact content changes', async () => {
  const bridge = await mount('SELECT 1');
  bridge.messages.length = 0;

  externalChange(bridge.doc, 'SELECT 2');

  assert.equal(bridge.messages.some(message => message.type === 'state'), false);
  assert.deepEqual(lastMessage(bridge.messages, 'changes'), {
    type: 'changes', version: 2, changes: [{ from: 0, to: 8, text: 'SELECT 2' }],
  });
});

test('multi-cursor ranges apply against one base document', async () => {
  const bridge = await mount('one two three');

  await bridge.send({ type: 'edit', id: 1, version: 1, changes: [
    { from: 0, to: 3, text: 'ONE' },
    { from: 4, to: 7, text: 'TWO' },
    { from: 8, to: 13, text: 'THREE' },
  ] });

  assert.equal(bridge.doc.text, 'ONE TWO THREE');
  assert.equal(state.lastEdit.replaces.length, 3);
  assert.equal(lastMessage(bridge.messages, 'editResult').accepted, true);
});

test('CRLF offsets and Unicode edits remain intact', async () => {
  const bridge = await mount('😀\r\nSELECT 1', 1);

  await bridge.send({ type: 'edit', id: 1, version: 1, changes: [
    { from: 0, to: 2, text: '😃' },
    { from: 3, to: 3, text: 'é' },
  ] });

  assert.equal(bridge.doc.text, '😃\r\néSELECT 1');
  assert.deepEqual(state.lastEdit.replaces.map(replacement => ({
    start: replacement.range.start.offset,
    end: replacement.range.end.offset,
  })).sort((a, b) => a.start - b.start), [{ start: 0, end: 2 }, { start: 4, end: 4 }]);
  assert.equal(lastMessage(bridge.messages, 'editResult').accepted, true);
});

test('queued compact edits, undo, run freshness, and stop remain versioned', async () => {
  const bridge = await mount('SELECT 1');

  await bridge.send({ type: 'edit', id: 1, version: 1, changes: [{ from: 7, to: 8, text: '2' }] });
  await bridge.send({ type: 'edit', id: 2, version: 2, changes: [{ from: 7, to: 8, text: '3' }] });
  await bridge.send({ type: 'edit', id: 3, version: 3, changes: [{ from: 7, to: 8, text: '2' }] });
  assert.equal(bridge.doc.text, 'SELECT 2');
  assert.equal(lastMessage(bridge.messages, 'editResult').version, 4);

  await bridge.send({ type: 'run', currentOnly: true, version: 4, start: 0, end: 8, cursor: 8 });
  assert.equal(state.runs.length, 1);
  assert.deepEqual(state.runs[0][2], { text: 'SELECT 2', version: 4, start: 0, end: 8, cursor: 8 });
  await bridge.send({ type: 'run', currentOnly: true, version: 3, start: 0, end: 8, cursor: 8 });
  assert.equal(state.runs.length, 1);
  await bridge.send({ type: 'stop' });
  assert.equal(state.stops, 1);
});

test('the webview acts only on messages relayed from its webview host', async () => {
  const origin = 'vscode-webview://query-editor';
  const posted = [];
  let receive;
  globalThis.document = {
    body: { dataset: {} }, addEventListener() {},
    getElementById: id => id === 'query-editor' ? { style: { setProperty() {}, removeProperty() {} } } : null,
  };
  globalThis.window = { origin, addEventListener: (_type, listener) => { receive = listener; } };
  globalThis.acquireVsCodeApi = () => ({ postMessage: message => posted.push(message) });
  await import('../src/query-editor-webview.ts');
  receive({ origin, data: { type: 'state', text: 'SELECT 1;', version: 1, running: false } });
  const other = 'https://other.example';
  receive({ origin: other, data: { type: 'state', text: 'DELETE FROM accounts;', version: 99, running: false } });
  receive({ origin: other, data: { type: 'action', action: 'execute' } });
  assert.deepEqual(posted.filter(message => message.type !== 'ready'), []);

  receive({ origin, data: { type: 'action', action: 'execute' } });
  assert.deepEqual(posted.filter(message => message.type === 'run'), [
    { type: 'run', version: 1, currentOnly: false, start: 0, end: 0, cursor: 0 },
  ]);
});
