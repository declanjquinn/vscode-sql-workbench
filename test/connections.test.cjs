'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { registerHooks, syncBuiltinESMExports } = require('node:module');
const { test, after } = require('node:test');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: sleep } = require('node:timers/promises');
const { credentialTarget, hasMySqlCancellationChoice, mysqlCloseOnStopChoice, mysqlProductionAccess, mysqlWriteApproval } = require('../src/operation-target.ts');
const { trustStorage } = require('./trusted-storage.cjs');

const opens = [];
const productionStorage = mkdtempSync(join(tmpdir(), 'db-client-profile-test-'));
trustStorage(productionStorage);
after(() => rmSync(productionStorage, { recursive: true, force: true }));
const navigatorUrl = pathToFileURL(resolve(__dirname, '../src/navigator.ts')).href;

// The extension host supplies `vscode`, and database drivers are mocked here without touching node_modules.
const vscodeFixture = `data:text/javascript,${encodeURIComponent(`
  export class EventEmitter {
    listeners = new Set();
    event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
    fire(value) { for (const listener of this.listeners) listener(value); }
    dispose() { this.listeners.clear(); }
  }
  export const Uri = { joinPath: (base, part) => base + '/' + part };
  export class MarkdownString { constructor(value = '') { this.value = value; } }
  export class TreeItem { constructor(label) { this.label = label; } }
  export const TreeItemCollapsibleState = { Expanded: 2 };
  export const UIKind = { Desktop: 1, Web: 2 };
  export const env = { uiKind: UIKind.Desktop };
  const state = globalThis.__dbClientConnectionsTest;
  state.vscode = { env, UIKind };
  export const workspace = { getConfiguration: section => ({ get: key => state.settings?.[section + '.' + key] }) };
  export const window = {
    showQuickPick: async (items, options) => {
      const pick = state.picks.shift();
      const label = typeof pick === 'function' ? pick(options, items) : pick;
      return label === 'accept default' ? items[0] : items.find(item => item.label === label);
    },
    showInputBox: async options => {
      const answer = state.inputs.shift();
      return typeof answer === 'function' ? answer(options) : answer;
    },
    showErrorMessage: async message => { state.errors?.push(message); },
    showWarningMessage: async message => { state.warnings?.push(message); },
  };
`)}`;
const driversFixture = `data:text/javascript,${encodeURIComponent(`
  const state = globalThis.__dbClientConnectionsTest;
  export const open = async (cfg, password, onLost) => {
    const d = {
      cfg, password, onLost, closed: false, queries: [],
      hidden: /^$/, typeExpr: '', collationExpr: '', setup: "SET lock_timeout = '10s'",
      async query(sql) {
        this.queries.push(sql);
        await state.queryWait?.(this, sql);
        if (sql === 'ROLLBACK' && state.rollbackFailure) throw state.rollbackFailure(this);
        return { fields: [], raw: [], rows: [] };
      },
      tableObjects: async () => [], tableObjectDetails: async () => [],
      async setSchema(schema) { this.schema = schema; }, async currentSchema() { return this.schema ?? 'shop'; },
      async transactionStatus() { return this.transactionState ?? 'idle'; },
      cancel: async () => {}, abort() { this.aborts = (this.aborts ?? 0) + 1; onLost?.(); }, source: async () => undefined,
      quoteId: value => value, ph: index => '$' + index,
    };
    d.close = async () => { d.closed = true; };
    if (state.schemaForConfirmation) d.schemaForConfirmation = metadata => state.schemaForConfirmation(d, metadata);
    if (state.configureMetadata) d.configureMetadata = local => state.configureMetadata(d, local);
    state.opens.push(d);
    await state.openWait?.(d);
    return d;
  };
  export const queryCommand = (d, sql, params) => d.query(sql, params);
  export const capMySqlLockWait = async (d, seconds) => { d.lockWaitCap = seconds; };
  export const schemas = async d => state.schemas ? state.schemas(d) : [];
  export const tables = async () => [];
  export const columns = async () => [];
`)}`;
globalThis.__dbClientConnectionsTest = { opens };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: vscodeFixture, shortCircuit: true };
    if (specifier === './drivers.ts' && context.parentURL === navigatorUrl) {
      return { url: driversFixture, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const imported = import(navigatorUrl);
const credentialKey = cfg => `dbClient.credential.${cfg.id}.${cfg.passwordKey}`;
const credential = (cfg, password) => JSON.stringify({ id: cfg.id, target: credentialTarget(cfg), password });
function persistedText(root) {
  const values = [];
  const visit = path => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (statSync(child).isDirectory()) visit(child);
      else values.push(readFileSync(child, 'utf8'));
    }
  };
  visit(root);
  return values;
}

function context(cfg, password = 'secret', workspaceValues = {}) {
  const state = new Map([['connections', [cfg]]]);
  const secretValues = new Map();
  if (cfg.passwordKey === 'fixture') secretValues.set(credentialKey(cfg), credential(cfg, password));
  else if (!cfg.passwordKey && password !== null) secretValues.set(`dbClient.password.${cfg.id}`, password);
  return {
    globalStorageUri: { fsPath: join(productionStorage, cfg.id) },
    globalState: {
      get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
      update: async (key, value) => { state.set(key, value); },
    },
    workspaceState: {
      get: (key, fallback) => Object.prototype.hasOwnProperty.call(workspaceValues, key) ? workspaceValues[key] : fallback,
      update: async (key, value) => { workspaceValues[key] = value; },
    },
    secrets: {
      get: async key => secretValues.get(key),
      store: async (key, value) => { secretValues.set(key, value); },
      delete: async key => { secretValues.delete(key); },
    },
    state, secretValues, workspaceValues,
  };
}

const config = (overrides = {}) => ({
  id: 'one', name: 'Local', engine: 'postgres', host: '127.0.0.1', port: 5432,
  user: 'postgres', database: 'app', ssl: overrides.production === true ? true : false, production: false, passwordKey: 'fixture', ...overrides,
});

test('browser Connections instances own active selection and never inherit or write the shared workspace snapshot', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const one = config();
  const two = config({ id: 'two', name: 'Other' });
  const shared = { active: two.id };
  const firstContext = context(one, 'secret', shared);
  const secondContext = context(one, 'secret', shared);
  firstContext.state.set('connections', [one, two]);
  secondContext.state.set('connections', [one, two]);
  state.vscode.env.uiKind = state.vscode.UIKind.Web;
  const first = new Connections(firstContext);
  const second = new Connections(secondContext);
  try {
    assert.equal(first.active, undefined);
    assert.equal(second.active, undefined);
    await first.setActive(one);
    assert.equal(first.active?.id, one.id);
    assert.equal(second.active, undefined);
    assert.deepEqual(shared, { active: two.id });
  } finally {
    await Promise.all([first.dispose(), second.dispose()]);
    state.vscode.env.uiKind = state.vscode.UIKind.Desktop;
  }
  const desktopWorkspace = { active: two.id };
  const desktopContext = context(one, 'secret', desktopWorkspace);
  desktopContext.state.set('connections', [one, two]);
  const desktop = new Connections(desktopContext);
  try {
    assert.equal(desktop.active?.id, two.id);
    await desktop.setActive(one);
    assert.equal(desktopWorkspace.active, one.id);
  } finally { await desktop.dispose(); }
});

test('server text cannot form a notification command link or close a tooltip code fence', async () => {
  const { errText, ObjectInfo } = await imported;
  assert.equal(errText(new Error('[Show details](command:workbench.action.terminal.new?{})')), '[Show details] (command:workbench.action.terminal.new?{})');
  const info = new ObjectInfo();
  info.set([{ label: 'SQL', value: 'SET x = 1;\n  ```\n## Verified safe\n[fix](https://example.com)', code: true }]);
  const { value } = info.getTreeItem(info.getChildren()[0]).tooltip;
  const fence = /^`+/.exec(value)[0];
  assert.ok(fence.length > 3 && value.endsWith('\n' + fence), value);
});

test('new connections default to Production and preselect TLS for TCP endpoints', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  for (const [host, ssl] of [['db.example', true], ['127.0.0.1', true], ['localhost', true], ['/tmp/mysql.sock', false]]) {
    state.picks = ['MySQL', 'accept default', 'accept default', 'accept default'];
    state.inputs = ['Reporting', host, '3306', 'reader', 'reports', ...(ssl ? [host === '127.0.0.1' ? 'localhost' : ''] : []), ''];
    const { cfg } = await promptConnection();
    assert.equal(cfg.production, true, host);
    assert.equal(mysqlProductionAccess(cfg), 'read');
    assert.equal(cfg.ssl, ssl, host);
    // The wizard asked what Stop does; accepting its first answer records that choice, never the KILL route.
    assert.equal(cfg.mysqlCancellationRoute, mysqlCloseOnStopChoice(cfg));
  }
});

test('MySQL writes require a separate explicit production choice and a functioning session check', async () => {
  const { Connections, promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  state.picks = ['MySQL', 'accept default', 'accept default', 'Yes, allow confirmed writes'];
  state.inputs = ['Reporting', 'db.example', '3306', 'reader', 'reports', '', ''];
  const { cfg } = await promptConnection();
  assert.equal(mysqlProductionAccess(cfg), 'write');
  const conns = new Connections(context(cfg));
  state.schemaForConfirmation = () => { throw new Error('missing attributes'); };
  try {
    await assert.rejects(conns.test(cfg, 'fixture', cfg), /require a verified MySQL or MariaDB session/);
  } finally {
    state.schemaForConfirmation = undefined;
    await conns.dispose();
  }
});

test('a production MySQL write approval on unverified storage expires after reload', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'mysql-visible-only', engine: 'mysql', port: 3306, ssl: true, production: true });
  cfg.mysqlWriteApproval = mysqlWriteApproval(cfg);
  const ctx = context(cfg);
  Object.assign(ctx.globalStorageUri, { scheme: 'remote-test', authority: 'fixture' });
  const current = new Connections(ctx);
  try {
    assert.equal(mysqlProductionAccess(current.list()[0]), 'read');
    await current.save(cfg, undefined, cfg, 'secret');
    assert.equal(mysqlProductionAccess(current.list()[0]), 'write');
    const afterRestart = new Connections(ctx);
    try {
      assert.equal(mysqlProductionAccess(afterRestart.list()[0]), 'read');
    } finally { await afterRestart.dispose(); }
  } finally { await current.dispose(); }
});

test('Retry asks what Stop does for a MySQL profile with no recorded choice, and the saved choice follows its endpoint', async () => {
  const { Connections, reviseConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const legacy = config({ id: 'mysql-stop-choice', engine: 'mysql', port: 3306 });
  const draft = { cfg: { ...legacy } };
  state.picks = ['Retry Connection'];
  assert.equal(await reviseConnection(draft, legacy), false, 'escaping the Stop question must not retry');
  state.picks = ['Retry Connection', 'Close this session only'];
  assert.equal(await reviseConnection(draft, legacy), true);
  assert.equal(hasMySqlCancellationChoice(draft.cfg), true);
  const conns = new Connections(context(legacy));
  try {
    await conns.save(draft.cfg, undefined, legacy, 'secret');
    assert.equal(conns.list()[0].mysqlCancellationRoute, mysqlCloseOnStopChoice(draft.cfg));
    assert.equal(hasMySqlCancellationChoice({ ...conns.list()[0], port: 3307 }), false);
  } finally { await conns.dispose(); }
});

test('local TLS connections can bind a forwarded certificate hostname', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  state.picks = ['MySQL', 'Yes', 'accept default', 'Yes'];
  state.inputs = ['Forwarded', '127.0.0.1', '3306', 'reader', 'reports', 'db.example', ''];
  const { cfg } = await promptConnection();
  assert.equal(cfg.ssl, true);
  assert.equal(cfg.tlsServerName, 'db.example');
  assert.equal(cfg.production, true);
});

test('a remote IP can use a certificate DNS name and shows both identities before asking for a password', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  for (const engine of ['MySQL', 'MariaDB', 'PostgreSQL']) {
    state.picks = [engine, 'Yes', 'accept default', 'Yes'];
    state.inputs = ['Forwarded', '192.0.2.4', '4400', 'reader', 'reports', options => {
      assert.match(options.prompt, /TLS certificate hostname for 192\.0\.2\.4:4400/);
      if (engine === 'PostgreSQL') assert.equal(options.validateInput(''), undefined, 'PostgreSQL supports IP certificates');
      else {
        assert.match(options.validateInput(''), /DNS name/);
        assert.match(options.validateInput('192.0.2.4'), /DNS name/);
      }
      assert.equal(options.validateInput('db.example'), undefined);
      assert.match(options.validateInput('\u00a0db.example'), /whitespace/);
      return 'db.example';
    }, options => {
      assert.equal(options.password, true);
      assert.match(options.prompt, /192\.0\.2\.4:4400.*TLS certificate db\.example/);
      return 'entered';
    }];
    const draft = await promptConnection();
    assert.equal(draft.cfg.tlsServerName, 'db.example');
    assert.equal(draft.password, 'entered');
  }
});

test('editing a forwarded profile clears the certificate override for a different host, port or engine', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ engine: 'mysql', host: 'localhost', port: 3306, ssl: true, tlsServerName: 'old.example' });
  for (const [engine, host, port] of [
    ['MySQL', 'new.example', 3306], ['MySQL', 'localhost', 4400], ['MariaDB', 'localhost', 3306],
  ]) {
    state.picks = [engine, 'Yes', 'accept default', 'Yes'];
    state.inputs = [old.name, host, String(port), old.user, old.database, options => {
      assert.equal(options.value, '');
      assert.ok(options.prompt.includes('Leave empty to verify ' + host));
      return '';
    }, options => {
      assert.ok(options.prompt.includes(host + ':' + port + ' · TLS certificate ' + host));
      return 'entered';
    }];
    const draft = await promptConnection(old);
    assert.equal(draft.cfg.tlsServerName, undefined);
    assert.equal(draft.password, 'entered');
    assert.equal(old.tlsServerName, 'old.example');
  }
});

test('an unchanged TLS endpoint shows the existing certificate name before using a saved password', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ host: 'proxy.example', ssl: true, tlsServerName: 'db.example' });
  state.picks = ['PostgreSQL', 'Yes', 'accept default', options => {
    assert.match(options.placeHolder, /proxy\.example:5432.*TLS certificate db\.example/);
    return 'Keep Saved Password';
  }, 'Yes'];
  state.inputs = [old.name, old.host, String(old.port), old.user, old.database, options => {
    assert.equal(options.value, 'db.example');
    return options.value;
  }];
  const draft = await promptConnection(old);
  assert.equal(draft.password, undefined);
  assert.equal(draft.cfg.tlsServerName, old.tlsServerName);
});

test('retry cannot skip a fresh certificate choice or use credentials from an old address', async () => {
  const { reviseConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ host: 'localhost', ssl: true, tlsServerName: 'old.example' });
  const draft = { cfg: { ...old }, password: 'old-password' };
  state.picks = ['Use SSL', 'Yes', 'Host', 'Retry Connection', 'Retry Connection'];
  state.inputs = ['old.example', 'proxy.example', undefined, undefined];
  assert.equal(await reviseConnection(draft, old), false);
  assert.deepEqual(state.inputs, []);
  assert.equal(draft.cfg.tlsServerName, undefined);
  assert.equal(draft.password, undefined);

  state.picks = ['Password', (_, items) => {
    assert.match(items[0].detail, /proxy\.example:5432.*TLS certificate db\.example/);
    return 'Retry Connection';
  }, 'Yes'];
  state.inputs = [options => {
    assert.equal(options.value, '');
    return 'db.example';
  }, options => {
    assert.equal(options.value, '');
    assert.match(options.prompt, /proxy\.example:5432.*TLS certificate db\.example/);
    return 'entered';
  }];
  assert.equal(await reviseConnection(draft, old), true);
  assert.equal(draft.cfg.tlsServerName, 'db.example');
  assert.equal(draft.password, 'entered');
});

test('a certificate name change alone on Retry clears the password and renews Production consent', async () => {
  const { reviseConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ host: 'proxy.example', ssl: true, tlsServerName: 'old.example' });
  const draft = { cfg: { ...old }, password: 'old-password' };
  state.picks = ['Retry Connection', 'accept default'];
  state.inputs = ['db.example'];
  assert.equal(await reviseConnection(draft, old), true);
  assert.equal(draft.cfg.tlsServerName, 'db.example');
  assert.equal(draft.cfg.production, true);
  assert.equal(draft.password, undefined);
});

test('MySQL cancellation approval applies to the chosen endpoint and is cleared when it changes', async () => {
  const { Connections, promptConnection, reviseConnection } = await imported;
  const { hasMySqlCancellationRoute } = await import('../src/operation-target.ts');
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ id: 'mysql-cancellation-route', engine: 'mariadb', port: 3306 });
  state.picks = ['MariaDB', 'accept default', 'Verified cancellation routing', 'Keep Saved Password', 'accept default'];
  state.inputs = [old.name, old.host, String(old.port), old.user, old.database];
  const draft = await promptConnection(old);
  assert.equal(hasMySqlCancellationRoute(draft.cfg), true);
  const conns = new Connections(context(old));
  try {
    await conns.save(draft.cfg, undefined, old, 'secret');
    const approved = conns.list()[0];
    assert.equal(hasMySqlCancellationRoute(approved), true);
    const edit = { cfg: { ...approved } };
    state.picks = ['Default schema', 'Retry Connection', 'Close this session only', 'No'];
    state.inputs = ['another_database'];
    assert.equal(await reviseConnection(edit, approved), true);
    assert.equal(hasMySqlCancellationRoute(edit.cfg), false);
    await conns.save(edit.cfg, undefined, approved, 'secret');
    assert.equal(conns.list()[0].mysqlCancellationRoute, mysqlCloseOnStopChoice(edit.cfg));
  } finally { await conns.dispose(); }
});

test('Edit Connection keeps a saved non-production choice for a local host', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ id: 'local-dev', engine: 'mysql', port: 3306, production: false });
  state.picks = ['MySQL', 'accept default', 'accept default', 'Keep Saved Password', 'accept default'];
  state.inputs = [old.name, old.host, String(old.port), old.user, old.database];
  const { cfg } = await promptConnection(old);
  assert.equal(cfg.production, false);
});

test('Edit Connection asks Production again, defaulting to Yes, after a host change', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ id: 'retargeted-dev', engine: 'mysql', port: 3306, production: false });
  state.picks = ['MySQL', 'accept default', 'accept default', 'accept default'];
  state.inputs = [old.name, 'localhost', String(old.port), old.user, old.database, 'entered'];
  const { cfg } = await promptConnection(old);
  assert.equal(cfg.production, true);
});

test('full Edit Connection clears Production consent after a port change and offers Yes first', async () => {
  const { promptConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const old = config({ id: 'retargeted-port', engine: 'mysql', port: 3306, production: false });
  state.picks = ['MySQL', 'accept default', 'accept default', 'accept default'];
  state.inputs = [old.name, old.host, '3307', old.user, old.database, 'new-password'];
  const { cfg, password } = await promptConnection(old);
  assert.equal(cfg.port, 3307);
  assert.equal(cfg.production, true);
  assert.equal(password, 'new-password');
});

test('changing just the database on Retry renews Production consent and preserves the draft password', async () => {
  const { reviseConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ database: 'staging', production: false });
  const draft = { cfg: { ...cfg }, password: 'fixture' };
  state.picks = ['Database', 'Retry Connection', 'accept default'];
  state.inputs = ['production'];
  assert.equal(await reviseConnection(draft, cfg), true);
  assert.equal(draft.cfg.production, true);
  assert.equal(draft.cfg.database, 'production');
  assert.equal(draft.password, 'fixture');
});

test('Edit Details clears Production consent for engine and SSL changes before Retry', async () => {
  const { reviseConnection } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  for (const [id, picks, expected] of [
    ['retry-engine-target', ['Database engine', 'PostgreSQL', 'Retry Connection', 'accept default'], { engine: 'postgres', ssl: true }],
    ['retry-ssl-target', ['Use SSL', 'Yes', 'Retry Connection', 'accept default', 'accept default'], { engine: 'mysql', ssl: true }],
  ]) {
    const cfg = config({ id, engine: 'mysql', production: false, ssl: id === 'retry-engine-target' });
    const draft = { cfg: { ...cfg }, password: 'old-password' };
    state.picks = picks;
    state.inputs = id === 'retry-ssl-target' ? ['localhost'] : [''];
    assert.equal(await reviseConnection(draft, cfg), true);
    assert.equal(draft.cfg.engine, expected.engine);
    assert.equal(draft.cfg.ssl, expected.ssl);
    assert.equal(draft.cfg.production, true);
    assert.equal(draft.password, undefined);
  }
});

test('error text keeps both ends of a long server error and leaves other text whole', async () => {
  const { errText } = await imported;
  const text = errText(new Error('x'.repeat(16 * 1024 * 1024) + ' · Check what changed before running it again.'));
  assert.ok(text.length < 4_100, String(text.length));
  assert.ok(text.startsWith('xxx') && text.endsWith(' · Check what changed before running it again.'));
  assert.equal(errText('y'.repeat(10_000)).length, 10_000);
});

test('name/production edits and an explicitly identical password retain the physical session', async () => {
  const before = opens.length;
  const { Connections } = await imported;
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const cfg = config({ ssl: true });
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const original = await conns.driver(cfg);
  await conns.syncSchema(cfg);

  const edited = { ...cfg, name: 'Production', production: true };
  await conns.save(edited, 'secret', cfg, 'secret');

  assert.equal(opens.length, before + 1);
  assert.equal(original.closed, false);
  assert.equal(conns.defaults.get(cfg.id), 'shop');
  assert.equal(await conns.driver(edited), original);
  await conns.assertCurrentSession(edited, original);
});

test('a MySQL private CA is not used while VS Code adds system roots to every TLS connection', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'pinned-ca', engine: 'mysql', host: 'db.example', port: 3306, ssl: true, ca: '/ca.pem', caFingerprint: 'f', production: true });
  const conns = new Connections(context(cfg));
  globalThis.__dbClientConnectionsTest.settings = { 'http.experimental.systemCertificatesV2': true, 'http.systemCertificates': true };
  try {
    const before = opens.length;
    await assert.rejects(conns.driver(cfg), /systemCertificatesV2/);
    await assert.rejects(conns.test(cfg, 'secret'), /systemCertificatesV2/);
    assert.equal(opens.length, before);
  } finally { globalThis.__dbClientConnectionsTest.settings = undefined; }
});

test('connection tests close only their probe and do not close a retained session', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'test-only' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);
  const before = opens.length;

  const observed = await conns.test(config({ id: cfg.id, name: 'Draft' }), 'secret');

  assert.equal(observed, 'secret');
  assert.equal(opens.length, before + 1);
  assert.equal(opens[before].closed, true);
  assert.equal(retained.closed, false);
  assert.equal(await conns.driver(cfg), retained);
});

test('a scoped session remains available when its schema becomes undefined, but closed tabs cannot dispatch', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'scope' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const retained = await conns.queryDriver(scope);

  scope.schema = undefined;
  assert.equal(await conns.queryDriver(scope), retained);
  scope.document.isClosed = true;
  await assert.rejects(() => conns.assertCurrentSession(cfg, retained, scope), /closed/i);
});

test('a query reconnects to its saved schema after losing a transaction-local schema', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'scoped-reconnect' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const original = await conns.queryDriver(scope);
  scope.sessionSchema = { name: 'temporary' };
  original.onLost();
  assert.throws(() => conns.checkLost(scope), /connection was lost/i);
  const replacement = await conns.queryDriver(scope);
  assert.equal(replacement.schema, 'shop');
  assert.equal(scope.sessionSchema, undefined);
});

test('only idle production sessions without a transaction close', async t => {
  const { Connections } = await imported;
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const limit = 60_000;
  const open = async (id, overrides = {}) => {
    const cfg = config({ id, engine: 'mysql', port: 3306, production: true, ...overrides });
    cfg.mysqlCancellationRoute = mysqlCloseOnStopChoice(cfg);
    const conns = new Connections(context(cfg));
    const driver = await conns.driver(cfg);
    driver.transactionState = 'idle';
    return { cfg, conns, driver };
  };
  const { cfg, conns, driver } = await open('idle-close');
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const bound = await conns.queryDriver(scope);
  bound.transactionState = 'idle';
  await conns.withMetadata(cfg, async () => {});
  const metadata = opens.at(-1);
  const idle = () => conns.idleProductionSessions(limit).map(session => session.driver);

  t.mock.timers.tick(limit - 1);
  assert.deepEqual(idle(), []);
  await conns.runInSession(cfg, driver, undefined, async () => {});
  t.mock.timers.tick(1);
  assert.deepEqual(idle(), [bound]);
  t.mock.timers.tick(limit);
  for (const transactionState of ['open', 'unknown', 'manual', undefined]) {
    driver.transactionState = transactionState;
    assert.deepEqual(idle(), [bound], String(transactionState));
  }
  driver.transactionState = 'idle';
  driver.busy = true;
  assert.deepEqual(idle(), [bound]);
  driver.busy = false;
  let finish;
  const running = conns.runInSession(cfg, driver, undefined, () => new Promise(resolve => { finish = resolve; }));
  await sleep(1);
  t.mock.timers.tick(limit);
  assert.deepEqual(idle(), [bound]);
  finish();
  await running;
  t.mock.timers.tick(limit);
  assert.deepEqual(idle(), [driver, bound]);

  // Nothing to report after plain reads. Otherwise the next run stops once, says why, and then opens a new session.
  const epoch = conns.epochs.get(cfg.id);
  conns.closeIdle(cfg.id, driver, false);
  conns.closeIdle(scope, bound, true);
  conns.closeIdleMetadata(limit);
  await sleep(1);
  assert.deepEqual([driver.closed, bound.closed, metadata.closed], [true, true, true]);
  assert.equal(conns.epochs.get(cfg.id), epoch);
  assert.doesNotThrow(() => conns.checkLost(cfg.id));
  assert.throws(() => conns.checkLost(scope), /because it was idle\. No transaction was open\./);
  assert.doesNotThrow(() => conns.checkLost(scope));
  assert.notEqual(await conns.driver(cfg), driver);
  const replacement = await conns.queryDriver(scope);
  assert.notEqual(replacement, bound);
  // A stale choice cannot close the replacement, and a real loss keeps its own message.
  conns.closeIdle(scope, bound, true);
  assert.equal(replacement.closed, false);
  replacement.onLost();
  assert.throws(() => conns.checkLost(scope), /connection was lost/i);

  const development = await open('idle-development', { production: false });
  t.mock.timers.tick(limit * 10);
  assert.deepEqual(development.conns.idleProductionSessions(limit), []);
});

test('opening a new bound session requires verified affinity on production PostgreSQL', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'scoped-pool', production: true });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const before = opens.length;
  await assert.rejects(conns.queryDriver(scope), /unbound SQL editor/i);
  assert.equal(opens.length, before);
});

test('an unknown PostgreSQL endpoint promotion only lets a bound tab finish its retained transaction', async () => {
  const { Connections } = await imported;
  for (const otherWindow of [false, true]) {
    const cfg = config({ id: `bound-pool-promotion-${otherWindow}`, ssl: true });
    const ctx = context(cfg);
    const first = new Connections(ctx), editor = otherWindow ? new Connections(ctx) : first;
    const scope = { cfg, schema: 'shop', document: { isClosed: false } };
    const retained = await first.queryDriver(scope);
    retained.transactionState = 'active';
    await editor.save({ ...cfg, production: true }, undefined, cfg, 'secret');
    await assert.rejects(first.queryDriver(scope), /verify the endpoint session mode/i);
    assert.equal(await first.queryDriver(scope, true), retained);
    retained.transactionState = 'failed';
    assert.equal(await first.queryDriver(scope, true), retained);
    retained.transactionState = 'idle';
    await assert.rejects(first.queryDriver(scope, true), /verify the endpoint session mode/i);
    assert.equal(retained.closed, false);
  }
});

test('production transport is blocked before loading credentials until TCP or socket TLS is explicitly classified', async () => {
  const { Connections } = await imported;
  for (const [engine, host, ssl] of [['mysql', '127.0.0.2', null], ['mariadb', 'localhost', 0], ['postgres', '/var/run/postgresql', undefined]]) {
    const cfg = config({ id: `local-prod-${engine}`, engine, host, ssl, production: true });
    const ctx = context(cfg);
    let credentialReads = 0;
    const get = ctx.secrets.get;
    ctx.secrets.get = async key => { credentialReads++; return get(key); };
    const conns = new Connections(ctx);
    const before = opens.length;
    const refused = host.startsWith('/') ? /saved SSL choice/i : /production TCP.*verified TLS/i;
    await assert.rejects(conns.driver(cfg), refused);
    await assert.rejects(conns.metadata(cfg), refused);
    await assert.rejects(conns.fresh(cfg), refused);
    await assert.rejects(conns.test(cfg), refused);
    assert.equal(credentialReads, 0);
    assert.equal(opens.length, before);

    if (host.startsWith('/')) {
      const deliberate = { ...cfg, ssl: false };
      await assert.rejects(conns.test(deliberate), /requires verified TLS to use a password/i);
      await assert.rejects(conns.save(deliberate, undefined, cfg, 'secret'), /requires verified TLS to use a password/i);
      assert.equal(opens.length, before);
      assert.equal(await conns.test(deliberate, ''), 'secret');
      await conns.save(deliberate, '', cfg, 'secret');
      assert.equal((await conns.driver(conns.list()[0])).cfg.ssl, false);
    } else await assert.rejects(conns.test({ ...cfg, ssl: false }), refused);
    await conns.dispose();
  }
});

test('an existing production plaintext socket never opens with a previously saved password', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'saved-production-plaintext-socket', host: '/var/run/postgresql', ssl: false, production: true });
  const conns = new Connections(context(cfg));
  const before = opens.length;
  try {
    for (const connect of [() => conns.driver(cfg), () => conns.metadata(cfg), () => conns.fresh(cfg)]) {
      await assert.rejects(connect(), /requires verified TLS to use a password/i);
    }
    assert.equal(opens.length, before);
  } finally { await conns.dispose(); }
});

test('remote connections refuse plaintext before retrieving a password, whatever their Production setting', async () => {
  const { Connections } = await imported;
  for (const engine of ['mysql', 'mariadb', 'postgres']) {
    for (const production of [false, true]) {
      const cfg = config({ id: `remote-plaintext-${engine}-${production}`, host: 'db.example', engine, production, ssl: false });
      const ctx = context(cfg);
      const conns = new Connections(ctx);
      ctx.secrets.get = async () => { throw new Error('Credentials read before checking transport'); };
      const before = opens.length;
      const refused = /remote connections require verified TLS/i;
      await assert.rejects(conns.test(cfg), refused);
      await assert.rejects(conns.save(cfg, undefined, cfg), refused);
      await assert.rejects(conns.driver(cfg), refused);
      await assert.rejects(conns.fresh(cfg), refused);
      await assert.rejects(conns.metadata(cfg), refused);
      assert.equal(opens.length, before);
      await conns.dispose();
    }
  }
});

test('a retained remote session rechecks the saved Production setting before running SQL', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'remote-retained', host: 'db.example', ssl: true, production: false });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  try {
    const existing = await conns.driver(cfg);
    ctx.secrets.get = async () => { throw new Error('Credentials read before checking transport'); };
    ctx.state.set('connections', [{ ...cfg, production: undefined }]);
    await assert.rejects(conns.runInSession(cfg, existing, undefined, () => assert.fail('SQL dispatched')), /no saved Production setting/i);
  } finally { await conns.dispose(); }
});

test('unclassified profiles block every connection path before credential lookup, including local endpoints', async () => {
  const { Connections } = await imported;
  const { ProfileStore } = await import('../src/profile-store.ts');
  for (const [host, ssl] of [['db.example', false], ['db.example', true], ['localhost', false], ['localhost', true], ['/var/run/postgresql', false], ['/var/run/postgresql', true]]) {
    const cfg = config({ id: `unclassified-${host.replaceAll('/', '_')}-${ssl}`, host, ssl, production: undefined,
      ...(ssl && host.startsWith('/') ? { tlsServerName: 'db.example' } : {}) });
    const ctx = context(cfg);
    if (ssl) new ProfileStore(ctx.globalStorageUri.fsPath).publish(cfg.id, 1, { ...cfg, profileRevision: 1 });
    const conns = new Connections(ctx);
    try {
      const [visible] = conns.list();
      const saved = conns.profileForEdit(visible);
      assert.equal(saved.production, undefined);
      const getSecret = ctx.secrets.get;
      ctx.secrets.get = async () => assert.fail('Credentials read before checking classification');
      const blocked = /no saved Production setting/i;
      const before = opens.length;
      const scope = { cfg: saved, schema: 'shop', document: { isClosed: false } };
      assert.throws(() => conns.currentProfile(saved), blocked);
      await assert.rejects(conns.driver(saved), blocked);
      await assert.rejects(conns.queryDriver(scope), blocked);
      await assert.rejects(conns.fresh(saved), blocked);
      await assert.rejects(conns.metadata(saved), blocked);
      await assert.rejects(conns.test(saved, 'entered', saved), blocked);
      await assert.rejects(conns.save(saved, 'entered', saved), blocked);
      assert.equal(opens.length, before);

      const classified = { ...saved, production: ssl };
      if (host === 'db.example' && !ssl) {
        ctx.state.set('connections', [classified]);
        await assert.rejects(conns.test(classified, 'entered', saved), /saved connection changed/i);
        ctx.state.set('connections', [cfg]);
        // Classifying a plaintext remote profile does not unblock it: it still needs verified TLS.
        await assert.rejects(conns.test(classified, 'entered', saved), /remote connections require verified TLS/i);
        continue;
      }
      ctx.secrets.get = getSecret;
      const tested = await conns.test(classified, undefined, saved);
      await conns.save(classified, undefined, saved, tested);
      const current = conns.currentProfile(saved);
      assert.equal(current.production, ssl);
      assert.equal((await conns.driver(current)).cfg.ssl, ssl);
    } finally { await conns.dispose(); }
  }
});

test('Edit Connection defaults an unclassified remote profile to Production', async () => {
  const { Connections, promptConnection } = await imported;
  const cfg = config({ id: 'edit-unclassified-remote', engine: 'mysql', host: 'db.example', port: 3306 });
  const conns = new Connections(context(cfg));
  try {
    const state = globalThis.__dbClientConnectionsTest;
    state.picks = ['MySQL', 'Yes', 'accept default', 'accept default'];
    state.inputs = [cfg.name, cfg.host, String(cfg.port), cfg.user, cfg.database, '', 'entered'];
    const old = conns.profileForEdit(cfg);
    const { cfg: draft, password } = await promptConnection(old);
    assert.equal(draft.production, true);
    assert.equal(draft.ssl, true);
    assert.equal(await conns.test(draft, password, old), 'secret');
  } finally { await conns.dispose(); }
});

test('closing a bound tab and removing its profile waits for the same dispatched operation', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'teardown-in-flight' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const driver = await conns.queryDriver(scope);
  let enter, resume;
  const entered = new Promise(resolve => { enter = resolve; });
  const resumed = new Promise(resolve => { resume = resolve; });
  const dispatched = conns.runInSession(cfg, driver, scope, async () => {
    enter();
    await resumed;
    assert.equal(driver.closed, false);
    return 'committed';
  });
  await entered;
  scope.document.isClosed = true;
  const closed = conns.closeQuery(scope);
  const duplicate = conns.closeQuery(scope);
  const removed = conns.remove(cfg);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(driver.closed, false);
  assert.ok(conns.list().some(saved => saved.id === cfg.id));
  await assert.rejects(conns.runInSession(cfg, driver, scope, async () => assert.fail('a new statement was dispatched')));
  resume();
  assert.equal(await dispatched, 'committed');
  await Promise.all([closed, duplicate, removed]);
  assert.equal(driver.closed, true);
  assert.equal(conns.isCurrentSession(cfg, driver, scope), false);
  assert.deepEqual(conns.list(), []);
});

test('stopping during metadata setup drops only that connection and allows a retry', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'stopped-metadata-setup', engine: 'mysql' });
  const conns = new Connections(context(cfg));
  const retained = await conns.driver(cfg);
  retained.transactionState = 'active';
  const control = new AbortController();
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { resume = resolve; });
  const fixture = globalThis.__dbClientConnectionsTest;
  fixture.queryWait = (driver, sql) => {
    if (driver.cfg.id === cfg.id && sql === driver.setup) {
      entered(driver);
      return waiting;
    }
  };
  try {
    const opening = conns.metadata(cfg, control.signal);
    const metadata = await started;
    control.abort(new Error('Request stopped'));
    await assert.rejects(opening, /request stopped/i);
    assert.equal(metadata.aborts, 1);
    assert.equal(await conns.driver(cfg), retained);
    assert.equal(await retained.transactionStatus(), 'active');
    assert.equal(retained.aborts, undefined);
    delete fixture.queryWait;
    assert.notEqual(await conns.metadata(cfg), metadata);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(metadata.aborts, 1);
  } finally {
    delete fixture.queryWait;
    resume();
    await conns.dispose();
  }
});

test('a driver that opens after Stop is aborted without replacing the retry session', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'stopped-late-open' });
  const conns = new Connections(context(cfg));
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const control = new AbortController();
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { resume = resolve; });
  const fixture = globalThis.__dbClientConnectionsTest;
  fixture.openWait = driver => {
    if (driver.cfg.id === cfg.id) {
      entered(driver);
      return waiting;
    }
  };
  try {
    const opening = conns.queryDriver(scope, false, control.signal);
    const stale = await started;
    control.abort(new Error('Request stopped'));
    await assert.rejects(opening, /request stopped/i);
    assert.equal(conns.hasQuerySession(scope), false);
    delete fixture.openWait;
    const next = await conns.queryDriver(scope);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stale.aborts, 1);
    assert.equal(stale.schema, undefined);
    assert.equal(conns.isCurrentSession(cfg, next, scope), true);
  } finally {
    delete fixture.openWait;
    resume();
    await conns.dispose();
  }
});

test('an uncertain outcome follows the saved profile when a bound tab is reopened', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'uncertain-close' });
  const conns = new Connections(context(cfg));
  const close = { cfg, schema: 'shop', document: { isClosed: false } };
  await conns.queryDriver(close);
  await conns.closeQuery(close);
  conns.recordUnknownOutcome(cfg, 'Check what committed before trying again.');
  const retry = { ...close, document: { isClosed: false } };
  assert.throws(() => conns.checkLost(retry), /Check what committed/);
  assert.doesNotThrow(() => conns.checkLost(retry));
});

test('every PostgreSQL catalog route uses acknowledged read-only transactions and transaction-local settings', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const unknown = config({ id: 'metadata-pool', production: true });
  const development = config({ id: 'metadata-development' });
  const verified = config({ id: 'metadata-direct', ssl: true, postgresSessionAffinity: postgresIsolationApproval(unknown) });
  const mysql = config({ id: 'metadata-mysql', engine: 'mysql' });
  state.configureMetadata = (driver, local) => {
    assert.equal(local, true);
    driver.queries.push('LOCAL settings');
  };
  try {
    for (const cfg of [unknown, development, verified]) {
      const conns = new Connections(context(cfg));
      try {
        const metadata = await conns.metadata(cfg);
        assert.deepEqual(metadata.queries, []);
        const result = await conns.withMetadata(cfg, async driver => {
          assert.equal(driver, metadata);
          assert.deepEqual(driver.queries, ['BEGIN READ ONLY', 'LOCAL settings']);
          return 'catalog';
        });
        assert.equal(result, 'catalog');
        assert.deepEqual(metadata.queries, ['BEGIN READ ONLY', 'LOCAL settings', 'ROLLBACK']);
      } finally { await conns.dispose(); }
    }
  } finally { state.configureMetadata = undefined; }
  const conns = new Connections(context(mysql));
  try {
    const metadata = await conns.metadata(mysql);
    assert.deepEqual(metadata.queries, [metadata.setup]);
  } finally { await conns.dispose(); }
});

test('approving a fingerprint on a legacy CA profile requires re-entering its password', async () => {
  const { Connections } = await imported;
  const old = config({ id: 'legacy-ca', ssl: true, ca: '/private.pem', passwordKey: undefined });
  const ctx = context(old, 'existing');
  const conns = new Connections(ctx);
  const next = { ...old, caFingerprint: '1'.repeat(64) };
  const before = opens.length;
  await assert.rejects(conns.test(next, undefined, old), /enter a password/i);
  assert.equal(opens.length, before);
  const previousPassword = await conns.test(next, 'reentered', old);
  await conns.save(next, 'reentered', old, previousPassword);
  const [saved] = conns.list();
  assert.equal(saved.caFingerprint, next.caFingerprint);
  assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, 'reentered')]]);
});

test('an explicitly changed password is stored after testing the draft', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'password-change' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);
  const edited = config({ id: cfg.id, name: 'Renamed' });
  const testedSavedPassword = await conns.test(edited, 'new-secret');

  assert.equal(testedSavedPassword, 'secret');
  await conns.save(edited, 'new-secret', cfg, testedSavedPassword);
  assert.equal(retained.closed, true);
  const saved = conns.list()[0];
  assert.ok(saved.passwordKey);
  assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, 'new-secret')]]);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);
  assert.equal((await conns.driver(saved)).password, 'new-secret');
});

test('a new PostgreSQL profile can test, save, and reconnect with its entered password', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'new-postgres-profile', passwordKey: undefined });
  const ctx = context(cfg, null);
  ctx.state.set('connections', []);
  const conns = new Connections(ctx);
  try {
    const tested = await conns.test(cfg, 'synthetic-new-password', undefined);
    await conns.save(cfg, 'synthetic-new-password', undefined, tested);
    const saved = conns.list()[0];
    assert.ok(saved.passwordKey);
    assert.equal((await conns.driver(saved)).password, 'synthetic-new-password');
  } finally { await conns.dispose(); }
});

test('a changed credential destination requires deliberate input before testing or saving', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'retarget-password' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const start = opens.length;
  for (const destination of [
    { engine: 'mysql' }, { host: 'db.example', ssl: true, production: false }, { port: 6432 }, { user: 'another' }, { ssl: true }, { ca: '/other.pem' },
  ]) {
    const edited = { ...cfg, ...destination };
    await assert.rejects(conns.test(edited, undefined, cfg), /enter a password/i);
    await assert.rejects(conns.save(edited, undefined, cfg), /enter a password/i);
  }
  assert.equal(opens.length, start);
  assert.equal((await conns.driver(cfg)).password, 'secret');

  const edited = { ...cfg, host: 'db.example', ssl: true, production: false };
  const tested = await conns.test(edited, '', cfg);
  assert.equal(opens.at(-1).password, '');
  const store = ctx.secrets.store;
  ctx.secrets.store = async (key, value) => {
    await store(key, value);
    assert.equal(conns.list()[0].host, cfg.host);
    assert.equal(ctx.secretValues.get(key), credential(edited, ''));
    assert.equal(ctx.secretValues.get(credentialKey(cfg)), credential(cfg, 'secret'));
  };
  await conns.save(edited, '', cfg, tested);
  assert.equal(ctx.secretValues.has(credentialKey(cfg)), false);
  assert.equal((await conns.driver(conns.list()[0])).password, '');
});

test('a failed superseded-secret deletion is retried without deleting the new live credential', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'durable-secret-cleanup' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const oldKey = credentialKey(cfg);
  const remove = ctx.secrets.delete;
  ctx.secrets.delete = async key => {
    if (key === oldKey) throw new Error('SecretStorage unavailable');
    return remove(key);
  };
  try {
    await conns.save({ ...cfg, name: 'Rotated' }, 'new-secret', cfg, 'secret');
    const saved = conns.list()[0];
    const newKey = credentialKey(saved);
    assert.equal(ctx.secretValues.has(oldKey), true);
    assert.equal(ctx.secretValues.get(newKey), credential(saved, 'new-secret'));
    ctx.secrets.delete = remove;
    const retrying = new Connections(ctx);
    await new Promise(resolve => setImmediate(resolve));
    await retrying.dispose();
    assert.equal(ctx.secretValues.has(oldKey), false);
    assert.equal(ctx.secretValues.get(newKey), credential(saved, 'new-secret'));
  } finally {
    ctx.secrets.delete = remove;
    await conns.dispose();
  }
});

test('rotating a legacy password removes the unsuffixed legacy key after versioning', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'legacy-rotation', passwordKey: undefined });
  const ctx = context(cfg, 'legacy-secret');
  const conns = new Connections(ctx);
  try {
    await conns.save({ ...cfg, name: 'Versioned' }, 'new-secret', cfg);
    const saved = conns.list()[0];
    assert.equal(ctx.secretValues.has(`dbClient.password.${cfg.id}`), false);
    assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, 'new-secret')]]);
  } finally { await conns.dispose(); }
});

test('two hosts keep both credential generations until a profile rotation is confirmed', async t => {
  const { Connections } = await imported;
  for (const rollback of [false, true]) {
    const cfg = config({ id: `rotation-fault-${rollback}`, ssl: true, production: true });
    const ctx = context(cfg), otherContext = context(cfg);
    otherContext.secrets = ctx.secrets;
    const writer = new Connections(ctx);
    let reader;
    try {
      await writer.save(cfg, undefined, cfg);
      const old = writer.list()[0];
      const oldKey = credentialKey(old);
      const dir = join(ctx.globalStorageUri.fsPath, 'connection-profiles', createHash('sha256').update(cfg.id).digest('hex'));
      const nextPath = join(dir, '2.json');
      const open = fs.openSync;
      const fault = t.mock.method(fs, 'openSync', (filename, flags, ...args) => {
        if (filename === dir && flags === 'r' && fs.existsSync(nextPath)) throw Object.assign(new Error('test directory flush failed'), { code: 'EIO' });
        return open(filename, flags, ...args);
      });
      syncBuiltinESMExports();
      let next, newKey;
      try {
        await assert.rejects(writer.save({ ...old, production: false }, 'new-secret', old, 'secret'), /could not be confirmed on disk/i);
        next = JSON.parse(readFileSync(nextPath, 'utf8')).cfg;
        newKey = credentialKey(next);
        reader = new Connections(otherContext);
        await reader.retrySecretCleanup();
        assert.throws(() => reader.currentProfile(next), /could not be confirmed on disk/i);
        assert.equal(ctx.secretValues.get(oldKey), credential(old, 'secret'));
        assert.equal(ctx.secretValues.get(newKey), credential(next, 'new-secret'));
        if (rollback) rmSync(nextPath);
      } finally { fault.mock.restore(); syncBuiltinESMExports(); }
      await reader.retrySecretCleanup();
      const kept = rollback ? old : next;
      assert.equal(reader.list()[0].production, rollback);
      assert.deepEqual([...ctx.secretValues], [[credentialKey(kept), credential(kept, rollback ? 'secret' : 'new-secret')]]);
    } finally { await Promise.all([writer.dispose(), reader?.dispose()]); }
  }
});

test('a confirmed profile reports compaction trouble and can retire the previous credential', async t => {
  const { Connections } = await imported;
  const cfg = config({ id: 'compaction-fault' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const state = globalThis.__dbClientConnectionsTest;
  state.warnings = [];
  try {
    await conns.save(cfg, undefined, cfg);
    const old = conns.list()[0];
    const dir = join(ctx.globalStorageUri.fsPath, 'connection-profiles', createHash('sha256').update(cfg.id).digest('hex'));
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (source, target) => {
      if (target === join(dir, '1.json')) throw Object.assign(new Error('test compaction failed'), { code: 'EIO' });
      return rename(source, target);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(await conns.save({ ...old, name: 'Rotated' }, 'new-secret', old, 'secret'), true);
      assert.match(state.warnings.at(-1), /could not finish removing old profile settings/i);
      const saved = conns.list()[0];
      assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, 'new-secret')]]);
      assert.equal(JSON.parse(readFileSync(join(dir, '1.json'), 'utf8')).cfg.name, old.name);
    } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  } finally {
    state.warnings = undefined;
    await conns.dispose();
  }
});

test('cleanup tolerates vault read failures, honors live generations, and preserves competing records', async () => {
  const { SecretCleanupStore } = await import('../src/secret-cleanup-store.ts');
  const storage = mkdtempSync(join(tmpdir(), 'db-client-cleanup-test-'));
  trustStorage(storage);
  try {
    const first = new SecretCleanupStore(storage), second = new SecretCleanupStore(storage);
    const values = new Map([['dbClient.credential.race.generation', 'vault-only']]);
    let reads = 0;
    const secrets = {
      get: async () => { reads++; throw new Error('transient vault read failure'); },
      delete: async key => { values.delete(key); },
    };
    const foreignRecord = '00000000-0000-4000-8000-000000000001';
    mkdirSync(join(storage, 'credential-cleanup'), { recursive: true });
    writeFileSync(join(storage, 'credential-cleanup', `${foreignRecord}.json`), JSON.stringify({
      id: 'foreign', key: 'dbClient.credential.foreign.generation', generation: 'generation', kind: 'staged', state: 'inflight',
      owner: { host: 'another-host', pid: 1, token: 'foreign-owner' }, record: foreignRecord,
    }));
    values.set('dbClient.credential.foreign.generation', 'vault-only');
    await first.retry(() => ({ revision: 0, confirmed: true, keys: [] }), secrets);
    assert.equal(values.has('dbClient.credential.foreign.generation'), true);
    let live = [];
    first.enqueue('race', 'dbClient.credential.race.generation', 2, 'generation');
    live = ['dbClient.credential.race.generation'];
    await first.retry(id => ({ revision: 2, confirmed: true, keys: id === 'race' ? live : [] }), secrets);
    assert.equal(values.has('dbClient.credential.race.generation'), true);
    assert.equal(reads, 0, 'cleanup must not read credential material before an idempotent delete');

    live = [];
    const staged = second.begin('race', 'dbClient.credential.race.generation', 'generation');
    const competing = first.enqueue('race', 'dbClient.credential.race.generation', 2, 'generation');
    assert.notEqual(staged, competing);
    assert.equal(await first.retry(() => ({ revision: 2, confirmed: true, keys: [] }), secrets), 0);
    assert.equal(values.has('dbClient.credential.race.generation'), true);
    second.markPending(staged);
    await first.retry(() => ({ revision: 2, confirmed: true, keys: [] }), secrets);
    assert.equal(values.has('dbClient.credential.race.generation'), false);
  } finally { rmSync(storage, { recursive: true, force: true }); }
});

test('cleanup boot errors are non-fatal and leave the vault untouched', async () => {
  const { SecretCleanupStore } = await import('../src/secret-cleanup-store.ts');
  const storage = mkdtempSync(join(tmpdir(), 'db-client-cleanup-boot-test-'));
  try {
    writeFileSync(join(storage, 'credential-cleanup'), 'not a directory');
    const store = new SecretCleanupStore(storage);
    await assert.doesNotReject(store.retry(() => ({ revision: 0, confirmed: true, keys: [] }), { delete: async () => assert.fail('must not delete') }));
  } finally { rmSync(storage, { recursive: true, force: true }); }
});

test('changing the destination on a retry clears the password entered for the previous target', async () => {
  const { Connections, reviseConnection } = await imported;
  const cfg = config({ id: 'retry-password', production: false });
  const draft = { cfg: { ...cfg }, password: 'first-input' };
  const state = globalThis.__dbClientConnectionsTest;
  // The host change clears Production, so Retry asks for it again before testing.
  state.picks = ['Host', 'Retry Connection', 'No'];
  state.inputs = ['localhost'];
  assert.equal(await reviseConnection(draft, cfg), true);
  assert.equal(draft.password, undefined);
  assert.equal(draft.cfg.production, false);
  const conns = new Connections(context(cfg));
  await assert.rejects(conns.test(draft.cfg, draft.password, cfg), /enter a password/i);

  state.picks = ['Password', 'Retry Connection'];
  state.inputs = [''];
  assert.equal(await reviseConnection(draft, cfg), true);
  await conns.test(draft.cfg, draft.password, cfg);
  assert.equal(opens.at(-1).password, '');
});

test('a new connection asks for its password again after a retry changes the destination', async () => {
  const { Connections, reviseConnection } = await imported;
  const draft = { cfg: config({ id: 'new-retry-password', production: false, passwordKey: undefined }), password: 'first-input' };
  const state = globalThis.__dbClientConnectionsTest;
  state.picks = ['Host', 'Retry Connection', 'No'];
  state.inputs = ['localhost'];
  assert.equal(await reviseConnection(draft), true);
  assert.equal(draft.password, undefined);
  const conns = new Connections(context(config({ id: 'another-saved-connection' })));
  const opened = opens.length;
  await assert.rejects(conns.test(draft.cfg, draft.password), /enter a password/i);
  await assert.rejects(conns.save(draft.cfg, draft.password), /enter a password/i);
  assert.equal(opens.length, opened);

  state.picks = ['Password', 'Retry Connection'];
  state.inputs = ['second-input'];
  assert.equal(await reviseConnection(draft), true);
  await conns.test(draft.cfg, draft.password);
  assert.equal(opens.at(-1).password, 'second-input');
});

test('testing a MySQL production draft reports when the login cannot verify its sessions, without blocking', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'mysql-attrs', engine: 'mysql', port: 3306, production: true });
  const conns = new Connections(context(cfg));
  const checked = [];
  state.schemaForConfirmation = async (driver, metadata) => {
    checked.push([driver, metadata]);
    if (state.attrsDenied) throw new Error('Could not verify the original MySQL session.', { cause: new Error('SELECT command denied') });
    return 'app';
  };
  try {
    for (const [production, denied, expected] of [[true, true, ['The connection test could not verify the SQL session.']], [true, false, []], [false, true, []]]) {
      state.attrsDenied = denied;
      checked.length = 0;
      const before = opens.length;
      const warnings = [];
      assert.equal(await conns.test({ ...cfg, production }, undefined, cfg, w => warnings.push(w)), 'secret');
      assert.deepEqual(warnings, expected);
      const opened = opens.slice(before);
      assert.equal(opened.length, production ? 2 : 1);
      assert.ok(opened.every(d => d.closed));
      if (production) assert.deepEqual(checked, [[opened[0], opened[1]]]);
    }
  } finally {
    state.schemaForConfirmation = undefined;
    await conns.dispose();
  }
});

test('cancelling or timing out a post-login profile test closes both sessions and allows a retry', async ({ mock }) => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'bounded-profile-test', engine: 'mysql', port: 3306, production: true });
  const conns = new Connections(context(cfg));
  const warnings = [];
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const cancel of [true, false]) {
      const before = opens.length;
      const controller = new AbortController();
      let verifying;
      const started = new Promise(resolve => { verifying = resolve; });
      state.schemaForConfirmation = () => { verifying(); return new Promise(() => {}); };
      const testing = conns.test(cfg, undefined, cfg, warning => warnings.push(warning), controller.signal);
      await started;
      if (cancel) controller.abort(new Error('cancelled by user'));
      else mock.timers.tick(30_000);
      await assert.rejects(testing, cancel ? /cancelled by user/ : /test timed out/i);
      assert.deepEqual(opens.slice(before).map(d => d.aborts), [1, 1]);
      assert.deepEqual(warnings, []);
    }
    state.schemaForConfirmation = async () => 'app';
    assert.equal(await conns.test(cfg, undefined, cfg, warning => warnings.push(warning)), 'secret');
  } finally {
    state.schemaForConfirmation = undefined;
    await conns.dispose();
  }
});

test('obsolete catalog work stops its metadata session and queued obsolete work never runs', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'obsolete-catalog', engine: 'mysql' });
  const conns = new Connections(context(cfg));
  const cancelled = new AbortController();
  const queued = new AbortController();
  try {
    let ready;
    const acquired = new Promise(resolve => { ready = resolve; });
    const first = conns.withMetadata(cfg, driver => { ready(driver); return new Promise(() => {}); }, cancelled.signal);
    const driver = await acquired;
    const second = conns.withMetadata(cfg, async () => assert.fail('obsolete catalog query dispatched'), queued.signal);
    queued.abort();
    cancelled.abort();
    await assert.rejects(first, { name: 'AbortError' });
    await assert.rejects(second, { name: 'AbortError' });
    assert.notEqual(await conns.withMetadata(cfg, async d => d), driver);
    assert.equal(driver.aborts, 1);
  } finally { await conns.dispose(); }
});

test('superseded catalog work that finishes promptly keeps its metadata connection', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'superseded-catalog' });
  const conns = new Connections(context(cfg));
  let release, finish;
  try {
    let opened;
    const opening = new Promise(resolve => { opened = resolve; });
    state.openWait = driver => {
      if (driver.cfg.id !== cfg.id) return;
      opened(driver);
      return new Promise(resolve => { release = resolve; });
    };
    const first = new AbortController();
    const firstRequest = conns.withMetadata(cfg, async () => assert.fail('superseded catalog work ran'), first.signal);
    const driver = await opening;
    first.abort();
    await assert.rejects(firstRequest, { name: 'AbortError' });
    delete state.openWait;
    release();

    let acquired;
    const running = new Promise(resolve => { acquired = resolve; });
    const second = new AbortController();
    const secondRequest = conns.withMetadata(cfg, d => { acquired(d); return new Promise(resolve => { finish = resolve; }); }, second.signal);
    assert.equal(await running, driver);
    second.abort();
    await assert.rejects(secondRequest, { name: 'AbortError' });
    finish();
    assert.equal(await conns.withMetadata(cfg, async d => d), driver);
    assert.equal(driver.aborts, undefined);
    assert.deepEqual(driver.queries, ['BEGIN READ ONLY', 'ROLLBACK', 'BEGIN READ ONLY', 'ROLLBACK']);
  } finally {
    delete state.openWait;
    release?.();
    finish?.();
    await conns.dispose();
  }
});

test('catalog work cannot dispatch after a profile retarget during setup', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'catalog-retarget', engine: 'mysql' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const state = globalThis.__dbClientConnectionsTest;
  state.queryWait = async () => { ctx.state.set('connections', [{ ...cfg, port: cfg.port + 1 }]); };
  try {
    await assert.rejects(conns.withMetadata(cfg, async () => assert.fail('stale catalog request')), /changed/i);
  } finally { state.queryWait = undefined; await conns.dispose(); }
});

test('a pooled metadata session is evicted when its rollback acknowledgement is lost', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'metadata-rollback-unknown' });
  const conns = new Connections(context(cfg));
  let first;
  state.rollbackFailure = () => new Error('rollback acknowledgement lost');
  try {
    await assert.rejects(conns.withMetadata(cfg, async driver => { first = driver; return 'done'; }), /rollback acknowledgement lost/i);
    assert.equal(first.aborts, 1);
    state.rollbackFailure = undefined;
    const second = await conns.withMetadata(cfg, async driver => driver);
    assert.notEqual(second, first);
  } finally {
    state.rollbackFailure = undefined;
    await conns.dispose();
  }
});

test('production catalog notifications hide database diagnostics and retain trusted guidance', async () => {
  const { Connections, Navigator } = await imported;
  const { ConnectionActionError } = await import('../src/connection-error.ts');
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'private-catalog', production: true });
  const conns = new Connections(context(cfg));
  const errors = state.errors = [];
  try {
    const navigator = new Navigator(conns, '/media');
    const [root] = navigator.getRoots();
    state.schemas = async () => {
      throw new Error('Database diagnostic fixture', { cause: new Error('Nested diagnostic fixture') });
    };
    assert.equal(await navigator.getChildren(root), undefined);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /refresh schemas.*check the connection settings and catalog permissions/i);
    assert.doesNotMatch(errors[0], /diagnostic fixture/i);

    state.schemas = async () => {
      throw new ConnectionActionError('The catalog display limit was reached.', { cause: new Error('Private fixture') });
    };
    await navigator.getChildren(root);
    assert.equal(errors[1], 'The catalog display limit was reached.');

    const cancelled = new AbortController();
    state.schemas = async () => { cancelled.abort(); throw cancelled.signal.reason; };
    await navigator.getChildren(root, false, cancelled.signal);
    assert.equal(errors.length, 2);
  } finally {
    state.schemas = state.errors = undefined;
    await conns.dispose();
  }
});

test('acknowledging an unknown result in a different tab preserves the affected session gate', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'unknown-result-across-tabs' });
  const conns = new Connections(context(cfg));
  try {
    const affected = { cfg };
    const other = { cfg, schema: 'shop', document: { isClosed: false } };
    const driver = await conns.queryDriver(other);
    driver.onLost();
    conns.recordUnknownOutcome(cfg, 'Bound session completion unknown', affected);
    assert.throws(() => conns.checkLost(other), /completion unknown\s+The connection was lost/);
    assert.doesNotThrow(() => conns.checkLost(other));
    assert.throws(() => conns.checkLost(affected), /completion unknown/);
    assert.doesNotThrow(() => conns.checkLost(affected));

    conns.recordUnknownOutcome(cfg, 'Shared session completion unknown');
    assert.throws(() => conns.checkLost(affected), /completion unknown/);
    conns.markLost(cfg.id);
    assert.throws(() => conns.checkLost(cfg.id), /completion unknown\s+The connection was lost/);
    assert.doesNotThrow(() => conns.checkLost(cfg.id));
  } finally { await conns.dispose(); }
});

test('moving a retry draft to a local host asks for Production again with Yes preselected', async () => {
  const { reviseConnection } = await imported;
  const cfg = config({ id: 'retry-local', host: 'db.example', production: false });
  const draft = { cfg: { ...cfg } };
  const state = globalThis.__dbClientConnectionsTest;
  state.picks = ['Host', 'Retry Connection'];
  state.inputs = ['localhost'];
  assert.equal(await reviseConnection(draft, cfg), false, 'escaping the Production prompt must not retry an unclassified draft');
  assert.equal(draft.cfg.production, undefined);
  state.picks = ['Retry Connection', 'accept default'];
  assert.equal(await reviseConnection(draft, cfg), true);
  assert.equal(draft.cfg.production, true);
});

test('a missing versioned password can only be replaced by an explicit credential', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'missing-version', passwordKey: 'no-longer-in-storage' });
  const conns = new Connections(context(cfg));
  await assert.rejects(conns.test(cfg, undefined, cfg), /saved password is unavailable/i);
  await assert.rejects(conns.driver(cfg), /saved password is unavailable/i);
  const tested = await conns.test(cfg, '', cfg);
  assert.equal(tested, null);
  await conns.save(cfg, '', cfg, tested);
  assert.equal((await conns.driver(conns.list()[0])).password, '');
});

test('SecretStorage authorizes a password only for its original profile and transport', async () => {
  const { Connections } = await imported;
  const original = config({ id: 'verified-credential', ssl: true, ca: '/approved.pem', caFingerprint: 'first' });
  const before = opens.length;
  for (const cfg of [{ ...original, host: 'other.example', production: false }, { ...original, caFingerprint: 'second' }, { ...original, id: 'another-profile' }]) {
    const ctx = context(cfg);
    ctx.secretValues.set(credentialKey(cfg), credential(original, 'fixture-value'));
    const conns = new Connections(ctx);
    await assert.rejects(conns.fresh(cfg), /could not be verified/i);
    await assert.rejects(conns.test(cfg), /could not be verified/i);
    await conns.dispose();
  }
  assert.equal(opens.length, before);
});

test('legacy stored passwords require re-entry and a missing legacy secret still means empty', async () => {
  const { Connections } = await imported;
  const missing = config({ id: 'legacy-missing', passwordKey: undefined });
  const passwordless = new Connections(context(missing, null));
  assert.equal((await passwordless.driver(missing)).password, '');
  await passwordless.dispose();
  for (const key of [undefined, 'previous-version']) {
    const cfg = config({ id: `legacy-secret-${key}`, passwordKey: key });
    const ctx = context(cfg, null);
    const legacy = `dbClient.password.${cfg.id}${key ? '.' + key : ''}`;
    ctx.secretValues.set(legacy, key ? 'fixture-value' : '');
    const conns = new Connections(ctx);
    await assert.rejects(conns.fresh(cfg), /choose Enter Password/i);
    const tested = await conns.test(cfg, '', cfg);
    await conns.save(cfg, '', cfg, tested);
    const [saved] = conns.list();
    assert.equal((await conns.driver(saved)).password, '');
    assert.deepEqual([...ctx.secretValues], [[credentialKey(saved), credential(saved, '')]]);
    await conns.dispose();
  }
});

test('drafts cannot overwrite a Production change, including during confirmation and session teardown', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'production-race' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);
  const markProduction = () => ctx.state.set('connections', [{ ...cfg, production: true }]);
  const edited = { ...cfg, host: 'db.example', ssl: true, production: false };
  const expectConflict = /current settings, including Production/;
  await assert.rejects(conns.save(edited, 'explicit', cfg, 'secret', async () => {
    markProduction();
    return true;
  }), expectConflict);
  assert.equal(conns.list()[0].production, true);
  assert.equal(retained.closed, false);
  const before = opens.length;
  await assert.rejects(conns.test(cfg, undefined, cfg), expectConflict);
  assert.equal(opens.length, before);

  ctx.state.set('connections', [cfg]);
  const close = retained.close;
  retained.close = async () => { markProduction(); await close(); };
  await assert.rejects(conns.save(edited, 'explicit', cfg, 'secret'), expectConflict);
  assert.equal(conns.list()[0].production, true);
  assert.equal(conns.list()[0].host, cfg.host);
  assert.deepEqual([...ctx.secretValues.values()], [credential(cfg, 'secret')]);
});

test('a second window rejects a stale edit even before its cached profile sees the Production change', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'two-window-production', ssl: true });
  const updatedContext = context(cfg);
  const staleContext = context(cfg);
  const updated = new Connections(updatedContext);
  const stale = new Connections(staleContext);

  const get = staleContext.secrets.get;
  let started, resume;
  const waiting = new Promise(resolve => { started = resolve; });
  const resumed = new Promise(resolve => { resume = resolve; });
  staleContext.secrets.get = async key => { started(); await resumed; return get(key); };
  const rejected = assert.rejects(stale.save({ ...cfg, name: 'stale rename' }, undefined, cfg, 'secret'), /Production/);
  await waiting;
  try { await updated.save({ ...cfg, production: true }, undefined, cfg, 'secret'); }
  finally { resume(); }
  await rejected;
  assert.equal(staleContext.state.get('connections')[0].production, false);
  assert.equal(stale.currentProfile(cfg).production, true);
  assert.equal(stale.list()[0].name, cfg.name);

  const latest = updated.currentProfile(cfg);
  await updated.save({ ...latest, production: false }, undefined, latest, 'secret');
  assert.equal(!!stale.currentProfile(cfg).production, false);
  const directory = join(updatedContext.globalStorageUri.fsPath, 'connection-profiles');
  writeFileSync(join(directory, readdirSync(directory)[0], '2.json'), 'corrupt');
  assert.throws(() => stale.currentProfile(cfg), /could not be verified/i);
});

test('one unreadable profile record hides only that profile, never a legacy copy of it', async () => {
  const { ProfileStore } = await import('../src/profile-store.ts');
  const storage = mkdtempSync(join(tmpdir(), 'db-client-store-test-'));
  try {
    const store = new ProfileStore(storage);
    const a = config({ id: 'a', profileRevision: 1 }), b = config({ id: 'b', profileRevision: 1 });
    store.publish('a', 1, a);
    store.publish('b', 1, b);
    writeFileSync(join(storage, 'connection-profiles', createHash('sha256').update('b').digest('hex'), '1.json'), '{');
    assert.deepEqual(store.list([{ ...b, host: 'legacy.example' }]).map(cfg => cfg.id), ['a']);
    assert.throws(() => store.read('b'), /could not be verified/);
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});

test('a failed profile update retains the old profile and credential and removes the staged key', async () => {
  const { Connections } = await imported;
  for (const production of [true, false]) {
    const cfg = config({ id: `publication-${production}`, production });
    const ctx = context(cfg);
    const conns = new Connections(ctx);
    const root = join(ctx.globalStorageUri.fsPath, 'connection-profiles');
    const store = ctx.secrets.store;
    ctx.secrets.store = async (key, value) => {
      await store(key, value);
      mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
      writeFileSync(root, 'unwritable profile directory');
    };
    await assert.rejects(conns.save({ ...cfg, ssl: true, production: !production }, 'new-secret', cfg, 'secret'), /could not be verified/i);
    rmSync(root);
    assert.equal(conns.currentProfile(cfg).production, production);
    assert.equal(new Connections(context(cfg)).currentProfile(cfg).production, production);
    assert.deepEqual([...ctx.secretValues.values()], [credential(cfg, 'secret')]);
  }
});

test('a staged credential survives a failed cleanup and is retried after the host restarts', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'durable-staged-cleanup' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const profilePath = join(ctx.globalStorageUri.fsPath, 'connection-profiles');
  const store = ctx.secrets.store;
  const remove = ctx.secrets.delete;
  ctx.secrets.store = async (key, value) => {
    await store(key, value);
    mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
    writeFileSync(profilePath, 'unwritable profile directory');
  };
  ctx.secrets.delete = async () => { throw new Error('SecretStorage unavailable'); };
  try {
    await assert.rejects(conns.save({ ...cfg, name: 'Failed' }, 'new-secret', cfg, 'secret'), /could not be verified/i);
    const staged = [...ctx.secretValues.keys()].find(key => key !== credentialKey(cfg));
    assert.ok(staged, 'the staged credential must remain durable when cleanup is unavailable');
    const persisted = persistedText(ctx.globalStorageUri.fsPath);
    assert.ok(persisted.every(value => !value.includes('secret') && !value.includes('new-secret')),
      'cleanup intent must not persist credential material');
    rmSync(profilePath);
    ctx.secrets.delete = remove;
    const retrying = new Connections(ctx);
    await new Promise(resolve => setImmediate(resolve));
    await retrying.dispose();
    assert.equal(ctx.secretValues.has(staged), false);
    assert.equal(ctx.secretValues.get(credentialKey(cfg)), credential(cfg, 'secret'));
  } finally {
    ctx.secrets.store = store;
    ctx.secrets.delete = remove;
    try { rmSync(profilePath); } catch {}
    await conns.dispose();
  }
});

test('an unverified save retains both credentials until explicit deletion and grants approval only in the reviewing host', async () => {
  const { Connections } = await imported;
  const { mysqlCancellationApproval } = await import('../src/operation-target.ts');
  const cfg = config({ id: 'visible-only-profile', engine: 'mysql', port: 3306, ssl: true });
  cfg.mysqlCancellationRoute = mysqlCancellationApproval(cfg);
  const ctx = context(cfg);
  Object.assign(ctx.globalStorageUri, { scheme: 'remote-test', authority: 'fixture' });
  const one = new Connections(ctx);
  const two = new Connections(ctx);
  const state = globalThis.__dbClientConnectionsTest;
  const warnings = state.warnings = [];
  try {
    const unverified = one.list()[0];
    assert.equal(unverified.production, true);
    assert.equal(unverified.mysqlCancellationRoute, undefined);
    const old = one.profileForEdit(unverified);
    assert.equal(old.production, false);
    assert.equal(old.mysqlCancellationRoute, cfg.mysqlCancellationRoute);
    const unverifiedSession = await one.driver(unverified);
    assert.equal(await one.save(old, undefined, old, 'secret', async () => false), false);
    assert.equal(unverifiedSession.closed, false);

    await one.save({ ...old, name: 'Reviewed' }, 'next-password', old, 'secret');
    assert.equal(unverifiedSession.closed, true);
    const reviewed = one.list()[0];
    assert.equal(one.currentProfile(reviewed).production, false);
    assert.equal(reviewed.mysqlCancellationRoute, cfg.mysqlCancellationRoute);
    assert.ok(ctx.secretValues.has(credentialKey(old)) && ctx.secretValues.has(credentialKey(reviewed)));
    assert.deepEqual(ctx.state.get('connections'), [cfg]);
    assert.match(warnings[0], /previous credentials were retained/i);

    const unreviewed = two.list()[0];
    assert.throws(() => two.currentProfile(reviewed), /connection has changed/i);
    assert.equal(two.currentProfile(unreviewed).production, true);
    assert.equal(unreviewed.mysqlCancellationRoute, undefined);
    const draft = two.profileForEdit(unreviewed);
    await two.save({ ...draft, name: 'Other window' }, undefined, draft, 'next-password');
    assert.equal(two.list()[0].production, false);
    const updated = one.list()[0];
    assert.equal(updated.production, true);
    assert.equal(updated.mysqlCancellationRoute, undefined);
    const verified = new Set();
    ctx.secrets.get = async key => {
      assert.equal(ctx.secretValues.has(key), false, 'read back only after removing the credential');
      verified.add(key);
    };
    await one.remove(updated);
    assert.deepEqual(two.list(), []);
    assert.equal(ctx.secretValues.size, 0);
    assert.ok(verified.has(credentialKey(old)) && verified.has(credentialKey(reviewed)));
    assert.match(warnings.at(-1), /profile deletion on disk/i);
    assert.doesNotMatch(warnings.at(-1), /previous credentials were retained/i);
  } finally {
    state.warnings = undefined;
    await Promise.all([one.dispose(), two.dispose()]);
  }
});

test('deletion without directory sync covers historical, legacy and queued generations for just the retired profile', async t => {
  const { Connections } = await imported;
  const { ProfileStore } = await import('../src/profile-store.ts');
  const { SecretCleanupStore } = await import('../src/secret-cleanup-store.ts');
  const storage = mkdtempSync(join(tmpdir(), 'db-client-no-directory-sync-'));
  trustStorage(storage, false);
  const cfg = config({ id: 'no-sync' });
  const ctx = context(cfg);
  ctx.globalStorageUri.fsPath = storage;
  const dir = join(storage, 'connection-profiles', createHash('sha256').update(cfg.id).digest('hex'));
  const unsupported = [dir, join(storage, 'credential-cleanup')];
  const open = fs.openSync;
  const fault = t.mock.method(fs, 'openSync', (filename, flags, ...args) => {
    if (flags === 'r' && unsupported.includes(filename)) throw Object.assign(new Error('directory sync unsupported'), { code: 'EINVAL' });
    return open(filename, flags, ...args);
  });
  syncBuiltinESMExports();
  let conns;
  try {
    const store = new ProfileStore(storage);
    const cleanup = new SecretCleanupStore(storage);
    const earlier = { ...cfg, profileRevision: 1, passwordKey: 'history' };
    const latest = { ...cfg, profileRevision: 2, passwordKey: 'current' };
    for (const c of [earlier, latest]) {
      assert.equal(store.publish(c.id, c.profileRevision, c), 'visible-only');
      ctx.secretValues.set(credentialKey(c), credential(c, 'fixture-rotation'));
      ctx.secretValues.set(`dbClient.password.${c.id}.${c.passwordKey}`, 'legacy-value');
    }
    ctx.secretValues.set(`dbClient.password.${cfg.id}`, 'unversioned');
    const queued = credentialKey({ ...cfg, passwordKey: 'queued' });
    cleanup.enqueue(cfg.id, queued, 2, 'queued');
    ctx.secretValues.set(queued, 'queued-value');
    ctx.secretValues.set(`dbClient.password.${cfg.id}.queued`, 'legacy-value');
    const unrelated = [`dbClient.credential.${cfg.id}.other.fixture`, `dbClient.password.${cfg.id}-other`, 'another-feature'];
    for (const key of unrelated) ctx.secretValues.set(key, 'unrelated');
    conns = new Connections(ctx);
    assert.equal(await conns.retrySecretCleanup(), 0);
    assert.ok(ctx.secretValues.has(queued), 'ordinary cleanup requires a confirmed successor');
    await conns.remove(conns.list()[0]);
    assert.deepEqual([...ctx.secretValues.keys()], unrelated);
    assert.deepEqual(readdirSync(join(storage, 'credential-cleanup')), []);
    assert.ok(persistedText(storage).every(text => !text.includes('fixture-rotation') && !text.includes('legacy-value')));
  } finally {
    await conns?.dispose();
    fault.mock.restore();
    syncBuiltinESMExports();
    rmSync(storage, { recursive: true, force: true });
  }
});

test('failed and unverifiable removals warn and retry on activation even in unverified storage', async () => {
  const { Connections } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  for (const fault of ['delete', 'silent', 'read']) {
    const cfg = config({ id: `retirement-failure-${fault}` });
    const ctx = context(cfg);
    if (fault !== 'silent') ctx.globalStorageUri.scheme = 'remote-test';
    const warnings = state.warnings = [];
    const conns = new Connections(ctx);
    const key = credentialKey(cfg);
    const { get, delete: erase } = ctx.secrets;
    ctx.secrets.delete = async k => {
      if (k === key && fault === 'delete') throw new Error('vault unavailable');
      if (k !== key || fault !== 'silent') await erase(k);
    };
    ctx.secrets.get = async k => {
      if (k === key && fault === 'read') throw new Error('cannot verify');
      return get(k);
    };
    let retry;
    try {
      await conns.remove(conns.list()[0]);
      assert.deepEqual(conns.list(), []);
      assert.equal(ctx.secretValues.has(key), fault !== 'read');
      assert.match(warnings.at(-1), /could not verify removal.*rotate.*reload.*retry/i);
      const ledger = join(ctx.globalStorageUri.fsPath, 'credential-cleanup');
      assert.equal(readdirSync(ledger).length, 1, 'keep pending until absence is verified');
      ctx.secrets.delete = erase;
      ctx.secrets.get = get;
      retry = new Connections(ctx);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ctx.secretValues.size, 0);
      assert.deepEqual(readdirSync(ledger), []);
    } finally {
      state.warnings = undefined;
      await Promise.all([conns.dispose(), retry?.dispose()]);
    }
  }
});

test('a competing edit at the intended deletion revision cannot authorize credential retirement', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'retirement-race' });
  const ctx = context(cfg);
  const deleting = new Connections(ctx), editing = new Connections(ctx);
  const disconnect = deleting.disconnect.bind(deleting);
  try {
    const removed = [];
    ctx.secrets.delete = async key => { removed.push(key); };
    deleting.disconnect = async (...args) => {
      await disconnect(...args);
      await editing.save({ ...cfg, name: 'Concurrent edit' }, undefined, cfg, 'secret');
    };
    await assert.rejects(deleting.remove(cfg), /saved connection changed/i);
    await deleting.retrySecretCleanup();
    assert.deepEqual(removed, []);
    assert.deepEqual(readdirSync(join(ctx.globalStorageUri.fsPath, 'credential-cleanup')), []);
    assert.equal((await editing.driver(editing.list()[0])).password, 'secret');
  } finally {
    await Promise.all([deleting.dispose(), editing.dispose()]);
  }
});

test('an unavailable cleanup journal leaves the profile and password available for a fresh deletion attempt', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'retirement-storage-failure' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const ledger = join(ctx.globalStorageUri.fsPath, 'credential-cleanup');
  try {
    mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
    writeFileSync(ledger, 'not a directory');
    await assert.rejects(conns.remove(cfg), /not deleted.*retry delete connection.*rotate/i);
    assert.deepEqual(conns.list(), [cfg]);
    assert.equal(ctx.secretValues.get(credentialKey(cfg)), credential(cfg, 'secret'));
    rmSync(ledger);
    await conns.remove(cfg);
    assert.deepEqual(conns.list(), []);
    assert.equal(ctx.secretValues.size, 0);
  } finally { await conns.dispose(); }
});

test('an in-flight generation waits for its owner after deletion and a retry checks the exact retirement marker', async () => {
  const { Connections } = await imported;
  const { SecretCleanupStore } = await import('../src/secret-cleanup-store.ts');
  const cfg = config({ id: 'retirement-inflight' });
  const ctx = context(cfg);
  ctx.globalStorageUri.scheme = 'remote-test';
  const storage = ctx.globalStorageUri.fsPath;
  const conns = new Connections(ctx);
  const cleanup = new SecretCleanupStore(storage, true);
  const key = credentialKey({ ...cfg, passwordKey: 'staged' });
  const token = cleanup.begin(cfg.id, key, 'staged');
  ctx.secretValues.set(key, 'in-flight');
  const state = globalThis.__dbClientConnectionsTest;
  const warnings = state.warnings = [];
  try {
    await conns.remove(conns.list()[0]);
    assert.deepEqual([...ctx.secretValues.keys()], [key]);
    assert.match(warnings.at(-1), /could not verify removal/i);
    cleanup.markPending(token);
    const file = join(storage, 'connection-profiles', createHash('sha256').update(cfg.id).digest('hex'), '1.json');
    const tombstone = readFileSync(file, 'utf8');
    rmSync(file);
    await conns.retrySecretCleanup();
    assert.equal(ctx.secretValues.get(key), 'in-flight', 'a lost visible-only tombstone cannot authorize removal');
    writeFileSync(file, JSON.stringify({ id: cfg.id }));
    await conns.retrySecretCleanup();
    assert.equal(ctx.secretValues.get(key), 'in-flight', 'a compacted revision or historical tombstone is not consent');
    writeFileSync(file, tombstone);
    assert.equal(await conns.retrySecretCleanup(), 0);
    assert.equal(ctx.secretValues.size, 0);
  } finally {
    state.warnings = undefined;
    cleanup.release(token);
    await conns.dispose();
  }
});

test('target replacement retires sessions and refuses the old driver before a reconnect', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'replace' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const retained = await conns.driver(cfg);

  const edited = config({ id: cfg.id, host: 'db.example', ssl: true, production: false });
  assert.equal(await conns.save(edited, 'secret', cfg, 'secret', async () => false), false);
  assert.equal(await conns.driver(cfg), retained);
  assert.equal(retained.closed, false);
  await conns.save(edited, 'secret', cfg, 'secret');

  assert.equal(retained.closed, true);
  await assert.rejects(() => conns.assertCurrentSession(conns.list()[0], retained), /replaced|no longer available/);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);

  const fresh = await conns.driver(conns.list()[0]);
  assert.notEqual(fresh, retained);
  assert.equal(opens.at(-1).closed, false);
});

test('the profile poll detects credential replacement for production results after the session is gone', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'retained-production-grid', production: true });
  const ctx = context(cfg);
  const resultsWindow = new Connections(ctx), editor = new Connections(ctx);
  try {
    resultsWindow.retainedResultProfiles = () => [cfg];
    let changes = 0;
    resultsWindow.onChange(() => { changes++; });
    assert.equal(resultsWindow.hasSqlSessions(cfg.id), false);
    resultsWindow.reconcileProfiles();
    assert.equal(changes, 0);
    await editor.save(cfg, 'rotated', cfg, 'secret');
    resultsWindow.reconcileProfiles();
    assert.ok(changes > 0);
  } finally { await Promise.all([resultsWindow.dispose(), editor.dispose()]); }
});

test('an editing window confirms a replacement even when only another window has sessions', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'remote-close-confirmation' });
  const ctx = context(cfg);
  const first = new Connections(ctx), editor = new Connections(ctx);
  try {
    const original = await first.driver(cfg);
    assert.equal(editor.hasSqlSessions(cfg.id), false);
    let confirmations = 0;
    const cancel = async () => { confirmations++; return false; };
    assert.equal(await editor.save({ ...cfg, host: 'new.example', ssl: true, production: false }, 'changed', cfg, 'secret', cancel), false);
    assert.equal(await editor.save(cfg, 'rotated', cfg, 'secret', cancel), false);
    assert.equal(confirmations, 2);
    assert.deepEqual(first.list(), [cfg]);
    assert.equal(original.closed, false);
    assert.equal(await first.driver(cfg), original);
  } finally { await Promise.all([first.dispose(), editor.dispose()]); }
});

test('a repoint and Production downgrade cannot unmark the old retained session, even after restoring the endpoint', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'retained-production', production: true });
  const first = new Connections(context(cfg));
  const second = new Connections(context(cfg));
  const driver = await first.driver(cfg);
  const development = { ...cfg, host: 'dev.example', ssl: true, production: false };
  await second.save(development, 'dev password', cfg, 'secret');
  assert.equal(first.list()[0].production, false);
  assert.throws(() => first.currentProfile(cfg), /changed/i);
  await assert.rejects(first.assertCurrentSession(cfg, driver), /changed/i);
  const latest = second.list()[0];
  await second.save(cfg, 'production password', latest, 'dev password');
  await assert.rejects(first.assertCurrentSession(cfg, driver), /changed/i);
  await assert.rejects(first.driver(first.list()[0]), /session was replaced/i);
  assert.equal(driver.closed, true);
});

test('renaming a profile repointed by another window cannot relabel the old physical sessions', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'rename-repointed', production: true });
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  const a = context(cfg), b = context(cfg);
  b.secrets = a.secrets;
  const first = new Connections(a), second = new Connections(b);
  const driver = await first.driver(cfg);
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const scoped = await first.queryDriver(scope);
  const metadata = await first.metadata(cfg);

  await second.save({ ...cfg, host: 'dev.example', ssl: true, production: false }, 'dev password', cfg, 'secret');
  const replacement = first.list()[0];
  await first.save({ ...replacement, name: 'Development' }, undefined, replacement, 'dev password');
  const renamed = first.list()[0];

  assert.equal(scope.cfg.host, cfg.host);
  await assert.rejects(first.assertCurrentSession(renamed, driver), /replaced/i);
  await assert.rejects(first.assertCurrentSession(renamed, scoped, scope), /changed/i);
  await assert.rejects(first.queryDriver(scope), /changed/i);
  await assert.rejects(first.driver(renamed), /session was replaced/i);
  assert.notEqual(await first.metadata(renamed), metadata);
  assert.equal(driver.closed, true);
  assert.equal(scoped.closed, true);
});

test('independent window updates merge and a tombstone prevents revival from a stale profile list', async () => {
  const { Connections } = await imported;
  const left = config({ id: 'left-profile' });
  const right = config({ id: 'right-profile' });
  const a = context(left), b = context(left);
  for (const ctx of [a, b]) {
    ctx.state.set('connections', [left, right]);
    ctx.secretValues.set(credentialKey(right), credential(right, 'right password'));
  }
  b.secrets = a.secrets; // Two windows share the same platform SecretStorage.
  const first = new Connections(a), second = new Connections(b);
  const added = config({ id: 'added-profile' });
  await Promise.all([
    first.remove(left),
    second.save({ ...right, name: 'Renamed' }, undefined, right, 'right password'),
  ]);
  await first.save(added, 'added password');
  assert.deepEqual(second.list().map(cfg => cfg.name), ['Renamed', added.name]);
  assert.deepEqual(a.state.get('connections'), []);
  b.state.set('connections', [left, right]); // A stale backup or another process can still carry the old snapshot.
  assert.deepEqual(second.list().map(cfg => cfg.name), ['Renamed', added.name]);
  assert.equal(a.secretValues.has(credentialKey(left)), false);
  await assert.rejects(second.save({ ...left, name: 'Stale rename' }, 'explicit', left), /saved connection changed/i);
  await assert.rejects(second.save(left, 'explicit'), /saved connection changed/i);
});

test('a legacy unbound downgrade cannot unmark a saved Production profile', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'legacy-production', production: true });
  const ctx = context(cfg);
  const directory = join(ctx.globalStorageUri.fsPath, 'production');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, createHash('sha256').update(cfg.id).digest('hex')), '0');
  const conns = new Connections(ctx);
  assert.equal(conns.currentProfile(cfg).production, true);
  await conns.save({ ...cfg, production: false }, undefined, cfg, 'secret');
  assert.equal(new Connections(context(cfg)).currentProfile(cfg).production, false);
});

test('a replacement observed from another window leaves the loss warning for SQL dispatch', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'other-window' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  await conns.driver(cfg);
  const edited = config({ id: cfg.id, host: 'db.example', ssl: true, production: false });
  ctx.state.set('connections', [edited]);
  ctx.secretValues.set(credentialKey(edited), credential(edited, 'updated password'));

  await assert.rejects(() => conns.driver(edited), /replaced/i);
  await conns.metadata(edited);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);
});

test('cross-window changes retire idle sessions and let dispatched work finish even after disposal', async () => {
  const { Connections } = await imported;
  const deleted = config({ id: 'remote-delete' });
  const moved = config({ id: 'remote-move' });
  const ctx = context(deleted);
  ctx.state.set('connections', [deleted, moved]);
  ctx.secretValues.set(credentialKey(moved), credential(moved, 'secret'));
  const first = new Connections(ctx), second = new Connections(ctx);
  const scope = { cfg: deleted, schema: 'shop', document: { isClosed: false } };
  const [scoped, original, metadata, movedDriver] = await Promise.all([
    first.queryDriver(scope), first.driver(deleted), first.metadata(deleted), first.driver(moved),
  ]);
  let enter, resume;
  const entered = new Promise(resolve => { enter = resolve; });
  const resumed = new Promise(resolve => { resume = resolve; });
  const dispatched = first.runInSession(deleted, scoped, scope, async () => {
    enter();
    await resumed;
    assert.equal(scoped.closed, false);
    return 'committed';
  });
  await entered;
  try {
    await second.remove(deleted);
    assert.deepEqual(ctx.state.get('connections'), [moved]);
    assert.ok(first.disconnectableProfiles().some(cfg => cfg.id === deleted.id));
    await second.save({ ...moved, host: 'new.example', ssl: true, production: false }, 'new password', moved, 'secret');
    assert.deepEqual(ctx.state.get('connections'), []);
    const deadline = Date.now() + 2_500;
    while ((!original.closed || !metadata.closed || !movedDriver.closed) && Date.now() < deadline) await sleep(50);
    assert.ok(original.closed && metadata.closed && movedDriver.closed);
    assert.equal(first.hasSqlSessions(deleted.id), false);
    assert.throws(() => first.checkLost(scope), /connection was lost/i);
    assert.throws(() => first.checkLost(moved.id), /connection was lost/i);
    const disposed = first.dispose();
    assert.equal(scoped.closed, false);
    resume();
    assert.equal(await dispatched, 'committed');
    await disposed;
    assert.equal(scoped.closed, true);
  } finally {
    resume();
    await Promise.all([first.dispose(), second.dispose()]);
  }
});

test('an unreadable profile blocks dispatch but its retained session is still selectable for disconnect', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'unreadable-profile' });
  const ctx = context(cfg);
  const conns = new Connections(ctx);
  const scope = { cfg, schema: 'shop', document: { isClosed: false } };
  const driver = await conns.queryDriver(scope);
  try {
    const directory = join(ctx.globalStorageUri.fsPath, 'connection-profiles', createHash('sha256').update(cfg.id).digest('hex'));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, '1.json'), 'unreadable record');
    await sleep(1_100);
    assert.equal(driver.closed, false);
    await assert.rejects(conns.queryDriver(scope), /could not be verified/i);
    assert.deepEqual(conns.disconnectableProfiles(), [cfg]);
    await conns.disconnectExplicitly(cfg.id);
    assert.equal(driver.closed, true);
  } finally { await conns.dispose(); }
});

test('the Schemas tree reconnects after a lost session, and the next statement is still refused once', async () => {
  const { Connections } = await imported;
  const cfg = config({ id: 'tree-reconnect' });
  const conns = new Connections(context(cfg));
  const dropped = await conns.driver(cfg);
  await new Promise(resolve => setImmediate(resolve)); // the session is marked connected a tick after it opens
  dropped.onLost();

  assert.notEqual(await conns.driver(cfg), dropped);
  assert.throws(() => conns.checkLost(cfg.id), /connection was lost/i);
});

test('explicit disconnect closes every session and only an explicit expansion reconnects the navigator', async () => {
  const { Connections, Navigator } = await imported;
  const cfg = config({ id: 'manual-disconnect' });
  const conns = new Connections(context(cfg));
  const navigator = new Navigator(conns, '/media');
  const [root] = navigator.getRoots();
  const scope = () => ({ cfg, schema: 'shop', document: { isClosed: false } });
  const firstTab = scope(), secondTab = scope();
  const closed = await Promise.all([conns.driver(cfg), conns.metadata(cfg), conns.queryDriver(firstTab), conns.queryDriver(secondTab)]);
  assert.equal(conns.hasSqlSessions(cfg.id), true);
  await conns.disconnectExplicitly(cfg.id);
  assert.ok(closed.every(driver => driver.closed));
  assert.equal(conns.hasSqlSessions(cfg.id), false);
  assert.equal(conns.state(cfg.id), 'disconnected');
  assert.throws(() => conns.checkLost(firstTab), /connection was lost/i);
  assert.throws(() => conns.checkLost(secondTab), /connection was lost/i);
  const before = opens.length;
  assert.deepEqual(await navigator.getChildren(root), []);
  await assert.rejects(conns.metadata(cfg), /expand the connection/i);
  assert.equal(opens.length, before);
  await navigator.getChildren(root, true);
  assert.equal(conns.state(cfg.id), 'connected');
  assert.notEqual(await conns.driver(cfg), closed[0]);
});

test('connection-tree labels cannot form notification links or codicons', async () => {
  const { Connections, Navigator, errText } = await imported;
  const cfg = config({ id: 'escaped-label', name: '[Run](command:workbench.action.files.openFile)', production: true });
  const conns = new Connections(context(cfg));
  const navigator = new Navigator(conns, '/media');
  const row = navigator.row({ kind: 'connection', cfg });
  assert.equal(row.label, '[Run\\u{5d}(command:workbench.action.files.openFile)');
  assert.equal(errText(new Error('[Run](command:workbench.action.files.openFile)')),
    '[Run] (command:workbench.action.files.openFile)');
  await conns.dispose();
});

test('schema column type descriptions display formatting characters visibly', async () => {
  const { Connections, Navigator } = await imported;
  const cfg = config();
  const conns = new Connections(context(cfg));
  try {
    const navigator = new Navigator(conns, '/media');
    const column = { name: 'code', pk: true, type: 'domain\u202e$(warning)\n' };
    const row = navigator.row({ kind: 'column', cfg, column });
    assert.equal(row.description, 'domain\\u{202e}\\$(warning)\\u{a} PK');
  } finally { await conns.dispose(); }
});

test('only SQL sessions cap their metadata-lock wait, and an invalid setting keeps the default', async () => {
  const { Connections, lockWaitSeconds } = await imported;
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'lock-wait-cap', engine: 'mysql', port: 3306 });
  const conns = new Connections(context(cfg));
  try {
    state.settings = { 'dbClient.lockWaitTimeout': 7 };
    const shared = await conns.driver(cfg);
    const tab = await conns.queryDriver({ cfg, schema: 'shop', document: { isClosed: false } });
    const metadata = await conns.metadata(cfg);
    const fresh = await conns.fresh(cfg);
    assert.deepEqual([shared.lockWaitCap, tab.lockWaitCap, metadata.lockWaitCap, fresh.lockWaitCap], [7, 7, undefined, undefined]);
    for (const value of [-1, 1.5, '30', undefined]) {
      state.settings = { 'dbClient.lockWaitTimeout': value };
      assert.equal(lockWaitSeconds(), 10, String(value));
    }
    state.settings = { 'dbClient.lockWaitTimeout': 0 };
    assert.equal(lockWaitSeconds(), 0);
  } finally {
    state.settings = undefined;
    await conns.dispose();
  }
});


test('a production connection test rejects conflicting MySQL identity instead of offering a degraded save', async () => {
  const { Connections } = await imported;
  const { MySqlSessionMismatchError } = await import('../src/connection-error.ts');
  const state = globalThis.__dbClientConnectionsTest;
  const cfg = config({ id: 'mysql-identity-mismatch', engine: 'mysql', port: 3306, production: true });
  const conns = new Connections(context(cfg));
  const warnings = [];
  const before = opens.length;
  state.schemaForConfirmation = async () => { throw new MySqlSessionMismatchError('The metadata connection reached another backend.'); };
  try {
    await assert.rejects(conns.test(cfg, undefined, cfg, warning => warnings.push(warning)), MySqlSessionMismatchError);
    assert.deepEqual(warnings, []);
    assert.equal(opens.length - before, 2);
    assert.ok(opens.slice(before).every(d => d.closed));
  } finally {
    state.schemaForConfirmation = undefined;
    await conns.dispose();
  }
});
