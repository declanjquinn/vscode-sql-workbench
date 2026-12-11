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
      url: 'data:text/javascript,' + encodeURIComponent("export const Uri = { joinPath: (base, file) => base + '/' + file }; export const workspace = { getConfiguration: () => ({ get: (_key, fallback) => globalThis.productionSqlTestSetting ?? fallback }) };"), shortCircuit: true,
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
  focus() {}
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
  const origin = 'vscode-webview://results';
  let activeElement, receive, hostMessage, latest, latestBusy, visibilityChanged, hidden = false, visible = false;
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
    window: { origin, addEventListener: (_type, listener) => { receive = listener; } },
    ResizeObserver: class { observe() {} },
  });
  const view = new ResultsView('/media');
  const mount = () => view.resolveWebviewView({
    get visible() { return visible; }, show() { visible = true; },
    onDidDispose() {}, onDidChangeVisibility(listener) { visibilityChanged = listener; },
    webview: {
      cspSource: 'test', asWebviewUri: path => path,
      onDidReceiveMessage(listener) { hostMessage = listener; },
      postMessage(data) { latest = data; if (data.type === 'busy') latestBusy = data.busy; if (!hidden) receive({ data: structuredClone(data), origin }); },
    },
  });
  mount();
  return {
    view, mount, log: node('output-log'), grid: node('app'), actions: node('result-actions'), target: node('result-target'), applyMessages,
    forge: data => receive({ data, origin: 'https://other.example' }),
    hide() { hidden = true; visible = false; },
    async reveal() { hidden = false; await view.setQueryEditorVisible(true); visibilityChanged(); },
    snapshot() { hostMessage({ type: 'ready' }); return latest.entries; },
    busySnapshot() { hostMessage({ type: 'ready' }); return latestBusy; },
  };
}

test('retiring production tabs clears rows and drafts while preserving other edits by tab ID', async () => {
  const { view, grid, actions, target, mount, snapshot, applyMessages } = resultsView();
  const result = (id, text) => ({ id, title: text, fields: ['value'], rows: [[text]], roCols: [false], targetLabel: text });
  await view.show([result(1, 'private'), result(2, 'keep')]);
  const button = label => actions.querySelectorAll('button').find(node => node.ariaLabel === label);
  const edit = value => {
    const table = grid.querySelector('table'), td = table.querySelector('tbody td');
    table.onmousedown({ target: td, detail: 1 });
    table.onkeydown({ key: 'F2', target: table, preventDefault() {} });
    td.textContent = value;
    td.oninput();
    return td;
  };
  edit('private draft').blur();
  grid.querySelector('.tabs').children[1].onclick();
  edit('draft to keep');
  view.remove(new Set([1]));
  assert.equal(grid.querySelector('.tabs'), undefined);
  assert.equal(grid.querySelector('tbody td').textContent, 'draft to keep');
  assert.equal(target.textContent, 'keep');
  button('Apply').onclick();
  assert.deepEqual(applyMessages, [{ type: 'apply', id: 2, changes: { updates: { 0: { 0: 'draft to keep' } }, inserts: [], deletes: [] } }]);
  view.remove(new Set([2]));
  assert.equal(grid.querySelector('table'), undefined);
  assert.equal(target.textContent, '');
  assert.equal(actions.childElementCount, 0);
  mount();
  snapshot();
  assert.equal(grid.querySelector('table'), undefined);
  assert.deepEqual(view.sets, []);
});

test('hidden or recreated panels reconcile retired results before reuse', async () => {
  const { view, grid, actions, target, hide, reveal, mount, snapshot } = resultsView();
  const set = { id: 1, title: 'private', fields: ['value'], rows: [['private']], roCols: [false], targetLabel: 'private' };
  await view.show([set]);
  hide();
  view.remove(new Set([1]));
  await reveal();
  assert.equal(grid.querySelector('table'), undefined);
  assert.equal(target.textContent, '');
  assert.equal(actions.childElementCount, 0);
  await view.show([set]);
  view.beforeRestore = () => view.remove(new Set([1]));
  mount();
  snapshot();
  assert.equal(grid.querySelector('table'), undefined);
  assert.deepEqual(view.sets, []);
});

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
  view.addOutput(`CREATE USER example IDENTIFIED BY '${value}'`, `DB error quoted ${value}`, 0, false, undefined, true,
    { implicitCommit: true, partialEffectsPossible: 'routine', outcomeUnknown: true });
  const outcome = snapshot().at(-1);
  assert.equal(outcome.sql, 'Credential-related SQL hidden');
  assert.doesNotMatch(outcome.message, new RegExp(value));
  assert.match(outcome.message, /work may have been implicitly committed.*statements within this routine or block may have taken effect.*outcome is unknown.*Check what committed/);
  view.addOutput(`CALL refresh_reports('${value}')`, `Error: server rejected ${value}`, 0, false, undefined, true,
    { partialEffectsPossible: 'routine' });
  const routine = snapshot().at(-1);
  assert.equal(routine.sql, 'Credential-related SQL hidden');
  assert.doesNotMatch(routine.message, new RegExp(value));
  assert.match(routine.message, /statements within this routine or block may have taken effect/i);
});

test('credential classification recognizes camelCase key names', () => {
  for (const sql of [
    "UPDATE app_settings SET apiKey = 'fixture-only-value'",
    "UPDATE app_settings SET accessKey = 'fixture-only-value'",
    "UPDATE app_settings SET privateKey = 'fixture-only-value'",
  ]) assert.equal(containsCredentialSql(sql), true, sql);
});

test('production history keeps transaction outcomes while SQL values and server messages stay private', () => {
  const { view, snapshot } = resultsView();
  const record = () => view.addOutput("SELECT 'private-address'", 'server echoed private-address', 0, true, 0, false, { gridState: 'pending' }, true);
  record();
  assert.doesNotMatch(JSON.stringify(snapshot()), /private-address/);
  assert.match(snapshot()[0].message, /pending in the open transaction/);
  try {
    globalThis.productionSqlTestSetting = true;
    record();
    assert.match(snapshot()[1].sql, /private-address/);
    view.addOutput("SET PASSWORD = 'private-address'", '', 0, true, 0, false, undefined, true);
    assert.doesNotMatch(snapshot()[2].sql, /private-address/);
  } finally { delete globalThis.productionSqlTestSetting; }
});

test('redacted production history shows only safe protocol row counts, including zero', () => {
  const { view, log, snapshot } = resultsView();
  const record = (notices, ok = true) => view.addOutput("UPDATE t SET value = 'private'", 'private 123 changed', 0, ok,
    undefined, false, notices, true);
  record({ affected: 2, changed: 0, warningCount: 1, command: 'private' });
  record({ affected: 0 });
  record({ affected: 1, changed: 1, gridState: 'pending' });
  record({ affected: 'private', warningCount: 'private' });
  record({ affected: 1, changed: 'private' });
  record({ affected: -1 });
  record({ affected: Number.MAX_SAFE_INTEGER + 1 });
  record({ affected: 1 }, false);
  const entries = snapshot();
  assert.match(entries[0].message, /2 row\(s\) matched, 0 changed.*Server warnings: 1/);
  assert.match(entries[1].message, /0 row\(s\) affected/);
  assert.match(entries[2].message, /1 row\(s\) matched, 1 changed.*pending in the open transaction/);
  for (const entry of entries.slice(3)) assert.doesNotMatch(entry.message, /affected|matched|changed/);
  assert.doesNotMatch(JSON.stringify(entries), /private/);
  assert.ok(log.children.every(entry => !entry.title.includes('private')));
});

test('redacted production history retains partial effects from failed direct writes', () => {
  const { view, snapshot } = resultsView();
  view.addOutput("UPDATE orders SET name = 'sample name'", 'Server rejected sample name', 0, false, undefined, false,
    { rollbackNotice: 'The lock wait timed out. The server may have rolled back the open transaction.', partialEffectsPossible: 'dml' }, true);
  const [failure] = snapshot();
  assert.equal(failure.sql, 'Production SQL hidden');
  assert.doesNotMatch(failure.message, /sample name/);
  assert.match(failure.message, /lock wait timed out.*may have rolled back/i);
  assert.match(failure.message, /part of the statement may have taken effect.*check what changed before retrying/i);
});

test('private history distinguishes a completed result discard and a statement never sent', () => {
  const { view, log, snapshot } = resultsView();
  const record = encoding => view.addOutput("SELECT 'fixture-row'", 'server echoed fixture-row', 0, false, undefined, false, { encoding }, true);
  record('result-discarded');
  record('not-sent');
  assert.doesNotMatch(JSON.stringify(snapshot()), /fixture-row/);
  const [completed, refused] = snapshot();
  assert.equal(completed.resultDiscarded, true);
  assert.match(completed.message, /statement completed.*check its effects before retrying/i);
  assert.doesNotMatch(completed.message, /failed/i);
  assert.equal(log.children[0].children[0].ariaLabel, 'Statement completed, result discarded');
  assert.match(refused.message, /No statement was sent/);
});

test('invisible characters are visible in results and history without changing editable cell data', async () => {
  const { view, grid, snapshot } = resultsView();
  const raw = 'a\u202eb\\u{202e}';
  const visible = 'a\\u{202e}b\\u{5c}u{202e}';
  await view.show([{ id: 1, title: 'Results', fields: [raw], rows: [[raw]], roCols: [false] }]);
  const table = grid.querySelector('table');
  const td = grid.querySelector('tbody td');
  assert.equal(td.textContent, visible);
  assert.equal(grid.querySelector('.column-name').textContent, visible);
  table.onmousedown({ target: td, detail: 1 });
  table.onkeydown({ target: table, key: 'F2', preventDefault() {} });
  assert.equal(td.textContent, raw);
  view.addOutput(`SELECT '${raw}'`, raw, 0, true);
  assert.equal(snapshot()[0].message, visible);
});

test('the result grid ignores messages from frames other than its webview host', async () => {
  const { view, target, forge } = resultsView();
  const set = { id: 1, title: 'Results', fields: ['id'], rows: [['17']], roCols: [false], targetLabel: 'production' };
  await view.show([set]);
  forge({ type: 'target', id: 1, label: 'dev-sandbox' });
  assert.equal(target.textContent, 'production');
  view.updateTarget(set, 'production (reconnected)');
  assert.equal(target.textContent, 'production (reconnected)');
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
