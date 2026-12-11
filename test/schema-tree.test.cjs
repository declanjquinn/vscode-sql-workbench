'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { setImmediate: settle } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');

const vscode = 'data:text/javascript,' + encodeURIComponent(`
  export class EventEmitter {
    listeners = new Set();
    event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
    fire(value) { for (const listener of this.listeners) listener(value); }
    dispose() { this.listeners.clear(); }
  }
  export class Uri { static joinPath(base, part) { return base + '/' + part; } }
  export const workspace = { getConfiguration: () => ({ get: (_key, fallback) => fallback }) };
  export const commands = { executeCommand: async () => {} };
`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: vscode, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const imported = import('../src/schemas-view.ts');

const root = id => ({ kind: 'connection', cfg: { id } });
const schema = (cfg, name) => ({ kind: 'schema', cfg, schema: name });
const folder = node => ({ ...node, kind: 'folder' });
const table = (node, name) => ({ ...node, kind: 'table', table: name });
const path = (...names) => names.map(name => JSON.stringify(name)).join('/');
const expansionKey = 'dbClient.schemas.expandedPaths';

async function fixture(roots, children, expanded = []) {
  const { SchemasView } = await imported;
  const { EventEmitter } = await import('vscode');
  const changes = new EventEmitter();
  const saved = new Map([[expansionKey, expanded]]);
  const calls = [];
  const disconnected = new Set();
  let epoch = 0, last, running = 0, peak = 0;
  const key = node => {
    switch (node.kind) {
      case 'connection': return node.cfg.id + ':' + epoch;
      case 'folder': return 'tables';
      case 'table': return node.table;
      case 'column': return node.column.name;
      default: return node.schema;
    }
  };
  const tree = new SchemasView({
    getRoots: () => roots,
    onDidChangeTreeData: changes.event, key,
    row: node => ({ label: node.kind === 'connection' ? node.cfg.id : key(node), icon: 'window' }),
    isDisconnected: node => disconnected.has(node.cfg.id),
    async getChildren(node, reconnect, signal) {
      calls.push({ node, reconnect, signal });
      running++;
      peak = Math.max(peak, running);
      try { return await children(node, signal); }
      finally { running--; }
    },
  }, '/media', {
    get: (key, fallback) => saved.get(key) ?? fallback,
    update: async (key, value) => { saved.set(key, value); },
  });
  let panel;
  function resolve() {
    const messages = new EventEmitter();
    const visibility = new EventEmitter();
    const disposal = new EventEmitter();
    const view = {
      visible: true,
      onDidChangeVisibility: visibility.event,
      onDidDispose: disposal.event,
      webview: {
        cspSource: 'fixture',
        asWebviewUri: value => value,
        onDidReceiveMessage: messages.event,
        async postMessage(value) { last = value; return true; },
      },
    };
    panel = { view, messages, visibility, disposal };
    tree.resolveWebviewView(view);
  }
  const ready = () => panel.messages.fire({ type: 'ready' });
  resolve();
  ready();
  return {
    tree, calls, saved, get peak() { return peak; }, get last() { return last; },
    row: label => last.rows.find(row => row.label === label),
    select: id => panel.messages.fire({ type: 'select', id }),
    toggle: id => panel.messages.fire({ type: 'toggle', id }),
    show(visible) { panel.view.visible = visible; panel.visibility.fire(); },
    resolve, ready, disposeView: () => panel.disposal.fire(),
    disconnect(id) { tree.forgetConnection(id); disconnected.add(id); epoch++; changes.fire(); },
  };
}

test('collapsing an ancestor cancels its pending load and unloads descendant rows', async () => {
  const connection = root('app');
  let release;
  let folderReads = 0;
  const selections = [];
  const view = await fixture([connection], async node => {
    if (node.kind === 'connection') return [schema(node.cfg, 'public')];
    if (node.kind === 'schema') return [folder(node)];
    if (++folderReads === 1) return new Promise(resolve => { release = () => resolve([table(node, 'stale')]); });
    return [table(node, 'fresh')];
  });
  try {
    view.tree.onDidChangeSelection(node => selections.push(node));
    await settle();
    const database = view.row('public');
    view.toggle(database.id);
    await settle();
    const tables = view.row('tables');
    view.select(tables.id);
    view.toggle(tables.id);
    const oldRead = view.calls.at(-1);
    view.toggle(database.id);
    assert.equal(oldRead.signal.aborted, true);
    assert.equal(view.tree.visibleNode(tables.id), undefined);
    release();
    await settle();
    assert.equal(view.row('stale'), undefined);

    view.toggle(database.id);
    await settle();
    assert.notEqual(view.row('tables').id, tables.id);
    const firstTable = view.row('fresh');
    assert.ok(firstTable);
    view.toggle(database.id);
    assert.equal(view.tree.visibleNode(firstTable.id), undefined);
    assert.equal(view.row('fresh'), undefined);
    assert.equal(folderReads, 2);
    assert.deepEqual(selections.map(node => node?.kind), ['folder', undefined]);
  } finally { view.tree.dispose(); }
});

test('refresh supersedes in-flight data, and hiding unloads rows and prevents catalog restoration', async () => {
  const connection = root('app');
  const releases = [];
  const view = await fixture([connection], node =>
    new Promise(resolve => releases.push(name => resolve([schema(node.cfg, name)]))));
  try {
    assert.equal(releases.length, 1);
    view.tree.refresh();
    assert.equal(view.calls[0].signal.aborted, true);
    releases[0]('stale');
    await settle();
    assert.equal(releases.length, 2);
    assert.equal(view.row('stale'), undefined);
    releases[1]('latest');
    await settle();
    const latest = view.row('latest');
    assert.ok(latest);

    view.tree.refresh();
    view.show(false);
    assert.equal(view.calls.at(-1).signal.aborted, true);
    assert.equal(view.tree.visibleNode(latest.id), undefined);
    releases[2]('hidden');
    view.tree.refresh();
    await settle();
    assert.equal(view.calls.length, 3);

    view.disconnect(connection.cfg.id);
    view.show(true);
    view.ready();
    assert.equal(view.row('app').expanded, false);
    assert.equal(view.row('hidden'), undefined);
    assert.equal(view.calls.length, 3);
    view.toggle(view.row('app').id);
    assert.equal(view.calls.at(-1).reconnect, true);
    releases[3]('reconnected');
  } finally { view.tree.dispose(); }
});

test('each Schemas webview waits for its first ready message when shown again or replaced', async () => {
  const connection = root('app');
  const selected = [];
  const view = await fixture([connection], async node => [schema(node.cfg, 'public')]);
  try {
    view.tree.onDidChangeSelection(node => selected.push(node?.schema));
    await settle();
    const old = view.row('public');
    view.select(old.id);
    view.show(false);
    assert.deepEqual(selected, ['public', undefined]);
    assert.equal(view.tree.visibleNode(old.id), undefined);

    view.show(true);
    assert.equal(view.calls.length, 1);
    view.ready();
    view.ready();
    await settle();
    assert.equal(view.calls.length, 2);
    assert.notEqual(view.row('public').id, old.id);

    view.show(false);
    view.disposeView();
    view.resolve();
    assert.equal(view.calls.length, 2);
    view.ready();
    view.ready();
    await settle();
    assert.equal(view.calls.length, 3);
    assert.ok(view.tree.visibleNode(view.row('public').id));

    view.disconnect(connection.cfg.id);
    view.disposeView();
    view.resolve();
    view.ready();
    await settle();
    assert.equal(view.calls.length, 3);
    assert.equal(view.row('app').expanded, false);
  } finally { view.tree.dispose(); }
});

test('the Schemas webview renders rows only from its webview host', () => {
  const origin = 'vscode-webview://schemas';
  const element = () => ({
    children: [], dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} },
    append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
    setAttribute(name, value) { this[name] = value; }, addEventListener() {}, contains: () => false,
  });
  const tree = element();
  let receive;
  runInNewContext(readFileSync(join(__dirname, '../media/schemas.js'), 'utf8'), {
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: { getElementById: id => id === 'tree' ? tree : element(), createElement: element, createDocumentFragment: element, addEventListener() {} },
    window: { origin, addEventListener: (_type, listener) => { receive = listener; } },
  });
  const rows = label => ({ type: 'rows', hasConnections: true, rows: [{ id: 24, label, kind: 'table', depth: 0, index: 0, siblings: 1 }] });
  const shown = () => tree.children[0].children.map(row => row['aria-label']);
  receive({ data: rows('prod.users'), origin });
  receive({ data: rows('dev-sandbox.users'), origin: 'https://other.example' });
  assert.deepEqual(shown(), ['prod.users']);
});

test('saved restores are serial and bounded without losing reachability in a large tree', async () => {
  const connection = root('app');
  const view = await fixture([connection], async node => {
    if (node.kind === 'connection') return Array.from({ length: 80 }, (_, i) => schema(node.cfg, 'schema' + i));
    if (node.kind === 'schema') return [folder(node)];
    return Array.from({ length: 1_100 }, (_, i) => table(node, node.schema + '-table' + i));
  }, Array.from({ length: 80 }, (_, i) => path('app', 'schema' + i)));
  try {
    await settle();
    assert.equal(view.peak, 1);
    assert.ok(view.saved.get(expansionKey).length <= 64);
    assert.equal(view.calls.length, 65);
    for (const i of [16, 17, 18, 19, 20]) {
      const schemaRow = view.row('schema' + i);
      const tables = view.last.rows.find(row => row.parent === schemaRow.id);
      view.toggle(tables.id);
      await settle();
    }
    assert.ok(view.last.rows.length <= 4_096);
    assert.match(view.last.notice, /collapse other branches.*use a SQL query/i);
    assert.ok(view.row('schema16-table0'));
    assert.ok(view.row('schema19-table0'));
    assert.equal(view.row('schema20-table0'), undefined);

    const first = view.row('schema16-table0');
    view.toggle(view.row('schema16').id);
    assert.equal(view.tree.visibleNode(first.id), undefined);
    view.tree.refresh();
    await settle();
    assert.ok(view.row('schema20-table0'));
    assert.equal(view.row('schema16-table0'), undefined);
    assert.ok(view.last.rows.length <= 4_096);
    assert.equal(view.peak, 1);
  } finally { view.tree.dispose(); }
});

test('large catalog descriptions use the retained data budget even when row counts are low', async () => {
  const connection = root('app');
  const view = await fixture([connection], async node => {
    if (node.kind === 'connection') return ['first', 'second', 'third'].map(name => schema(node.cfg, name));
    return Array.from({ length: 100 }, (_, i) => ({ kind: 'column',
      column: { name: node.schema + '-column' + i, type: 'text '.repeat(4_000), collation: null } }));
  }, ['first', 'second', 'third'].map(name => path('app', name)));
  try {
    await settle();
    assert.ok(view.row('first-column0'));
    assert.ok(view.row('second-column0'));
    assert.equal(view.row('third-column10'), undefined);
    assert.match(view.last.notice, /display limit reached/i);
    view.toggle(view.row('first').id);
    view.tree.refresh();
    await settle();
    assert.equal(view.row('first-column0'), undefined);
    assert.ok(view.row('third-column10'));
  } finally { view.tree.dispose(); }
});
