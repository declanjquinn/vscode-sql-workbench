'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { registerHooks, syncBuiltinESMExports } = require('node:module');
const { before, after, test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { trustStorage } = require('./trusted-storage.cjs');
const { ConnectionActionError, MySqlSessionMismatchError, MySqlSessionUnavailableError } = require('../src/connection-error.ts');
const { PartialWriteStore } = require('../src/partial-write-store.ts');
const { QueryBindingStore } = require('../src/query-binding-store.ts');
const { postgresIsolationApproval, mysqlCancellationApproval, mysqlCloseOnStopChoice, mysqlWriteApproval } = require('../src/operation-target.ts');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const state = {
  commands: new Map(),
  applyMode: 'committed',
  applyCalls: 0,
  backendWrites: 0,
  insertParams: [],
  queryCalls: [],
  results: undefined,
};

const fixture = source => `data:text/javascript,${encodeURIComponent(source)}`;
const extensionUrl = pathToFileURL(resolve(__dirname, '../src/extension.ts')).href;

const vscodeFixture = fixture(`
  const state = globalThis.__productionCommandsTest;
  const disposable = () => ({ dispose() {} });

  export class Uri {
    constructor(value) { this.value = String(value); this.path = this.value; }
    toString() { return this.value; }
    with({ scheme }) { return new Uri(scheme + ':' + this.path); }
    static file(value) { return new Uri(value); }
    static parse(value) {
      const uri = new Uri(value), url = new URL(value, 'file:///');
      uri.scheme = url.protocol.slice(0, -1);
      uri.authority = url.host;
      return uri;
    }
    static joinPath(base, ...parts) { return new Uri([base.toString(), ...parts].join('/')); }
  }
  export class ThemeColor { constructor(id) { this.id = id; } }
  export class Position { constructor(line, character) { this.line = line; this.character = character; } }
  export class Range { constructor(start, end, line, character) { this.start = start; this.end = end || new Position(line, character); } }
  export class WorkspaceEdit {
    inserts = [];
    replaces = [];
    deletes = [];
    insert(uri, position, text) { this.inserts.push({ uri, position, text }); }
    replace(uri, range, text) { this.replaces.push({ uri, range, text }); }
    delete(uri, range) { this.deletes.push({ uri, range }); }
  }
  export class SnippetString { appendText() { return this; } appendTabstop() { return this; } }
  export class CodeLens { constructor(range, command) { this.range = range; this.command = command; } }
  export class FileSystemError extends Error { code = 'FileNotFound'; }
  export const FileType = { File: 1, Directory: 2 };

  export const commands = {
    registerCommand(name, handler) { state.commands.set(name, handler); return disposable(); },
    executeCommand(name, ...args) {
      if (name === 'setContext') state.commandContext.set(...args);
      return state.commands.has(name) ? state.commands.get(name)(...args) : Promise.resolve();
    },
  };
  export const window = {
    activeTextEditor: undefined,
    visibleTextEditors: [],
    tabGroups: { all: [], onDidChangeTabs: disposable, onDidChangeTabGroups: disposable },
    createTreeView: disposable,
    createStatusBarItem: () => state.status = { show() {}, dispose() {} },
    registerWebviewViewProvider: disposable,
    registerCustomEditorProvider: disposable,
    onDidChangeActiveTextEditor: disposable,
    onDidChangeWindowState: disposable,
    onDidChangeVisibleTextEditors: disposable,
    showWarningMessage: async (_message, _options, action) => action,
    showErrorMessage: async (message, options) => { state.errors.push(message); state.errorDetails.push(options?.detail); },
    showInformationMessage: async () => undefined,
    showSaveDialog: async () => Uri.file('/fixture.csv'),
    withProgress: async (_options, task) => task(),
    showQuickPick: async items => (await items)?.[0],
  };
  export const workspace = {
    workspaceFolders: [], textDocuments: [],
    getWorkspaceFolder(uri) { return this.workspaceFolders.find(folder => uri.toString().startsWith(folder.uri.toString() + '/')); },
    getConfiguration: () => ({ get: (_key, fallback) => fallback, inspect: () => ({}), update: async () => {} }),
    onDidChangeConfiguration: disposable, onDidOpenTextDocument: disposable,
    onDidChangeTextDocument: disposable, onWillSaveTextDocument: disposable,
    onDidSaveTextDocument: listener => { state.savedListeners.push(listener); return disposable(); },
    onDidCloseTextDocument: listener => { state.closed = listener; return disposable(); },
    onDidRenameFiles: listener => { state.renamed = listener; return disposable(); },
    onDidDeleteFiles: listener => { state.deleted = listener; return disposable(); },
    async openTextDocument(uri) {
      const key = uri.toString();
      if (!state.documents.has(key)) {
        state.documents.set(key, {
          uri, languageId: 'sql', version: 1, eol: 0, isClosed: false,
          text: '', getText() { return this.text; },
        });
      }
      return state.documents.get(key);
    },
    async applyEdit(edit) {
      state.lastEdit = edit;
      for (const { uri, text } of edit.inserts) {
        const doc = state.documents.get(uri.toString());
        if (doc) { doc.text += text; doc.version++; }
      }
      return true;
    },
    save: async () => true, saveAs: async () => state.saveDestination,
    fs: { stat: async () => { throw new FileSystemError('missing'); }, writeFile: async (_uri, bytes) => { state.exported = Buffer.from(bytes).toString(); } },
  };
  export const languages = { registerCodeLensProvider: disposable, setTextDocumentLanguage: async doc => doc };
  export const UIKind = { Desktop: 1, Web: 2 };
  export const env = { uiKind: UIKind.Desktop, clipboard: { writeText: async text => { state.clipboard = text; } } };
  state.vscode = { commands, window, workspace, languages, env, UIKind, Uri, FileType, FileSystemError };
  export const StatusBarAlignment = { Left: 0 };
  export const ProgressLocation = { Notification: 1 };
  export const ConfigurationTarget = { Global: 1, Workspace: 2 };
  export const EndOfLine = { CRLF: 1, LF: 0 };
  export const TabInputCustom = class {};
  export const TabInputText = class {};
`);

const navigatorFixture = fixture(`
  export { errText, connectionErrorText, lockWaitSeconds, productionIdleMinutes } from '${pathToFileURL(resolve(__dirname, '../src/navigator.ts')).href}';
  import { ResultBuffer } from '${pathToFileURL(resolve(__dirname, '../src/result-budget.ts')).href}';
  import { postgresIsolationApproval, sameRetainedTarget } from '${pathToFileURL(resolve(__dirname, '../src/operation-target.ts')).href}';
  const state = globalThis.__productionCommandsTest;
  const cfg = {
    id: 'mock', name: 'Mock PostgreSQL', engine: 'postgres', host: '127.0.0.1',
    port: 5432, user: 'postgres', database: 'postgres',
    get production() { return state.production; },
  };
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  const waitFor = (promise, signal) => {
    if (!signal) return promise;
    signal.throwIfAborted();
    return Promise.race([promise, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
  };
  class Driver {
    engine = 'postgres'; hidden = /^$/; typeExpr = ''; collationExpr = ''; setup = '';
    get postgresNeedsUtf8() { return state.postgresNeedsUtf8; }
    async hold(promise) {
      const abort = new Promise((_resolve, reject) => { this.stalled = reject; });
      try { return await Promise.race([promise, abort]); }
      finally { this.stalled = undefined; }
    }
    async query(sql, _params, onFetch, maxRows = Infinity, _singleStatement, maxBytes = Infinity, onFields) {
      // search_path tracking has its own test; SHOW takes no snapshot, so it stays out of the dispatch lists.
      if (sql === 'SHOW search_path' && state.stallSearchPath) {
        state.stallSearchPath();
        return this.hold(new Promise(() => {}));
      }
      if (sql === 'SHOW search_path') return { fields: ['search_path'], raw: [], rows: [[state.searchPath ?? 'public']], command: 'SHOW' };
      state.queryCalls.push(sql);
      state.queryBudgets.push(maxBytes);
      if (state.queryFailure?.sql === sql) throw state.queryFailure.error;
      if (/^\\s*select\\b/i.test(sql)) onFields?.();
      if (sql.includes('pg_catalog.current_schemas(true)')) {
        if (state.targetProbeFailure) throw state.targetProbeFailure;
        return { rows: [[state.currentSchema, JSON.stringify(state.lookupPath), state.backendPid, state.currentDatabase, state.currentRole ?? 'postgres']] };
      }
      if (sql === 'SHOW transaction_isolation') return { fields: ['transaction_isolation'], raw: [], rows: [[state.isolation]], command: 'SHOW' };
      const response = state.queryResponse?.(sql);
      if (response) return response instanceof Promise ? this.hold(response) : response;
      const warnings = state.warningCounts.get(sql);
      if (/^\\s*select\\b/i.test(sql)) {
        const raw = state.raw ?? [{ tableID: 1, columnID: 1 }, { tableID: 1, columnID: 2 }];
        const input = state.rowsByStatement.get(sql) ?? state.rows ?? [[1, 'Ada']];
        const retained = new ResultBuffer(maxRows, maxBytes);
        retained.start(raw);
        if (input.length) onFetch?.();
        for (const row of input) retained.add(row);
        return { fields: retained.omitFields ? [] : ['id', 'name'], raw: retained.omitFields ? [] : raw,
          rows: retained.rows, truncated: retained.truncated, command: 'SELECT', warnings,
          retainedBytes: retained.retainedBytes, byteLimitReached: retained.byteLimitReached };
      }
      if (/^\\s*commit\\b/i.test(sql)) return { fields: [], raw: [], rows: [], command: 'ROLLBACK' };
      return { fields: [], raw: [], rows: [], affected: 1, warnings, command: String(sql).trim().split(/\\s+/, 1)[0].toUpperCase() };
    }
    get transactionState() { return state.transactionState; }
    async transactionStatus() {
      state.transactionStatusReads++;
      if (state.stallTransactionStatus) {
        state.stallTransactionStatus(this);
        return this.hold(new Promise(() => {}));
      }
      return state.transactionStatus;
    }
    async postgresTableSnapshot(relation, verifiedAffinity) {
      if (this.engine !== 'postgres' || (!verifiedAffinity && state.transactionStatus !== 'active')) return;
      if (state.postgresTableSnapshot) return state.postgresTableSnapshot(relation);
      return { oid: 1, version: '15', database: state.currentDatabase, backend: Number(state.backendPid) };
    }
    async currentSchema() { state.currentSchemaReads++; return state.currentSchema; }
    async schemaForConfirmation() {
      if (state.schemaConfirmationFailure) throw state.schemaConfirmationFailure;
      return 'public';
    }
    async setSchema(schema) {
      if (state.rejectSchema) throw new Error('Could not select schema "' + schema + '".');
      state.currentSchema = schema;
    }
    async source() { return state.source; }
    async cancel(helper) { state.cancelCalls++; state.cancelledDrivers.push(this); state.cancelHelper = await helper?.(); }
    abort() { state.abortCalls++; state.abortedDrivers.push(this); this.stalled?.(new Error('Connection closed.')); }
    get busy() { return !!this.stalled; }
    async close() {}
    quoteId(name) { return '"' + name + '"'; }
    ph(index) { return '$' + index; }
  }
  export class Connections {
    get active() { return this.list().find(c => c.id === state.activeProfile); }
    defaults = new Map([['mock', 'public']]);
    epochs = new Map([['mock', 0]]);
    constructor() { this.sharedDrivers = new Map(); this.querySessions = new Map(); this.metadataDriver = new Driver(); state.connections = this; }
    onChange(listener) { state.targetChanged = listener; return { dispose() {} }; }
    list() { return state.profiles ?? [cfg]; }
    disconnectableProfiles() { return this.list(); }
    isDisconnected(id) { return state.disconnects.includes(id); }
    currentProfile(profile) {
      const current = this.list().find(c => c.id === profile.id);
      if (!current) throw new Error('The saved connection changed.');
      return current;
    }
    profileForEdit(profile) { return this.currentProfile(profile); }
    retainedDriver(sessions, key, engine) {
      if (!sessions.has(key)) {
        const driver = new Driver();
        driver.engine = engine;
        if (engine === 'mysql' && this.list().some(p => p.engine === engine && p.production)) {
          driver.mysqlAccount = { role: 'fixture@localhost', loginRoles: 'NONE' };
        }
        sessions.set(key, driver);
      }
      return sessions.get(key);
    }
    async driver(cfg, signal) {
      await waitFor(state.driverWait?.(), signal);
      state.sessionTargets.push({ cfg });
      return this.retainedDriver(this.sharedDrivers, cfg.id, cfg.engine);
    }
    async metadata(cfg, signal) {
      await waitFor(state.metadataWait?.(), signal);
      this.metadataDriver.engine = cfg.engine;
      return this.metadataDriver;
    }
    async withMetadata(cfg, action, signal) {
      const driver = await this.metadata(cfg, signal);
      const stop = () => driver.abort();
      signal?.addEventListener('abort', stop, { once: true });
      try { return await waitFor(action(driver), signal); }
      finally { signal?.removeEventListener('abort', stop); }
    }
    async fresh(cfg, _onLost, signal) {
      state.freshCalls++;
      await waitFor(state.freshWait?.(), signal);
      return state.guardDriver ?? new Driver();
    }
    async queryDriver(scope, _finishTransaction, signal) {
      await waitFor(state.driverWait?.(), signal);
      state.sessionTargets.push(scope);
      return this.retainedDriver(this.querySessions, scope, scope.cfg.engine);
    }
    isCurrentSession(cfg, driver, scope) {
      if (!this.list().some(profile => profile.id === cfg.id && sameRetainedTarget(profile, cfg))) return false;
      return scope ? !scope.document.isClosed && this.querySessions.get(scope) === driver : this.sharedDrivers.get(cfg.id) === driver;
    }
    async assertCurrentSession() {}
    runInSession(_cfg, _driver, _scope, action) { return action(); }
    recordUnknownOutcome(cfg, message) { state.unknownOutcomes.set(cfg.id, message); }
    markLost(id) { this.lostIds.add(id); }
    lostIds = new Set();
    lostScopes = new Set();
    hasLostSession(key) { return typeof key === 'string' ? this.lostIds.has(key) : this.lostScopes.has(key); }
    checkLost(key) {
      const id = typeof key === 'string' ? key : key.cfg.id;
      const message = state.unknownOutcomes.get(id);
      const lost = typeof key === 'string' ? this.lostIds.delete(key) : this.lostScopes.delete(key);
      if (message) state.unknownOutcomes.delete(id);
      if (message || lost) throw new Error([message, lost && 'The connection was lost.'].filter(Boolean).join('\\n'));
    }
    reconnect() { return false; }
    touch() {}
    closeIdleMetadata() {}
    idleProductionSessions(limit) { state.idleLimit = limit; return [...this.sharedDrivers].map(([key, driver]) => ({ key, driver })); }
    closeIdle(key, _driver, notify) { this.sharedDrivers.delete(key); state.idleClosed.push({ key, notify }); }
    async setActive(profile) { state.activeProfile = profile.id; state.targetChanged(); }
    async syncSchema() { state.syncedSchema++; }
    recordSchema(cfg, schema) { this.defaults.set(cfg.id, schema); state.targetChanged(); }
    hasQuerySession(scope) { return this.querySessions.has(scope) || this.lostScopes.has(scope); }
    async closeQuery(scope) { this.querySessions.delete(scope); state.closedScopes.push(scope); }
    async dispose() {}
    hasSqlSessions() { return state.openSqlSessions; }
    async disconnectExplicitly(id) { state.disconnects.push(id); }
    async remove(cfg) { state.removed.push(cfg); }
    async test(_cfg, _password, _old, warn) {
      if (state.connectionTestFailure) throw state.connectionTestFailure;
      if (state.sessionWarning) warn(state.sessionWarning);
      return null;
    }
    async save(cfg) { state.savedProfiles.push(cfg); return true; }
  }
  export class Navigator { refresh() {} }
  export class ObjectInfo { set() {} }
  export const promptConnection = async () => state.connectionDraft;
  export const reviseConnection = async () => false;
`);

const resultsFixture = fixture(`
  import { implicitCommitHistory, partialEffectsHistory, partialEffectsStorageFailure } from '${pathToFileURL(resolve(__dirname, '../src/results.ts')).href}';
  export { implicitCommitHistory, partialEffectsHistory, partialEffectsStorageFailure };
  const state = globalThis.__productionCommandsTest;
  const unknownOutcomeHistory = 'The outcome is unknown. Check what committed before retrying.';
  export class ResultsView {
    constructor() { this.sets = undefined; this.output = []; this.busy = false; this.replaceCalls = 0; this.freezeCalls = 0; this.onMessage = () => {}; state.results = this; }
    async show(sets) { this.sets = sets; }
    remove(ids) { this.sets = this.sets?.filter(set => !ids.has(set.id)); }
    replace(index, set) { this.replaceCalls++; if (this.sets) this.sets[index] = set; }
    freeze(index, set) { this.freezeCalls++; if (this.sets) this.sets[index] = set; }
    updateTarget(set, targetLabel) { set.targetLabel = targetLabel; }
    refreshDone() {}
    setBusy(busy) { this.busy = busy; return busy ? state.busyDirty : undefined; }
    addOutput(sql, message, durationMs, ok, _fetchMs, sensitive, notices, production) {
      if (sensitive) {
        sql = 'Credential-related SQL hidden';
        message = notices?.notRunGuidance ?? (ok ? 'Succeeded. Details hidden.' : 'Failed. Details hidden.');
        if (notices?.rollbackNotice) message += ' ' + notices.rollbackNotice;
        if (notices?.implicitCommit) message += ' ' + implicitCommitHistory;
        if (notices?.partialEffectsPossible) message += ' ' + partialEffectsHistory(notices.partialEffectsPossible);
        if (notices?.partialEffectsNotSaved) message += ' ' + partialEffectsStorageFailure;
        if (notices?.outcomeUnknown) message += ' ' + unknownOutcomeHistory;
      }
      this.output.push({ sql, message, durationMs, ok, sensitive, notices, production });
    }
    clearOutput() { this.output = []; }
    setQueryEditorVisible() { return Promise.resolve(); }
  }
`);

const queryEditorFixture = fixture(`
  export const queryEditorId = 'dbClient.queryEditor';
  export const rowLimits = [1000];
  export const rowLimitLabel = rows => String(rows);
  export class QueryEditor {
    constructor(_uri, actions) { globalThis.__productionCommandsTest.queryActions = actions; }
    get activeDocument() { return undefined; }
    setRunning(running) { globalThis.__productionCommandsTest.queryEditorRunning = running; }
    syncRowLimit() {}
    syncCompletionTarget() {}
    runActive() {}
    buildActive() {}
  }
`);

const schemasViewFixture = fixture(`
  export const schemasViewId = 'dbClient.navigator';
  export class SchemasView {
    onDidChangeSelection(listener) { globalThis.__productionCommandsTest.selectObject = listener; return { dispose() {} }; }
    refresh() {}
    forgetConnection() {}
    dispose() {}
  }
`);

const driversFixture = fixture(`
  export { currentCatalogSnapshot, PostgresEncodingError, inspectGridApply, mysqlTimestampProjected, readMySqlTimestampOffset, fixedQuery, queryCommand, GridApplyDeadlineError,
    recordRoutineRollback } from '${pathToFileURL(resolve(__dirname, '../src/drivers.ts')).href}';
  import * as drivers from '${pathToFileURL(resolve(__dirname, '../src/drivers.ts')).href}';
  const state = globalThis.__productionCommandsTest;
  export class CommitOutcomeUnknownError extends Error {}
  export class UserTransactionRolledBackError extends Error {}
  const userTransactionRollback = 'The server rolled back the entire transaction.';
  // The real per-session notice holds what recordRoutineRollback records.
  export const transactionRollbackNotice = driver => state.rollbackAcknowledgement ?? drivers.transactionRollbackNotice(driver);
  export const acknowledgeRollback = driver => { state.rollbackAcknowledgement = undefined; drivers.acknowledgeRollback(driver); };
  export const recordStatementRollback = (driver, error) => {
    if (driver.engine === 'postgres') return;
    if (error.code === 'ER_LOCK_DEADLOCK') return state.rollbackAcknowledgement = userTransactionRollback;
    if (error.code === 'ER_LOCK_WAIT_TIMEOUT' && state.rollbackOnTimeout !== false) {
      return state.rollbackAcknowledgement = 'The server may have rolled back the entire transaction.';
    }
  };
  export const serverError = error => Boolean(error.sqlState) && error.sqlState !== '40003';
  export const statementCompletionUnknown = error => error.sqlState === '40003';
  export const schemas = async () => state.schemas ?? [];
  export const tables = async () => [];
  export const columns = async () => [];
  export const columnNames = async () => [];
  export const tableNames = async () => [];
  export const binaryColumns = () => [];
  export const canIdentifyMySqlTable = () => true;
  export const editTarget = async (driver, _raw, _proof, mysqlTable, _postgres, timestampOffset) => {
    state.mysqlTable = mysqlTable;
    state.resultTimestampOffset = timestampOffset;
    if (state.editTargetWait) await driver.hold(state.editTargetWait());
    return state.editTarget ?? { schema: 'public', table: 't', columns: ['id', 'name'], pk: ['id'], canDelete: true };
  };
  export const applyEdits = async (_driver, edits, _stopped, _target, _production, verify, verifyDatabase) => {
    await verifyDatabase?.(_driver, state.transactionStatus);
    verify?.();
    if (state.applyMode === 'waiting') await state.applyWait;
    state.applyCalls++;
    state.backendWrites += edits.length;
    state.insertParams.push(...edits.filter(edit => /^INSERT/i.test(edit.sql)).map(edit => edit.params));
    if (state.applyFailure) throw state.applyFailure;
    if (state.applyMode === 'unknown') throw new CommitOutcomeUnknownError('ack lost');
    if (state.applyMode === 'deadlock') {
      state.rollbackAcknowledgement = userTransactionRollback;
      throw new UserTransactionRolledBackError(userTransactionRollback);
    }
    return state.transactionStatus === 'active' ? 'pending' : 'committed';
  };
`);

const sourceFixtures = new Map([
  ['./navigator.ts', navigatorFixture],
  ['./results.ts', resultsFixture],
  ['./query-editor.ts', queryEditorFixture],
  ['./schemas-view.ts', schemasViewFixture],
  ['./drivers.ts', driversFixture],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') return { url: vscodeFixture, shortCircuit: true };
    if (context.parentURL === extensionUrl && sourceFixtures.has(specifier)) {
      return { url: sourceFixtures.get(specifier), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const imported = import(extensionUrl);
let extension;
let context;

function editor(text, uri = 'untitled:mock.sql', offset = 0) {
  const document = {
    languageId: 'sql', isClosed: false, uri: new state.vscode.Uri(uri), version: 1,
    getText: () => text, offsetAt: () => offset, positionAt: value => ({ offset: value }),
  };
  return { document, selection: { start: {}, end: {}, active: {} }, viewColumn: 1 };
}

const testStorage = mkdtempSync(resolve(tmpdir(), 'workbench-command-bindings-'));
after(() => rmSync(testStorage, { recursive: true, force: true }));
const storagePaths = new WeakMap();
function contextForExtension(workspaceValues = {}) {
  if (!storagePaths.has(workspaceValues)) {
    const path = mkdtempSync(resolve(testStorage, 'workspace-'));
    trustStorage(path);
    storagePaths.set(workspaceValues, path);
  }
  return {
    globalStorageUri: { fsPath: storagePaths.get(workspaceValues), scheme: 'file', authority: '' },
    extensionUri: { toString: () => '/extension' },
    workspaceState: {
      get: (key, fallback) => workspaceValues[key] ?? fallback,
      update: async (key, value) => state.workspaceUpdate?.(key, value, workspaceValues) ?? (workspaceValues[key] = value),
    },
    globalState: { get: (_key, fallback) => fallback, update: async () => {} },
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
    subscriptions: [],
  };
}

const persistedBinding = (workspace, uri) => new QueryBindingStore(storagePaths.get(workspace), {}).get(uri);

async function activateFresh({ profiles, active = 'mock', workspace, web = false, workspaceFolder = false, unverifiedStorage = false, globalStorageUri } = {}) {
  state.commands.clear();
  state.commandContext = new Map();
  state.queryEditorRunning = false;
  state.results = undefined;
  state.applyMode = 'committed';
  state.applyFailure = undefined;
  state.applyWait = undefined;
  state.busyDirty = undefined;
  state.applyCalls = 0;
  state.backendWrites = 0;
  state.insertParams = [];
  state.queryCalls = [];
  state.queryBudgets = [];
  state.queryFailure = undefined;
  state.targetProbeFailure = undefined;
  state.queryResponse = undefined;
  state.connectionDraft = undefined;
  state.connectionTestFailure = undefined;
  state.sessionWarning = undefined;
  state.savedProfiles = [];
  state.idleClosed = [];
  state.rowsByStatement = new Map();
  state.raw = undefined;
  state.source = undefined;
  state.editTarget = undefined;
  state.mysqlTable = undefined;
  state.resultTimestampOffset = undefined;
  state.rejectSchema = false;
  state.syncedSchema = 0;
  state.openSqlSessions = false;
  state.disconnects = [];
  state.errors = [];
  state.errorDetails = [];
  state.rollbackAcknowledgement = undefined;
  state.rollbackOnTimeout = undefined;
  state.unknownOutcomes = new Map();
  state.transactionStatus = 'idle';
  state.transactionState = undefined;
  state.transactionStatusReads = 0;
  state.isolation = 'read committed';
  state.postgresNeedsUtf8 = false;
  state.currentSchema = 'public';
  state.currentSchemaReads = 0;
  state.schemaConfirmationFailure = undefined;
  state.currentDatabase = 'postgres';
  state.currentRole = 'postgres';
  state.postgresTableSnapshot = undefined;
  state.backendPid = '12';
  state.warningCounts = new Map();
  state.schemas = undefined;
  state.cancelCalls = 0;
  state.cancelledDrivers = [];
  state.cancelHelper = undefined;
  state.freshCalls = 0;
  state.abortCalls = 0;
  state.abortedDrivers = [];
  state.driverWait = undefined;
  state.freshWait = undefined;
  state.guardDriver = undefined;
  state.editTargetWait = undefined;
  state.stallSearchPath = undefined;
  state.stallTransactionStatus = undefined;
  state.metadataWait = undefined;
  state.workspaceUpdate = undefined;
  state.rows = undefined;
  state.exported = undefined;
  state.sessionTargets = [];
  state.closedScopes = [];
  state.removed = [];
  state.savedListeners = [];
  state.lastEdit = undefined;
  state.saveDestination = undefined;
  state.documents = new Map();
  state.profiles = profiles;
  state.activeProfile = active;
  state.vscode.env.uiKind = web ? state.vscode.UIKind.Web : state.vscode.UIKind.Desktop;
  state.production = false;
  state.lookupPath = ['pg_catalog', 'public', 'warehouse'];
  state.vscode.window.activeTextEditor = undefined;
  state.vscode.window.visibleTextEditors = [];
  context = contextForExtension(workspace);
  if (workspaceFolder) context.storageUri = { ...context.globalStorageUri };
  if (globalStorageUri) context.globalStorageUri = globalStorageUri;
  if (unverifiedStorage) (context.storageUri ?? context.globalStorageUri).scheme = 'vscode-remote';
  extension.activate(context);
}

before(async () => {
  globalThis.__productionCommandsTest = state;
  extension = await imported;
});

test('Copy Name refuses control characters and invisible formatting', async () => {
  await activateFresh();
  const copy = state.commands.get('dbClient.copyName');
  state.clipboard = undefined;
  for (const table of ['orders\narchive', 'orders\u202earchive', 'orders\u034farchive', 'orders\u2800archive']) {
    await copy({ kind: 'table', schema: 'shop', table });
    assert.equal(state.clipboard, undefined);
    assert.match(state.errors.at(-1), /control characters or invisible formatting/);
  }
  await copy({ kind: 'schema', schema: 'shop' });
  assert.equal(state.clipboard, 'shop');
});

test('lost COMMIT acknowledgement invalidates the old grid and does not repeat an insert', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  window.visibleTextEditors = [window.activeTextEditor];
  state.applyMode = 'unknown';

  await state.commands.get('dbClient.execute')();
  const oldId = state.results.sets[0].id;
  const changes = { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] };
  await state.results.onMessage({ type: 'apply', id: oldId, changes });

  assert.equal(state.applyCalls, 1);
  assert.equal(state.backendWrites, 1);
  assert.deepEqual(state.insertParams, [['Ada']]);
  assert.notEqual(state.results.sets[0].id, oldId);
  assert.match(state.results.sets[0].readOnly, /outcome is unknown/i);
  assert.equal(state.results.sets[0].frozen, true);

  await state.results.onMessage({ type: 'apply', id: oldId, changes });
  assert.equal(state.backendWrites, 1);
});

test('production Apply reviews every direct edit and refuses a thirteenth edit', async () => {
  const cfg = verifiedPostgresProfile({ production: true });
  await activateFresh({ profiles: [cfg] });
  state.transactionStatus = 'active';
  state.currentRole = 'warehouse_editor';
  state.rows = [[1, 'first'], [2, 'second']];
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const id = state.results.sets[0].id;
  const inserts = Array.from({ length: 10 }, (_, i) => ({ 1: 'new-row-' + i }));
  const changes = { updates: { 0: { 1: 'updated-row' } }, inserts, deletes: [1] };
  const original = window.showWarningMessage;
  const prompts = [];
  let approve = false;
  window.showWarningMessage = async (message, options, action) => {
    prompts.push({ message, detail: options.detail });
    return approve ? action : undefined;
  };
  try {
    const apply = edits => state.results.onMessage({ type: 'apply', id, changes: edits });
    await apply({ ...changes, inserts: [...inserts, { 1: 'over-the-limit' }] });
    assert.match(state.errors.at(-1), /at most 12 changes/);
    assert.equal(prompts.length, 0);
    await apply(changes);
    assert.equal(state.backendWrites, 0);
    const [{ message, detail }] = prompts;
    assert.match(message, /Apply 12 change\(s\)/);
    assert.match(message, /Configured login fixture.*Effective role warehouse_editor/);
    assert.match(detail, /DELETE FROM.*\n +\["2"\]/);
    assert.match(detail, /updated-row/);
    for (const { 1: value } of inserts) assert.ok(detail.includes(value), value);
    approve = true;
    await apply(changes);
    assert.equal(state.backendWrites, 12);
    assert.deepEqual(state.results.output.at(-1).notices, { gridState: 'pending', affected: 12 });
  } finally { window.showWarningMessage = original; }
});

test('successful Apply does not replay a manual SQL result', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  window.visibleTextEditors = [window.activeTextEditor];

  await state.commands.get('dbClient.execute')();
  const selectCount = () => state.queryCalls.filter(sql => sql === 'SELECT * FROM t').length;
  const selectCountBeforeApply = selectCount();
  const oldId = state.results.sets[0].id;
  const changes = { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] };
  await state.results.onMessage({ type: 'apply', id: oldId, changes });

  assert.equal(state.backendWrites, 1);
  assert.equal(selectCount(), selectCountBeforeApply);
  const appliedId = state.results.sets[0].id;
  await state.results.onMessage({ type: 'apply', id: oldId, changes });
  assert.equal(state.backendWrites, 1);
  assert.equal(state.results.sets[0].id, appliedId);
});

test('Execute from the command palette cannot run an inactive split editor', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const background = editor('UPDATE orders SET total = 0');
  const active = editor('plain text');
  active.document.languageId = 'plaintext';
  window.activeTextEditor = active;
  window.visibleTextEditors = [background, active];
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
});

test('Ctrl/Cmd+Enter yields to inline chat Keep and merge editor Complete Merge', () => {
  const { contributes } = JSON.parse(fs.readFileSync(join(__dirname, '../package.json'), 'utf8'));
  const { when } = contributes.keybindings.find(binding => binding.command === 'dbClient.executeCurrent');
  assert.deepEqual(when.split(' && '), ['editorTextFocus', 'editorLangId == sql', '!inlineChatVisible', '!isMergeEditor']);
});

test('result grid busy lock covers deferred, failed, and refused executions', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  window.visibleTextEditors = [window.activeTextEditor];
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.busy, false);

  let releaseApply;
  state.applyMode = 'waiting';
  state.applyWait = new Promise(resolve => { releaseApply = resolve; });
  const apply = state.results.onMessage({ type: 'apply', id: state.results.sets[0].id,
    changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.results.busy, true);
  releaseApply();
  await apply;
  assert.equal(state.results.busy, false);
  state.applyMode = 'committed';

  let finishRefresh;
  state.queryResponse = sql => sql === 'SELECT * FROM t'
    ? new Promise(resolve => { finishRefresh = resolve; }) : undefined;
  const refresh = state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id, dirty: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.results.busy, true);
  finishRefresh({ fields: [], raw: [], rows: [], affected: 0, command: 'SELECT' });
  await refresh;
  assert.equal(state.results.busy, false);
  state.queryResponse = undefined;

  let finish;
  let dispatched;
  const pending = new Promise(resolve => { finish = resolve; });
  const queryDispatched = new Promise(resolve => { dispatched = resolve; });
  state.queryResponse = sql => {
    if (sql !== 'SELECT 2') return undefined;
    dispatched();
    return pending;
  };
  window.activeTextEditor = editor('SELECT 2');
  const run = state.commands.get('dbClient.execute')();
  await queryDispatched;
  assert.equal(state.results.busy, true);
  finish({ fields: [], raw: [], rows: [], affected: 0, command: 'SELECT' });
  await run;
  assert.equal(state.results.busy, false);

  state.queryResponse = undefined;
  state.queryFailure = { sql: 'SELECT failed', error: new Error('offline') };
  window.activeTextEditor = editor('SELECT failed');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.busy, false);

  state.queryFailure = undefined;
  state.production = true;
  const warning = window.showWarningMessage;
  window.showWarningMessage = async () => undefined;
  try {
    window.activeTextEditor = editor('UPDATE t SET name = NULL');
    await state.commands.get('dbClient.execute')();
    assert.equal(state.results.busy, false);
  } finally {
    window.showWarningMessage = warning;
  }
});

test('busy acknowledgement includes an in-progress grid edit before discard confirmation', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT 1');
  window.visibleTextEditors = [window.activeTextEditor];
  await state.commands.get('dbClient.execute')();

  state.busyDirty = true;
  const warning = window.showWarningMessage;
  let discarded = false;
  window.showWarningMessage = async message => {
    if (/Discard the edits in the result grid/.test(message)) discarded = true;
    return undefined;
  };
  try {
    window.activeTextEditor = editor('SELECT 2');
    await state.commands.get('dbClient.execute')();
  } finally {
    window.showWarningMessage = warning;
    state.busyDirty = undefined;
  }
  assert.equal(discarded, true);
  assert.ok(!state.queryCalls.includes('SELECT 2'));
  assert.equal(state.results.busy, false);
});

test('PostgreSQL COMMIT with a ROLLBACK tag records a failed result', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('COMMIT');
  window.visibleTextEditors = [window.activeTextEditor];

  await state.commands.get('dbClient.execute')();

  assert.equal(state.results.output.at(-1).message, 'ROLLBACK');
  assert.equal(state.results.output.at(-1).ok, false);
});

test('a verified PostgreSQL connection refuses a backend change between production statements', async () => {
  const cfg = verifiedPostgresProfile({ production: true });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  const first = 'SELECT * FROM first_table', second = 'SELECT * FROM second_table';
  window.activeTextEditor = editor(first);
  await state.commands.get('dbClient.execute')();
  assert.ok(state.queryCalls.includes(first));
  state.backendPid = '24';
  window.activeTextEditor = editor(second);
  await state.commands.get('dbClient.execute')();
  assert.ok(!state.queryCalls.includes(second));
  assert.ok(state.abortCalls > 0);
  assert.match(state.errors.at(-1) ?? '', /target changed on a verified connection/i);
});

test('a change to a fallback PostgreSQL schema invalidates a production confirmation', async () => {
  await activateFresh();
  state.production = true;
  state.transactionStatus = 'active';
  const { window } = state.vscode;
  const sql = 'UPDATE t SET name = name';
  window.activeTextEditor = editor(sql);
  window.visibleTextEditors = [window.activeTextEditor];
  const original = window.showWarningMessage;
  let prompt;
  window.showWarningMessage = async (message, _options, action) => {
    prompt = message;
    state.lookupPath = ['pg_catalog', 'public', 'other_warehouse'];
    return action;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.match(prompt, /Search path.*warehouse/);
    assert.ok(!state.queryCalls.includes(sql));
  } finally {
    window.showWarningMessage = original;
  }
});

test('statement and grid confirmations show and recheck the actual PostgreSQL database', async () => {
  const cfg = verifiedPostgresProfile({ production: true, database: 'configured_alias' });
  await activateFresh({ profiles: [cfg] });
  state.currentDatabase = 'server_database';
  state.transactionStatus = 'active';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let changed = false;
  window.showWarningMessage = async (message, _options, action) => {
    prompts.push(message);
    if (changed) state.currentDatabase = 'different_database';
    return action;
  };
  try {
    const sql = 'UPDATE t SET name = name';
    changed = true;
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    assert.match(prompts.at(-1), /Database server_database · Configured database configured_alias/);
    assert.ok(!state.queryCalls.includes(sql));
    assert.match(state.results.output.at(-1).message, /database target changed/i);

    changed = false;
    state.currentDatabase = 'server_database';
    window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    changed = true;
    await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
    assert.match(prompts.at(-1), /Database server_database · Configured database configured_alias/);
    assert.equal(state.backendWrites, 0);
    assert.match(state.errors.at(-1), /database target changed/i);
  } finally { window.showWarningMessage = warning; }
});

test('a change to the PostgreSQL effective role invalidates production statement and grid approval', async () => {
  await activateFresh({ profiles: [verifiedPostgresProfile({ production: true, user: 'fixture_login' })] });
  state.transactionStatus = 'active';
  state.currentRole = 'initial_role';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  let changeRole = true;
  window.showWarningMessage = async (message, _options, action) => {
    assert.match(message, /Configured login fixture_login.*Effective role initial_role/);
    if (changeRole) state.currentRole = 'other_role';
    return action;
  };
  try {
    const sql = 'UPDATE t SET name = name';
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    assert.ok(!state.queryCalls.includes(sql));
    assert.match(state.results.output.at(-1).message, /target changed/i);
    state.currentRole = 'initial_role';
    changeRole = false;
    window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    changeRole = true;
    await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: {}, deletes: [], inserts: [{ 1: 'new' }] } });
    assert.equal(state.backendWrites, 0);
    assert.match(state.errors.at(-1), /target changed/i);
  } finally { window.showWarningMessage = warning; }
});


const profile = (overrides = {}) => ({
  id: 'mock', name: 'Fixture', engine: 'postgres', host: '127.0.0.1', port: 5432, user: 'fixture', ...overrides,
});
const writeProfile = overrides => {
  const cfg = profile(overrides);
  if (cfg.engine !== 'postgres' && cfg.production) cfg.mysqlWriteApproval = mysqlWriteApproval(cfg);
  // A write outside a transaction needs a Stop that can end it. Tests of closing the session clear this.
  if (cfg.engine !== 'postgres') cfg.mysqlCancellationRoute ??= mysqlCancellationApproval(cfg);
  return cfg;
};
const verifiedPostgresProfile = overrides => {
  const cfg = profile(overrides);
  return { ...cfg, postgresSessionAffinity: postgresIsolationApproval(cfg) };
};

test('legacy production MySQL permits reporting, refuses writes in batches, and creates no edit target', async () => {
  const cfg = profile({ engine: 'mysql', production: true, database: 'public' });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  assert.match(grid.readOnly, /production MySQL or MariaDB profile is read-only/);
  await state.results.onMessage({ type: 'apply', id: grid.id, changes: { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] } });
  assert.equal(state.backendWrites, 0);
  window.activeTextEditor = editor('SELECT 1; UPDATE t SET n = 1; SELECT 2');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, ['SELECT * FROM t', 'SELECT 1']);
  assert.match(state.results.output.at(-1).notices.notRunGuidance, /read-only/);
});

test('production MySQL deadline uses Stop only for the dispatched statement', async () => {
  const cfg = profile({ engine: 'mysql', production: true });
  await activateFresh({ profiles: [cfg] });
  const driver = await state.connections.driver(cfg);
  driver.mysqlQueryTimeoutMs = 20;
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT 1; SELECT 2');
  let release;
  state.queryResponse = () => new Promise(resolve => { release = resolve; });
  driver.cancel = async () => {
    state.cancelCalls++;
    release({ fields: [], raw: [], rows: [] });
  };
  await state.commands.get('dbClient.execute')();
  assert.equal(state.cancelCalls, 1);
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
});

test('Run Statement dispatches an entire PostgreSQL rule with the cursor on its last action', async () => {
  await activateFresh();
  state.production = true;
  state.transactionStatus = 'active';
  const rule = 'CREATE RULE copy_note AS ON INSERT TO note DO ALSO (INSERT INTO audit VALUES (1); INSERT INTO audit VALUES (2);)';
  state.vscode.window.activeTextEditor = editor(`${rule};\nSELECT 2;`, undefined, rule.lastIndexOf('INSERT'));
  await state.commands.get('dbClient.executeCurrent')();
  assert.equal(state.queryCalls.filter(sql => sql === rule).length, 1);
  assert.deepEqual(state.results.output.map(r => r.sql), ['Credential-related SQL hidden']);
  assert.equal(state.results.output[0].sensitive, true);
});

test('Run Statement at the start of an adjacent statement dispatches that statement', async () => {
  await activateFresh();
  state.vscode.window.activeTextEditor = editor('SELECT 1;SELECT 2;', undefined, 9);
  await state.commands.get('dbClient.executeCurrent')();
  assert.deepEqual(state.queryCalls, ['SELECT 2']);
});

test('Run Statement with the cursor after the last statement runs nothing and says where to put it', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const info = window.showInformationMessage, messages = [];
  window.showInformationMessage = async message => { messages.push(message); };
  try {
    const sql = 'SELECT 1;\nDELETE FROM orders;\n\n\n-- notes\n\n';
    for (const offset of [sql.indexOf('\n\n') + 1, sql.indexOf('notes'), sql.length]) {
      window.activeTextEditor = editor(sql, undefined, offset);
      await state.commands.get('dbClient.executeCurrent')();
    }
    assert.deepEqual(state.queryCalls, []);
    assert.deepEqual(messages, Array(3).fill('Put the cursor in a statement to run it, or select the SQL and use Run Selection or All.'));
  } finally { window.showInformationMessage = info; }
});

test('opaque PostgreSQL production statements require verified isolation even inside an open transaction', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const production = profile({ production: true });
  await activateFresh({ profiles: [production] });
  const { window } = state.vscode;
  const statements = ['UPDATE t SET name = name', 'SELECT * FROM t', 'SELECT public.fixture_count()', 'COMMIT'];
  for (const status of ['idle', 'active']) {
    state.transactionStatus = status;
    for (const sql of statements) {
      window.activeTextEditor = editor(sql);
      await state.commands.get('dbClient.execute')();
      assert.match(state.errors.at(-1), /requires a verified endpoint session/i, sql);
    }
    assert.deepEqual(state.queryCalls, []);
  }
  window.activeTextEditor = editor('ROLLBACK');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, ['ROLLBACK']);

  const verified = { ...production, postgresSessionAffinity: postgresIsolationApproval(production) };
  await activateFresh({ profiles: [verified] });
  for (const sql of statements) {
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    assert.equal(state.queryCalls.at(-1), sql);
  }
});

test('PostgreSQL session-default settings require affinity even inside an untrusted transaction pool', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const production = profile({ production: true });
  const sql = 'SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE';
  await activateFresh({ profiles: [production] });
  state.transactionStatus = 'active';
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /requires a verified endpoint session/i);

  const verified = { ...production, postgresSessionAffinity: postgresIsolationApproval(production) };
  state.profiles = [verified];
  state.transactionStatus = 'idle';
  state.queryCalls = [];
  state.errors = [];
  const warning = state.vscode.window.showWarningMessage;
  let prompt;
  state.vscode.window.showWarningMessage = async (message, _options, action) => { prompt = message; return action; };
  try {
    state.vscode.window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
  } finally { state.vscode.window.showWarningMessage = warning; }
  assert.match(prompt, /Configured login fixture.*Effective role postgres/);
  assert.match(prompt, /Schema public \(session default\)/);
  assert.ok(state.queryCalls.includes(sql));

  state.profiles = [verified];
  state.queryCalls = [];
  state.results.clearOutput();
  const changedWarning = state.vscode.window.showWarningMessage;
  state.vscode.window.showWarningMessage = async (message, _options, action) => {
    state.profiles = [production];
    return action;
  };
  try {
    state.vscode.window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
  } finally { state.vscode.window.showWarningMessage = changedWarning; }
  assert.ok(!state.queryCalls.includes(sql), 'the session-wide setting must never reach the changed endpoint');
  assert.match(state.results.output.at(-1)?.message ?? state.errors.at(-1), /changed|verified endpoint|explicit transaction/i);
});

test('prepared transactions and SQL-level backend state require a verified production endpoint', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const production = profile({ production: true });
  const verified = { ...production, postgresSessionAffinity: postgresIsolationApproval(production) };
  const commands = [
    ['active', "PREPARE TRANSACTION 'fixture'"], ['idle', "COMMIT PREPARED 'fixture'"], ['idle', "ROLLBACK PREPARED 'fixture'"],
    ['active', 'PREPARE fixture AS SELECT 1'], ['active', 'EXECUTE fixture'], ['active', 'DEALLOCATE fixture'],
    ['active', 'LISTEN channel'], ['active', 'UNLISTEN channel'],
  ];
  for (const cfg of [production, verified]) {
    await activateFresh({ profiles: [cfg] });
    for (const [status, sql] of commands) {
      state.transactionStatus = status;
      state.vscode.window.activeTextEditor = editor(sql);
      await state.commands.get('dbClient.execute')();
      assert.equal(state.queryCalls.includes(sql), cfg === verified, sql);
      if (cfg === production) assert.match(state.errors.at(-1), /requires a verified endpoint session/i);
    }
  }
});

test('command history separates a completed PostgreSQL result discard from a statement that was never sent', async () => {
  const production = profile({ production: true });
  await activateFresh({ profiles: [production] });
  const { PostgresEncodingError } = await import('../src/drivers.ts');
  const sql = 'SELECT 1';
  for (const completed of [false, true]) {
    state.queryFailure = { sql, error: new PostgresEncodingError(completed ? 'Completed. Check effects before retrying.' : 'No statement was sent.', completed) };
    state.vscode.window.activeTextEditor = editor(`${sql}; SELECT 2`);
    await state.commands.get('dbClient.execute')();
    const entry = state.results.output.at(-1);
    assert.equal(entry.production, true);
    assert.equal(entry.notices.encoding, completed ? 'result-discarded' : 'not-sent');
    assert.equal(entry.ok, false);
    assert.ok(!state.queryCalls.includes('SELECT 2'));
    assert.equal(state.unknownOutcomes.size, 0);
  }
});

test('an encoding error in the approved target recheck records that the user statement was never sent', async () => {
  await activateFresh({ profiles: [verifiedPostgresProfile({ production: true })] });
  state.transactionStatus = 'active';
  const { PostgresEncodingError } = await import('../src/drivers.ts');
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const sql = 'UPDATE t SET name = name';
  window.activeTextEditor = editor(sql);
  window.showWarningMessage = async (_message, _options, action) => {
    const probe = state.queryCalls.find(query => query.includes('pg_catalog.current_schemas(true)'));
    assert.ok(probe);
    state.queryFailure = { sql: probe, error: new PostgresEncodingError('The target probe completed.', true) };
    return action;
  };
  try { await state.commands.get('dbClient.execute')(); }
  finally { window.showWarningMessage = warning; }
  assert.ok(!state.queryCalls.includes(sql));
  const entry = state.results.output.at(-1);
  assert.equal(entry.notices.encoding, 'not-sent');
  assert.match(entry.message, /SQL statement was not sent/);
});

test('history honors promotion during query execution and defaults to privacy if the profile disappears', async () => {
  const cfg = profile({ production: false });
  for (const next of [[{ ...cfg, production: true }], []]) {
    await activateFresh({ profiles: [cfg] });
    let entered, finish;
    const dispatched = new Promise(resolve => { entered = resolve; });
    const response = new Promise(resolve => { finish = resolve; });
    state.queryResponse = sql => {
      if (sql !== 'SELECT 1') return;
      entered();
      return response;
    };
    state.vscode.window.activeTextEditor = editor('SELECT 1');
    const execution = state.commands.get('dbClient.execute')();
    await dispatched;
    state.profiles = next;
    finish({ fields: [], raw: [], rows: [], command: 'SELECT' });
    await execution;
    assert.equal(state.results.output.at(-1)?.production, true);
  }
});

test('grid success and failure history honor promotion while Apply is in flight', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const cfg = profile({ production: false });
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  for (const failure of [undefined, new Error('fixture server message')]) {
    await activateFresh({ profiles: [cfg] });
    state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    let finish;
    state.applyMode = 'waiting';
    state.applyFailure = failure;
    state.applyWait = new Promise(resolve => { finish = resolve; });
    const applying = state.results.onMessage({ type: 'apply', id: state.results.sets[0].id,
      changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
    await new Promise(resolve => setImmediate(resolve));
    state.profiles = [{ ...cfg, production: true }];
    finish();
    await applying;
    assert.equal(state.applyCalls, 1);
    const entry = state.results.output.at(-1);
    assert.equal(entry.ok, !failure);
    assert.equal(entry.production, true);
    if (failure) {
      assert.match(state.errors.at(-1), /details hidden/i);
      assert.doesNotMatch(state.errors.at(-1), /fixture server message/);
    }
  }
});

test('a grid error for a credential column hides its value on a development connection', async () => {
  await activateFresh();
  state.editTarget = { schema: 'public', table: 't', columns: ['id', 'password'], pk: ['id'], canDelete: true };
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  state.applyFailure = new Error('Duplicate value DEMO-ONLY');
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id,
    changes: { updates: { 0: { 1: 'DEMO-ONLY' } }, inserts: [], deletes: [] } });
  assert.equal(state.results.output.at(-1).sensitive, true);
  assert.match(state.errors.at(-1), /details hidden/i);
  assert.doesNotMatch(state.errors.at(-1), /DEMO-ONLY/);
});

test('a MySQL grid is read only when its ENUM or SET key has an empty member that prints like another key', async () => {
  const { editTarget } = await import('../src/drivers.ts');
  const target = columnType => editTarget({
    engine: 'mysql', ph: () => '?', quoteId: name => '`' + name + '`',
    source: async () => ({ schema: 'fixture', table: 'items', columns: ['k'] }),
    async query(sql) {
      if (sql.startsWith('SELECT k.column_name')) return { rows: [['k']] };
      if (sql.startsWith('SHOW CREATE TABLE')) return { fields: ['Table', 'Create Table'], rows: [['items', 'CREATE TABLE items (k INT PRIMARY KEY)']] };
      if (sql.startsWith('SELECT t.ENGINE')) return { rows: [['InnoDB', 'YES']] };
      if (sql.startsWith('SELECT COLUMN_NAME')) return { rows: [['k', 'utf8mb4', columnType]] };
      return { rows: [] };
    },
  }, [{ columnType: 254 }]);
  for (const columnType of ["enum('','a')", "set('a','')"]) {
    assert.match(await target(columnType), /ENUM or SET value that shows the same as another key/, columnType);
  }
  for (const columnType of ["enum('a','b')", "set('a','b,c')", "enum('''','a')"]) {
    assert.equal(typeof await target(columnType), 'object', columnType);
  }
});

const postgresGridFixture = ({ dataTypeID = 23, serverEncoding = 'UTF8', schemaTrusted = true } = {}) => {
  const source = { schema: 'fixture', table: 'items', columns: ['id', 'label'], tableOid: 1, columnIds: [1, 2] };
  const settings = {
    transaction_isolation: 'read committed', transaction_read_only: 'off', client_encoding: 'UTF8',
    extra_float_digits: '3', server_version_num: '160000', DateStyle: 'ISO, MDY', server_encoding: serverEncoding,
  };
  const fields = [{ tableID: 1, columnID: 1, name: 'id', dataTypeID }, { tableID: 1, columnID: 2, name: 'label', dataTypeID: 25 }];
  const queries = [];
  const driver = {
    engine: 'postgres', ph: index => '$' + index, quoteId: name => '"' + name + '"',
    source: async () => source, transactionStatus: async () => 'idle', abort() {},
    async query(sql) {
      queries.push(sql);
      if (sql.startsWith('SHOW ')) return { rows: [[settings[sql.split(' ')[1]]]] };
      if (sql.includes('pg_catalog.pg_settings')) return { rows: [['lock_timeout', '100'], ['statement_timeout', '100']] };
      if (sql.includes('pg_catalog.pg_has_role')) return { rows: schemaTrusted ? [['1']] : [] };
      if (sql.includes('pg_catalog.to_regclass') || sql.includes('SELECT xmin')) return { rows: [['1']] };
      if (sql.includes('LIMIT 0')) return { raw: fields, rows: [] };
      if (sql.includes('pg_get_indexdef')) return { rows: [['id']] };
      if (sql.includes('SELECT a.attname')) return { rows: [['id'], ['label']] };
      return { rows: [], affected: 1 };
    },
  };
  const insert = { sql: 'INSERT INTO "fixture"."items" ("id") VALUES ($1)', params: ['2'] };
  return { driver, queries, raw: fields, target: { ...source, pk: ['id'], canDelete: true }, insert };
};

test('a PostgreSQL text key is read only in a database encoding that shows two stored keys as the same text', async () => {
  const { editTarget, applyEdits } = await import('../src/drivers.ts');
  for (const serverEncoding of ['EUC_JP', 'EUC_JIS_2004', 'EUC_TW']) {
    const fixture = postgresGridFixture({ dataTypeID: 25, serverEncoding });
    assert.match(await editTarget(fixture.driver, fixture.raw), /encoding can show two different text keys the same/, serverEncoding);
    await assert.rejects(applyEdits(fixture.driver, [fixture.insert], undefined, fixture.target), /encoding can show two different text keys/);
    assert.ok(!fixture.queries.includes(fixture.insert.sql));
  }
  for (const [dataTypeID, serverEncoding] of [[23, 'EUC_JP'], [25, 'UTF8'], [25, 'LATIN1']]) {
    const fixture = postgresGridFixture({ dataTypeID, serverEncoding });
    assert.deepEqual(await editTarget(fixture.driver, fixture.raw), fixture.target, `${dataTypeID} ${serverEncoding}`);
  }
});

test('a PostgreSQL "char" key is read only because older servers send its high-bit bytes as invalid UTF-8', async () => {
  const { editTarget } = await import('../src/drivers.ts');
  const fixture = postgresGridFixture({ dataTypeID: 18 });
  assert.match(await editTarget(fixture.driver, fixture.raw), /primary key type cannot be matched reliably/);
});

test('PostgreSQL grid edits refuse a table whose schema another role could rename during Apply', async () => {
  const { editTarget, applyEdits } = await import('../src/drivers.ts');
  const untrusted = postgresGridFixture({ schemaTrusted: false });
  assert.match(await editTarget(untrusted.driver, untrusted.raw), /another role owns this table’s schema/);
  await assert.rejects(applyEdits(untrusted.driver, [untrusted.insert], undefined, untrusted.target), /another role owns this table’s schema/);
  // The refusal comes before any statement that resolves the table name again.
  assert.ok(!untrusted.queries.some(sql => sql.includes('LIMIT 0') || sql === untrusted.insert.sql));
  const trusted = postgresGridFixture();
  assert.deepEqual(await editTarget(trusted.driver, trusted.raw), trusted.target);
  assert.equal(await applyEdits(trusted.driver, [trusted.insert], undefined, trusted.target), 'committed');
});

test('a retained grid refuses Apply after its unverified PostgreSQL route is promoted', async () => {
  const cfg = profile({ production: false });
  await activateFresh({ profiles: [cfg] });
  state.transactionStatus = 'active';
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  assert.equal(grid.readOnly, undefined);
  state.profiles = [{ ...cfg, production: true }];
  await state.results.onMessage({ type: 'apply', id: grid.id,
    changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
  assert.equal(state.applyCalls, 0);
  assert.match(state.errors.at(-1), /Production setting changed/i);
});

test('grid Apply and default schema review disclose the shared transaction across editors', async () => {
  const cfg = profile({ engine: 'mysql', production: false });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('BEGIN', 'untitled:mysql-owner.sql');
  await state.commands.get('dbClient.execute')();
  state.transactionStatus = 'active';
  window.activeTextEditor = editor('SELECT * FROM t', 'untitled:mysql-grid.sql');
  await state.commands.get('dbClient.execute')();
  const warning = window.showWarningMessage, reviewed = [];
  window.showWarningMessage = async (_message, { detail }, action) => {
    reviewed.push(detail);
    if (action === 'Apply') return action;
  };
  try {
    await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id,
      changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
    await state.commands.get('dbClient.setDefaultSchema')({ kind: 'schema', cfg, schema: 'analytics' });
  } finally { window.showWarningMessage = warning; }
  assert.match(reviewed[0], /changes will remain pending[\s\S]*untitled:mysql-owner\.sql/i);
  assert.match(reviewed[1], /untitled:mysql-owner\.sql[\s\S]*subsequent statements in this shared SQL session/i);
  assert.equal(state.results.output.at(-1).notices.gridState, 'pending');
  assert.equal(state.currentSchema, 'public');
});

test('the original MySQL SQL session supplies fixed timestamp metadata after reading results', async () => {
  const cfg = profile({ engine: 'mysql', production: false });
  await activateFresh({ profiles: [cfg] });
  state.raw = [{ columnType: 3 }, { columnType: 7 }];
  const sql = 'SELECT * FROM t';
  const showZone = "SHOW SESSION VARIABLES WHERE Variable_name = 'time_zone'";
  for (const [zone, expected] of [['+00:00', '+00:00'], ['SYSTEM', undefined], [undefined, undefined]]) {
    state.queryCalls = [];
    state.queryResponse = query => {
      if (query !== showZone) return;
      if (zone === undefined) throw new Error('fixture metadata failure');
      return { rows: [['time_zone', zone]] };
    };
    state.vscode.window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, [sql, showZone]);
    assert.equal(state.resultTimestampOffset, expected);
  }
});

test('shared unbound transaction confirmations disclose the editor that opened the transaction', async () => {
  await activateFresh({ profiles: [verifiedPostgresProfile({ production: true })] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('BEGIN', 'untitled:owner.sql');
  await state.commands.get('dbClient.execute')();
  state.transactionStatus = 'active';
  const warning = window.showWarningMessage;
  let prompt;
  window.showWarningMessage = async (message, _options, action) => { prompt = message; return action; };
  try {
    window.activeTextEditor = editor('UPDATE t SET name = name', 'untitled:other.sql');
    await state.commands.get('dbClient.execute')();
  } finally { window.showWarningMessage = warning; }
  assert.match(prompt, /Shared SQL session.*last explicit BEGIN issued from untitled:owner\.sql.*other SQL editors share this transaction/i);
});

test('shared MySQL COMMIT confirmations disclose the shared-session consequence', async () => {
  await activateFresh({ profiles: [writeProfile({ engine: 'mysql', production: true, port: 3306 })] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('BEGIN', 'untitled:mysql-owner.sql');
  await state.commands.get('dbClient.execute')();
  state.transactionStatus = 'active';
  const warning = window.showWarningMessage;
  let prompt;
  window.showWarningMessage = async (message, _options, action) => { prompt = message; return action; };
  try {
    window.activeTextEditor = editor('COMMIT', 'untitled:mysql-other.sql');
    await state.commands.get('dbClient.execute')();
  } finally { window.showWarningMessage = warning; }
  assert.match(prompt, /Effective account fixture@localhost · Roles at login NONE/);
  assert.match(prompt, /Shared SQL session.*last explicit BEGIN issued from untitled:mysql-owner\.sql/);
});

test('an unverified production PostgreSQL pool can run scalar checks and cannot read a relation', async () => {
  await activateFresh({ profiles: [profile({ production: true })] });
  const sql = 'SELECT * FROM t';
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /requires a verified endpoint session/i);

  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
  assert.doesNotMatch(state.results.sets[0].targetLabel, /Schema/);

});

test('a production session can confirm a UTF8 reset without reading names with the wrong decoder', async () => {
  await activateFresh();
  state.production = true;
  state.postgresNeedsUtf8 = true;
  const { PostgresEncodingError } = await import('../src/drivers.ts');
  state.queryFailure = { sql: 'SELECT 1', error: new PostgresEncodingError('No statement was sent.') };
  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.unknownOutcomes.size, 0);
  const sql = "SET client_encoding TO 'UTF8'";
  const { window } = state.vscode;
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  let confirmed = false;
  window.showWarningMessage = async (question, { detail }, action) => {
    assert.match(question, /Production.*Configured database.*Current SQL session/);
    assert.equal(detail, 'This changes backend session state and can affect subsequent transactions.\n\n' + sql);
    confirmed = true;
    return action;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.equal(confirmed, true);
    assert.deepEqual(state.queryCalls, ['SELECT 1', sql]);
  } finally { window.showWarningMessage = warning; }
});

test('a repeatable-read PostgreSQL transaction is confirmed without a probe that would take its snapshot', async () => {
  await activateFresh({ profiles: [verifiedPostgresProfile({ production: true })] });
  state.transactionStatus = 'active';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  window.showWarningMessage = async (message, _options, action) => { prompts.push(message); return action; };
  const probes = () => state.queryCalls.filter(sql => sql.includes('pg_catalog.current_schemas(true)')).length;
  try {
    window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    const probed = probes();
    assert.ok(probed);

    state.isolation = 'repeatable read';
    await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
    assert.match(state.errors.at(-1), /read-committed transaction/);
    assert.equal(state.applyCalls, 0);

    const sql = 'LOCK TABLE invoices IN EXCLUSIVE MODE';
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    assert.match(prompts.at(-1), /Current transaction/);
    assert.equal(state.queryCalls.at(-1), sql);
    assert.equal(probes(), probed);
  } finally { window.showWarningMessage = warning; }
});

test('an in-transaction PostgreSQL schema never replaces the saved reconnect target', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const uri = 'file:///schema.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const workspace = { queryBindings: { [uri]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } } };
  await activateFresh({ profiles: [cfg], workspace });
  const { window } = state.vscode;
  window.activeTextEditor = editor('', uri);
  const execute = sql => {
    window.activeTextEditor.document.getText = () => sql + `;\n-- SQL Workbench bound query ${token}\n`;
    return state.commands.get('dbClient.execute')();
  };
  state.transactionStatus = 'active';
  state.currentSchema = 'temporary';
  await execute('SET LOCAL search_path TO temporary');
  assert.equal(state.sessionTargets.at(-1).schema, 'public');
  assert.equal(persistedBinding(workspace, uri).schema, 'public');
  state.transactionStatus = 'idle';
  state.currentSchema = 'public';
  await execute('ROLLBACK');
  assert.equal(persistedBinding(workspace, uri).schema, 'public');

  state.transactionStatus = 'active';
  state.currentSchema = 'warehouse';
  await execute('SET search_path TO warehouse');
  assert.equal(persistedBinding(workspace, uri).schema, 'public');
  state.transactionStatus = 'idle';
  await execute('COMMIT');
  assert.equal(persistedBinding(workspace, uri).schema, 'warehouse');

  state.currentSchema = 'autocommit';
  await execute('SET search_path TO autocommit');
  assert.equal(persistedBinding(workspace, uri).schema, 'autocommit');
});

test('restored workspaces independently gate both the shared profile and each saved query copy', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const { UsedSessionStore } = await import('../src/used-session-store.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000581';
  const a = 'file:///recovery-a.sql', b = 'file:///recovery-b.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [a]: binding, [b]: binding } };
  const path = contextForExtension(workspace).globalStorageUri.fsPath;
  for (let i = 0; i < 2; i++) {
    const owner = new UsedSessionStore(path, {});
    owner.record('profiles', cfg.id, true);
    owner.record('tokens', token, true);
    owner.close();
  }
  for (let i = 0; i < 2; i++) {
    await activateFresh({ profiles: [cfg], workspace, workspaceFolder: true });
    for (const uri of [a, b, 'file:///unbound.sql']) {
      const sql = uri === 'file:///unbound.sql' ? 'SELECT 1' : 'SELECT 1;\n-- SQL Workbench bound query ' + token;
      state.vscode.window.activeTextEditor = editor(sql, uri);
      const before = state.queryCalls.length;
      await state.commands.get('dbClient.execute')();
      assert.equal(state.queryCalls.length, before, 'first run should report session loss for ' + uri);
      await state.commands.get('dbClient.execute')();
      assert.equal(state.queryCalls.length, before + 1, 'reviewed retry should run for ' + uri);
    }
    // Keep this recovered host live while the next workspace restores.
  }
  await extension.deactivate();
});

test('server code that changes the PostgreSQL search_path updates the shown schema', async () => {
  await activateFresh();
  const execute = async sql => { state.vscode.window.activeTextEditor = editor(sql); await state.commands.get('dbClient.execute')(); };
  state.transactionStatus = 'idle';
  state.currentSchema = state.searchPath = 'tenant_a';
  await execute('SET search_path TO tenant_a');
  assert.match(state.status.text, /tenant_a/);
  state.queryResponse = sql => { if (sql.startsWith('SELECT use_tenant')) state.currentSchema = state.searchPath = 'tenant_b'; };
  await execute("SELECT use_tenant('tenant_b')");
  assert.match(state.status.text, /tenant_b/);
  state.queryResponse = undefined;
  state.searchPath = undefined;
});

test('a sibling window changing the binding during approval stops dispatch on the old schema', async () => {
  const { connectionTarget, postgresIsolationApproval } = await import('../src/operation-target.ts');
  const cfg = profile({ production: true });
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  const uri = 'file:///shared.sql';
  const token = '00000000-0000-4000-8000-000000000032';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [uri]: binding } };
  await activateFresh({ profiles: [cfg], workspace });
  const sibling = new QueryBindingStore(storagePaths.get(workspace), {});
  const { window } = state.vscode;
  const sql = 'UPDATE accounting SET total = 4';
  window.activeTextEditor = editor(sql + ';\n-- SQL Workbench bound query ' + token, uri);
  const original = window.showWarningMessage;
  let reviewed = false;
  window.showWarningMessage = async (_question, options, action) => {
    assert.ok(options.detail.includes(sql));
    const current = sibling.get(uri);
    sibling.compareAndSet(uri, current, { ...current, schema: 'warehouse' });
    reviewed = true;
    return action;
  };
  try { await state.commands.get('dbClient.execute')(); }
  finally { window.showWarningMessage = original; }
  assert.ok(reviewed);
  assert.ok(!state.queryCalls.includes(sql));
  assert.equal(sibling.get(uri).schema, 'warehouse');
  assert.match(state.results.output.at(-1)?.message ?? state.errors.at(-1), /query target changed/i);
});

test('Run All reads the editor snapshot a bounded number of times and rechecks a changed version', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mariadb' })] });
  const tab = editor('');
  const statements = Array.from({ length: 100 }, (_, index) => 'SELECT ' + index);
  let text = statements.join(';\n') + ';';
  let reads = 0;
  tab.document.getText = () => { reads++; return text; };
  state.vscode.window.activeTextEditor = tab;
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, statements);
  assert.ok(reads < 10, `Read the same document ${reads} times`);
  text += '\n-- SQL Workbench bound query 00000000-0000-4000-8000-000000000081';
  tab.document.version++;
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, statements);
});

test('handwritten SELECT reaches the server unchanged and its displayed result is capped', async () => {
  await activateFresh();
  const sql = 'SELECT function_with_side_effects() FROM t';
  state.rows = Array.from({ length: 1001 }, () => [1, 'Ada']);
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.equal(state.results.sets[0].rows.length, 1000);
  assert.match(state.results.output.at(-1).message, /later rows were discarded/);
  assert.doesNotMatch(state.results.output.at(-1).message, /server still sent/);
});

test('a MySQL read the server ran to the end says so, and a profile with no Stop choice hears once that Stop closes its session', async () => {
  const legacy = profile({ engine: 'mysql', production: false });
  for (const cfg of [legacy, { ...legacy, mysqlCancellationRoute: mysqlCloseOnStopChoice(legacy) }]) {
    await activateFresh({ profiles: [cfg] });
    const { window } = state.vscode;
    const info = window.showInformationMessage, messages = [];
    window.showInformationMessage = async message => { messages.push(message); };
    try {
      state.queryResponse = sql => sql === 'SELECT * FROM t' && { fields: ['id'], raw: [], rows: [[1]], truncated: true, drained: true, command: 'SELECT' };
      for (let run = 0; run < 2; run++) {
        window.activeTextEditor = editor('SELECT * FROM t');
        await state.commands.get('dbClient.execute')();
      }
      assert.match(state.results.output.at(-1).message, /later rows were discarded \(row limit 1000\) · The server still sent every row\. Add LIMIT/);
      assert.deepEqual(messages, cfg === legacy
        ? ['Stop closes the SQL session of Fixture: the server may still finish, and commit, a running statement. Choose Query cancellation in Edit Connection.'] : []);
    } finally { window.showInformationMessage = info; }
  }
});

test('a grid deadlock blocks later SQL on the session until the rollback is acknowledged', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  state.applyMode = 'deadlock';
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] } });
  assert.match(state.results.sets[0].readOnly, /server rolled back the open transaction/i);

  const sql = 'SELECT * FROM view_with_side_effects';
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  window.showWarningMessage = async (_message, _options, action) => {
    assert.equal(action, 'Acknowledge Rollback');
    return undefined;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.ok(!state.queryCalls.includes(sql));
  } finally {
    window.showWarningMessage = warning;
  }
  await state.commands.get('dbClient.execute')();
  assert.ok(state.queryCalls.includes(sql));
});

test('a restored query with a legacy marker uses its saved target and an ordinary file uses the active connection', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const original = profile({ id: 'bound', name: 'Bound' });
  const active = profile({ name: 'Active', port: 6432 });
  const uri = 'file:///query.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const workspace = { queryBindings: { [uri]: { profileId: original.id, target: connectionTarget(original), schema: 'warehouse', token } } };
  await activateFresh({ profiles: [original, active], workspace });
  state.vscode.window.activeTextEditor = editor(`SELECT id FROM t;\n\n-- SQL Workbench bound query ${token}\n`, uri);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.sessionTargets.map(({ cfg, schema }) => [cfg.id, schema]), [[original.id, 'warehouse']]);
  assert.match(state.results.sets[0].targetLabel, /Bound/);

  state.vscode.window.activeTextEditor = editor('SELECT id FROM t;', 'file:///ordinary.sql');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.sessionTargets.at(-1).cfg.id, active.id);
});

test('an unavailable or replaced bound document requires explicit target selection', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const original = profile({ id: 'bound', name: 'Bound' });
  const active = profile({ name: 'Active', port: 6432 });
  const uri = 'file:///query.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const newToken = '00000000-0000-4000-8000-000000000002';
  const marker = value => `SELECT id FROM t;\n-- SQL Workbench bound query ${value}\n`;
  const workspace = { queryBindings: { [uri]: { profileId: original.id, target: connectionTarget(original), schema: 'warehouse', token } } };
  const { window } = state.vscode;
  const originalPick = window.showQuickPick;
  let picks = 0;
  window.showQuickPick = async () => { picks++; };
  try {
    for (const [profiles, content, path] of [
      [[{ ...original, host: 'different.example' }, active], marker(token), uri],
      [[{ ...original, id: 'impostor' }, active], marker(token), uri],
      [[original, active], marker(newToken), uri],
      [[original, active], 'SELECT id FROM t;', uri],
      [[original, active], marker(token), 'file:///copied.sql'],
      [[original, active], 'SELECT id FROM t;', 'file:///Fixture · warehouse.sql'],
    ]) {
      await activateFresh({ profiles, workspace });
      window.activeTextEditor = editor(content, path);
      state.targetChanged();
      assert.match(state.status.text, /Choose Query Target/);
      await state.commands.get('dbClient.execute')();
      assert.deepEqual(state.sessionTargets, []);
      assert.deepEqual(state.queryCalls, []);
    }
    assert.equal(picks, 6);
  } finally {
    window.showQuickPick = originalPick;
  }
});

test('restart retires externally deleted query bindings only on a reachable filesystem', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ production: false });
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token: '00000000-0000-4000-8000-000000000012' };
  const root = 'file:///queries';
  const missing = root + '/gone.sql', existing = root + '/existing.sql', denied = root + '/denied.sql';
  const offline = 'file:///unavailable/old.sql';
  const workspace = { queryBindings: Object.fromEntries([missing, existing, denied, offline].map(uri => [uri, binding])) };
  const vs = state.vscode;
  const folders = vs.workspace.workspaceFolders, stat = vs.workspace.fs.stat;
  vs.workspace.workspaceFolders = [{ uri: vs.Uri.parse(root) }];
  vs.workspace.fs.stat = async uri => {
    if (uri.toString() === root) return { type: vs.FileType.Directory };
    if (uri.toString() === existing) return { type: vs.FileType.File };
    if (uri.toString() === denied) throw new Error('Permission denied');
    throw new vs.FileSystemError('Missing');
  };
  try {
    await activateFresh({ profiles: [cfg], workspace, workspaceFolder: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(persistedBinding(workspace, missing), undefined);
    for (const uri of [existing, denied, offline]) assert.deepEqual(persistedBinding(workspace, uri), binding);
  } finally {
    vs.workspace.workspaceFolders = folders;
    vs.workspace.fs.stat = stat;
  }
});

test('deleting a query folder retires its own bindings and URI recovery data', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const { UsedSessionStore } = await import('../src/used-session-store.ts');
  const cfg = profile({ production: false });
  const token = '00000000-0000-4000-8000-000000000012';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const removed = 'file:///queries/subfolder/old.sql', retained = 'file:///queries-other/shared.sql';
  const workspace = { queryBindings: { [removed]: binding, [retained]: binding }, usedSqlSessions: { tokens: [token] } };
  await activateFresh({ profiles: [cfg], workspace, workspaceFolder: true });
  const recovery = () => new UsedSessionStore(storagePaths.get(workspace), {});
  assert.equal(recovery().hasBindingLoss(token, removed), true);
  assert.equal(recovery().hasBindingLoss(token, retained), true);

  state.deleted({ files: [new state.vscode.Uri('file:///queries')] });
  assert.equal(persistedBinding(workspace, removed), undefined);
  assert.deepEqual(persistedBinding(workspace, retained), binding);
  assert.equal(recovery().hasBindingLoss(token, removed), false);
  assert.equal(recovery().hasBindingLoss(token, retained), true);
});

test('a marker line with a long blank run is scanned in linear time', async () => {
  await activateFresh({ profiles: [profile()] });
  // The previous lazy token retried the blank run at every character: seconds here, minutes for a 1 MB line.
  state.vscode.window.activeTextEditor = editor(`SELECT 1;\n-- SQL Workbench bound query x${' '.repeat(100_000)}y\n`, 'file:///long.sql');
  const started = performance.now();
  state.targetChanged();
  assert.ok(performance.now() - started < 1000);
  assert.match(state.status.text, /Choose Query Target/);
});

test('Choose Query Target uses the chosen PostgreSQL dialect before editing a dollar literal', async () => {
  const mysql = profile({ id: 'mysql', name: 'MySQL', engine: 'mysql', port: 3306 });
  const postgres = profile({ id: 'postgres', name: 'PostgreSQL', engine: 'postgres' });
  const sql = 'SELECT $body$\n-- SQL Workbench bound query fake\n$body$';
  await activateFresh({ profiles: [mysql, postgres], active: mysql.id });
  state.schemas = ['public'];
  const { window } = state.vscode;
  const originalPick = window.showQuickPick;
  window.showQuickPick = async items => {
    const list = await items;
    return Array.isArray(list) ? list.find(item => item.cfg?.id === postgres.id) ?? list[0] : undefined;
  };
  try {
    const active = editor(sql, 'file:///literal.sql');
    window.activeTextEditor = active;
    state.targetChanged();
    assert.match(state.status.text, /Choose Query Target/);
    await state.commands.get('dbClient.chooseQueryTarget')();
    assert.equal(state.lastEdit.replaces.length, 0);
    assert.equal(state.lastEdit.deletes.length, 0);
    assert.equal(state.lastEdit.inserts.length, 1);
    assert.equal(state.lastEdit.inserts[0].position.offset, sql.length);
    assert.match(state.lastEdit.inserts[0].text, /^\n-- SQL Workbench bound query [^\r\n]+\n$/);

    window.activeTextEditor = editor("SELECT 'unfinished", 'file:///draft.sql');
    await state.commands.get('dbClient.chooseQueryTarget')();
    assert.equal(state.lastEdit.inserts[0].position.offset, 0);
    assert.match(state.lastEdit.inserts[0].text, /^-- SQL Workbench bound query [^\r\n]+\n$/);
  } finally { window.showQuickPick = originalPick; }
});

test('Choose Query Target discards stale marker offsets if the SQL changes while persisting session loss', async () => {
  const token = '00000000-0000-4000-8000-000000000053';
  await activateFresh({ profiles: [profile()], workspace: { usedSqlSessions: { tokens: [token] } } });
  state.schemas = ['public'];
  const { window } = state.vscode;
  const picker = window.showQuickPick;
  window.showQuickPick = async items => (await items)[0];
  try {
    const active = editor(`-- SQL Workbench bound query ${token}\nSELECT 1;`, 'file:///changed.sql');
    window.activeTextEditor = active;
    state.workspaceUpdate = async key => {
      if (key === 'usedSqlSessions') {
        active.document.version++;
        active.document.getText = () => "SELECT 'updated by another editor'";
      }
    };
    await state.commands.get('dbClient.chooseQueryTarget')();
    assert.equal(state.lastEdit, undefined);
    assert.match(state.errors.at(-1), /SQL document changed/);
  } finally { window.showQuickPick = picker; }
});

test('ordinary copied markers stay unbound while an observed Save As and rename carry the source binding', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ production: true });
  const original = 'file:///original.sql';
  const token = '00000000-0000-4000-8000-000000000001';
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [original]: binding } };
  await activateFresh({ profiles: [cfg], workspace });
  const { window, Uri } = state.vscode;
  const copy = editor(sql, 'file:///copied.sql');
  window.activeTextEditor = copy;
  for (const saved of state.savedListeners) await saved(copy.document);
  state.targetChanged();
  assert.match(state.status.text, /Choose Query Target/);
  assert.equal(persistedBinding(workspace, copy.document.uri.toString()), undefined);

  const source = editor(sql, original);
  const destination = editor(sql, 'file:///saved-as.sql').document;
  window.activeTextEditor = source;
  state.documents.set(destination.uri.toString(), destination);
  const save = state.vscode.workspace.saveAs;
  state.vscode.workspace.saveAs = async uri => {
    assert.equal(uri.toString(), original);
    source.document.getText = () => '';
    source.document.isClosed = true;
    return destination.uri;
  };
  try { await state.commands.get('dbClient.saveQueryAs')(); }
  finally { state.vscode.workspace.saveAs = save; }
  assert.deepEqual(persistedBinding(workspace, destination.uri.toString()), binding);

  const renamed = new Uri('file:///renamed.sql');
  await state.renamed({ files: [{ oldUri: destination.uri, newUri: renamed }] });
  assert.equal(persistedBinding(workspace, destination.uri.toString()), undefined);
  assert.deepEqual(persistedBinding(workspace, renamed.toString()), binding);
});

for (const [scenario, name] of [
  ['replace', 'Save Query As hands a saved tab’s transaction to its replacement'],
  ['lost', 'Save Query As gates a destination whose source session was lost'],
  ['copy', 'Save Query As gates a new copy while the source keeps its session'],
]) {
  test(name, async () => {
    const { connectionTarget } = await import('../src/operation-target.ts');
    const cfg = profile();
    const token = '00000000-0000-4000-8000-000000000008';
    const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
    const original = 'file:///source.sql';
    const workspace = { queryBindings: { [original]: binding } };
    await activateFresh({ profiles: [cfg], workspace });
    const { window } = state.vscode;
    const marker = `\n-- SQL Workbench bound query ${token}\n`;
    const source = editor(`BEGIN;${marker}`, original);
    const destination = editor(`SELECT 42;${marker}`, 'file:///destination.sql');
    window.activeTextEditor = source;
    await state.commands.get('dbClient.execute')();
    const scope = state.sessionTargets[0];
    assert.ok(scope);
    if (scenario === 'lost') state.connections.lostScopes.add(scope);

    state.documents.set(destination.document.uri.toString(), destination.document);
    const saveAs = state.vscode.workspace.saveAs;
    state.vscode.workspace.saveAs = async () => {
      if (scenario !== 'copy') {
        source.document.isClosed = true;
        state.closed(source.document);
      }
      return destination.document.uri;
    };
    try { await state.commands.get('dbClient.saveQueryAs')(); }
    finally { state.vscode.workspace.saveAs = saveAs; }

    window.activeTextEditor = destination;
    await state.commands.get('dbClient.execute')();
    if (scenario !== 'replace') {
      assert.deepEqual(state.sessionTargets, [scope]);
      assert.match(state.errors.at(-1), /session did not carry over/);
      await state.commands.get('dbClient.execute')();
      assert.notEqual(state.sessionTargets[1], scope);
    } else {
      assert.equal(scope.document, destination.document);
      assert.equal(state.sessionTargets[1], scope);
      assert.deepEqual(state.closedScopes, []);
      window.activeTextEditor = editor(`SELECT 0;${marker}`, original);
      await state.commands.get('dbClient.execute')();
      assert.match(state.errors.at(-1), /session did not carry over/);
    }
    assert.deepEqual(state.queryCalls, ['BEGIN', 'SELECT 42']);
    if (scenario === 'copy') {
      assert.equal(scope.document, source.document);
      assert.deepEqual(state.closedScopes, []);
      window.activeTextEditor = source;
      await state.commands.get('dbClient.execute')();
      assert.equal(state.sessionTargets[2], scope);
    }
  });
}

test('closing one bound copy does not gate another copy that still owns its session', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000007';
  const [a, b] = ['file:///copy-a.sql', 'file:///copy-b.sql'];
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [a]: binding, [b]: binding } };
  await activateFresh({ profiles: [cfg], workspace });
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const first = editor(sql, a), second = editor(sql, b);
  state.vscode.window.activeTextEditor = first;
  await state.commands.get('dbClient.execute')();
  state.vscode.window.activeTextEditor = second;
  await state.commands.get('dbClient.execute')();
  const errors = state.errors.length;
  first.document.isClosed = true;
  state.closed(first.document);
  state.vscode.window.activeTextEditor = second;
  await state.commands.get('dbClient.execute')();
  assert.equal(state.errors.length, errors);
  assert.equal(state.queryCalls.filter(sql => sql === 'SELECT 1').length, 3);
});

test('closing a bound session still gates a marker-only copy', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000008';
  const sourceUri = 'file:///bound.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  await activateFresh({ profiles: [cfg], workspace: { queryBindings: { [sourceUri]: binding } } });
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const source = editor(sql, sourceUri);
  state.vscode.window.activeTextEditor = source;
  await state.commands.get('dbClient.execute')();
  source.document.isClosed = true;
  state.closed(source.document);
  state.vscode.window.activeTextEditor = editor(sql, 'file:///marker-only-copy.sql');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /session for this query ended/i);
  assert.equal(state.queryCalls.filter(sql => sql === 'SELECT 1').length, 1);
});

test('closing or losing a bound query session freezes its editable result', async () => {
  const { connectionTarget, postgresIsolationApproval } = await import('../src/operation-target.ts');
  const cfg = profile();
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  const token = '00000000-0000-4000-8000-000000000010';
  const sourceUri = 'file:///owned.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const sql = `SELECT * FROM t;\n-- SQL Workbench bound query ${token}\n`;

  for (const mode of ['close', 'lost']) {
    await activateFresh({ profiles: [cfg], workspace: { queryBindings: { [sourceUri]: binding } } });
    const source = editor(sql, sourceUri);
    state.vscode.window.activeTextEditor = source;
    await state.commands.get('dbClient.execute')();
    assert.equal(state.results.sets[0].readOnly, undefined);
    const oldId = state.results.sets[0].id;
    state.results.onMessage({ type: 'dirty', value: true });
    const freezes = state.results.freezeCalls;
    const replacements = state.results.replaceCalls;
    if (mode === 'close') {
      source.document.isClosed = true;
      state.closed(source.document);
    } else {
      state.connections.lostScopes.add(state.sessionTargets.at(-1));
      state.targetChanged();
    }
    assert.equal(state.results.freezeCalls, freezes + 1);
    assert.equal(state.results.replaceCalls, replacements);
    assert.match(state.results.sets[0].readOnly, /session ended|closed/i);
    const writes = state.backendWrites;
    await state.results.onMessage({ type: 'apply', id: oldId, changes: { updates: { 0: { 1: 'blocked' } }, inserts: [], deletes: [] } });
    assert.equal(state.backendWrites, writes);
  }
});

test('an observed rename persists a session loss gate before or after document close', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000001';
  const original = 'file:///before.sql';
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  for (const closeFirst of [false, true]) {
    const workspace = { queryBindings: { [original]: binding } };
    await activateFresh({ profiles: [cfg], workspace });
    const { window, Uri } = state.vscode;
    const source = editor(sql, original);
    window.activeTextEditor = source;
    await state.commands.get('dbClient.execute')();
    const close = () => { source.document.isClosed = true; state.closed(source.document); };
    if (closeFirst) close();
    const destination = new Uri('file:///after.sql');
    await state.renamed({ files: [{ oldUri: source.document.uri, newUri: destination }] });
    if (!closeFirst) close();
    assert.equal(state.closedScopes.length, 1);
    assert.equal(persistedBinding(workspace, destination.toString()).sessionLost, true);
    const finalUri = new Uri('file:///final.sql');
    await state.renamed({ files: [{ oldUri: destination, newUri: finalUri }] });
    assert.equal(persistedBinding(workspace, finalUri.toString()).sessionLost, true);

    await activateFresh({ profiles: [cfg], workspace });
    window.activeTextEditor = editor(sql, finalUri.toString());
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, []);
    assert.match(state.errors.at(-1), /session for this query ended when it was renamed/i);
    assert.equal(persistedBinding(workspace, finalUri.toString()).sessionLost, undefined);
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, ['SELECT 1']);
  }
});

for (const operation of ['rename', 'Save Query As', 'Save Query As from untitled', 'Choose Query Target']) {
  test(`${operation} carries a pending saved-copy warning across restart`, async context => {
    const { connectionTarget } = await import('../src/operation-target.ts');
    const { UsedSessionStore } = await import('../src/used-session-store.ts');
    const cfg = profile({ production: false });
    const token = '00000000-0000-4000-8000-000000000055';
    const sourceUri = operation === 'Save Query As from untitled' ? 'untitled:source.sql' : 'file:///source.sql';
    const copyUri = 'file:///another-copy.sql', acknowledgedUri = 'file:///acknowledged.sql';
    const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
    const workspace = { queryBindings: { [sourceUri]: binding, [copyUri]: binding, [acknowledgedUri]: binding } };
    const activate = () => activateFresh({ profiles: [cfg], workspace, workspaceFolder: true });
    const sql = token => `SELECT 42;\n-- SQL Workbench bound query ${token}\n`;
    await activate();
    const recovery = () => new UsedSessionStore(storagePaths.get(workspace), {});
    const retired = recovery();
    retired.record('tokens', token, true);
    retired.close();
    await activate();
    const { workspace: vsWorkspace, window, Uri } = state.vscode;
    state.schemas = ['public'];
    window.activeTextEditor = editor(sql(token), acknowledgedUri);
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(recovery().previous.tokens, [], 'the pending warnings now live on the individual bindings');
    assert.equal(recovery().hasBindingLoss(token, sourceUri), true);
    assert.equal(recovery().hasBindingLoss(token, copyUri), true);
    assert.equal(persistedBinding(workspace, sourceUri).sessionLost, undefined);

    const source = editor(sql(token), sourceUri);
    window.activeTextEditor = source;
    const key = operation === 'Choose Query Target' ? sourceUri : 'file:///destination.sql';
    const uri = new Uri(key);
    if (operation === 'rename') {
      const rename = () => state.renamed({ files: [{ oldUri: source.document.uri, newUri: uri }] });
      const publish = QueryBindingStore.prototype.compareAndSet;
      const rejected = context.mock.method(QueryBindingStore.prototype, 'compareAndSet', function (path, ...args) {
        if (path === key) throw new Error('Destination publication failed');
        return publish.call(this, path, ...args);
      });
      try {
        await rename();
        assert.deepEqual(persistedBinding(workspace, sourceUri), binding);
        assert.equal(recovery().hasBindingLoss(token, sourceUri), true);
      } finally { rejected.mock.restore(); }
      await rename();
    } else if (operation === 'Choose Query Target') {
      await state.commands.get('dbClient.chooseQueryTarget')();
      window.activeTextEditor = editor(sql(token), acknowledgedUri);
      await state.commands.get('dbClient.chooseQueryTarget')();
      assert.equal(persistedBinding(workspace, acknowledgedUri).sessionLost, undefined,
        'rebinding an acknowledged copy does not revive its old token warning');
    } else {
      const destination = editor(sql(token), key).document;
      state.documents.set(key, destination);
      const saveAs = vsWorkspace.saveAs;
      vsWorkspace.saveAs = async () => {
        if (operation === 'Save Query As from untitled') {
          source.document.isUntitled = source.document.isClosed = true;
          state.closed(source.document);
        }
        return uri;
      };
      try { await state.commands.get('dbClient.saveQueryAs')(); }
      finally { vsWorkspace.saveAs = saveAs; }
    }

    const destination = persistedBinding(workspace, key);
    assert.equal(destination.sessionLost, operation.startsWith('Save Query As') ? 'saveAs' : true);
    assert.equal(recovery().hasBindingLoss(token, sourceUri), operation === 'Save Query As');
    assert.equal(recovery().hasBindingLoss(token, copyUri), true);
    const sourceRetired = operation === 'rename' || operation === 'Save Query As from untitled';
    if (sourceRetired) assert.equal(persistedBinding(workspace, sourceUri), undefined);

    await activate();
    window.activeTextEditor = editor(sql(destination.token), key);
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, []);
    assert.match(state.errors.at(-1), /session (did not carry over|for this query ended)/i);
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, ['SELECT 42']);

    window.activeTextEditor = editor(sql(token), copyUri);
    await state.commands.get('dbClient.execute')();
    assert.match(state.errors.at(-1), /session for this query ended/i);
    assert.deepEqual(state.queryCalls, ['SELECT 42']);
  });
}

test('a language change keeps a bound query tab on its SQL session and open transaction', async () => {
  const { connectionTarget, postgresIsolationApproval } = await import('../src/operation-target.ts');
  const cfg = profile({ production: true, database: 'shop' });
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  const uri = 'file:///transfer.sql';
  const token = '00000000-0000-4000-8000-000000000003';
  const workspace = { queryBindings: { [uri]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } } };
  await activateFresh({ profiles: [cfg], workspace });
  const { window, workspace: vscodeWorkspace } = state.vscode;
  const ed = editor('', uri);
  window.activeTextEditor = ed;
  const run = sql => { ed.document.getText = () => sql + `;\n-- SQL Workbench bound query ${token}\n`; return state.commands.get('dbClient.execute')(); };
  await run('BEGIN');
  state.transactionStatus = 'active';
  await run('UPDATE accounts SET balance = balance - 100 WHERE id = 1');
  const session = state.sessionTargets.at(-1);
  // VS Code reports a language change as a close of the same document, which stays open.
  vscodeWorkspace.textDocuments.push(ed.document);
  try { state.closed(ed.document); }
  finally { vscodeWorkspace.textDocuments.length = 0; }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.closedScopes.length, 0);
  await run('COMMIT');
  assert.equal(state.sessionTargets.at(-1), session);
});

test('query editor sync never splits a surrogate pair', async () => {
  const { changedSpan } = await import('../src/query-editor.ts');
  for (const [previous, next] of [['😀', '😃'], ['😀', '😃😀'], ['𠮷', '𠮾𠮷'], ["SELECT '😀😀'", "SELECT '😀😃😀'"], ['a😀', 'a😀😀']]) {
    const { start, end, text } = changedSpan(previous, next);
    assert.equal(previous.slice(0, start) + text + previous.slice(end), next);
    assert.ok([previous.slice(0, start), previous.slice(end), text].every(part => part.isWellFormed()), JSON.stringify([previous, next]));
  }
});

test('production confirmations and labels reveal names that differ only by invisible characters', async () => {
  const { displayLabel, displayName, targetLabel } = await import('../src/operation-target.ts');
  for (const hidden of ['͏', '️', '᠋', '\u{e0100}', 'ㅤ', '\u00a0', '\u200a', '\u2800', '\u3000']) {
    assert.notEqual(displayName(`billing${hidden}`), 'billing');
    assert.match(targetLabel(profile({ production: true }), `billing${hidden}`, 'statement'), /billing\\u\{/);
  }
  assert.equal(displayName('café 東京 😀 two words'), 'café 東京 😀 two words');
  assert.equal(displayLabel('billing$(x)'), 'billing\\$(x)');
});

test('after a reload, sessions that ran statements report their lost transactions before running again', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000005';
  const uri = 'file:///reloaded.sql';
  const workspace = {
    queryBindings: { [uri]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } },
    usedSqlSessions: { tokens: [token], profiles: [cfg.id] },
  };
  await activateFresh({ profiles: [cfg], workspace });
  state.vscode.window.activeTextEditor = editor(`COMMIT;\n-- SQL Workbench bound query ${token}\n`, uri);
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /VS Code reloaded/);
  state.activeProfile = cfg.id;
  state.vscode.window.activeTextEditor = editor('COMMIT');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /connection was lost/i);
  assert.deepEqual(state.queryCalls, []);
  assert.deepEqual(workspace.usedSqlSessions, { tokens: [], profiles: [] });
});

test('reporting a shared session loss alongside an unknown outcome acknowledges its recovery record', async () => {
  const { UsedSessionStore } = await import('../src/used-session-store.ts');
  const cfg = profile({ production: false });
  const workspace = {};
  const activate = () => activateFresh({ profiles: [cfg], workspace, workspaceFolder: true });
  await activate();
  const recovery = () => new UsedSessionStore(storagePaths.get(workspace), {});
  const retired = recovery();
  retired.record('profiles', cfg.id, true);
  retired.record('profiles', 'unrelated-profile', true);
  retired.close();
  await activate();
  state.unknownOutcomes.set(cfg.id, 'Another tab has an unknown outcome.');
  state.vscode.window.activeTextEditor = editor('SELECT 42');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /unknown outcome\.\s+The connection was lost/i);
  assert.deepEqual(recovery().previous.profiles, ['unrelated-profile']);
});

test('browser activation ignores stale SQL workspace snapshots and requires a fresh bound target', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ engine: 'mysql' });
  const token = '00000000-0000-4000-8000-000000000051';
  const uri = 'file:///browser-stale.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = {
    queryBindings: { [uri]: binding },
    usedSqlSessions: { tokens: [token], profiles: [cfg.id] },
  };
  await activateFresh({ profiles: [cfg], workspace, web: true });
  state.schemas = ['public'];
  state.vscode.window.activeTextEditor = editor(`SELECT 1;\n-- SQL Workbench bound query ${token}\n`, uri);

  await state.commands.get('dbClient.execute')();

  assert.deepEqual(state.queryCalls, []);
  assert.deepEqual(workspace.queryBindings, { [uri]: binding });
  assert.deepEqual(workspace.usedSqlSessions, { tokens: [token], profiles: [cfg.id] });
});

test('browser unbound SQL chooses a per-document target before dispatch and never writes stale workspace state', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile({ engine: 'mysql' });
  const oldBinding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token: 'old' };
  const workspace = {
    queryBindings: { 'file:///old.sql': oldBinding },
    usedSqlSessions: { tokens: ['old'], profiles: [cfg.id] },
  };
  await activateFresh({ profiles: [cfg], workspace, web: true });
  const doc = editor('SELECT 1', 'untitled:browser.sql');
  state.vscode.window.activeTextEditor = doc;

  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
  assert.deepEqual(workspace.queryBindings, { 'file:///old.sql': oldBinding });
  assert.deepEqual(workspace.usedSqlSessions, { tokens: ['old'], profiles: [cfg.id] });
});

test('after a reload, every file bound to a used session reports it, even one whose marker was deleted', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000006';
  const [a, b] = ['file:///a.sql', 'file:///b.sql'];
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = { queryBindings: { [a]: binding, [b]: binding }, usedSqlSessions: { tokens: [token], profiles: [] } };
  await activateFresh({ profiles: [cfg], workspace });
  // A copy keeps the marker and runs first; the original's marker was deleted.
  state.vscode.window.activeTextEditor = editor(`COMMIT;\n-- SQL Workbench bound query ${token}\n`, b);
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /VS Code reloaded/);
  const reported = state.errors.length;
  state.vscode.window.activeTextEditor = editor('COMMIT', a);
  await state.commands.get('dbClient.execute')();
  assert.equal(state.errors.length, reported + 1);
  assert.match(state.errors.at(-1), /VS Code reloaded/);
  assert.deepEqual(state.queryCalls, []);
});

test('acknowledging a sibling reload warning preserves an active shared-token session', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000009';
  const [a, b] = ['file:///reload-a.sql', 'file:///reload-b.sql'];
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  const workspace = {
    queryBindings: { [a]: binding, [b]: binding },
    usedSqlSessions: { tokens: [token], profiles: [] },
  };
  await activateFresh({ profiles: [cfg], workspace });
  const sql = `SELECT 1;\n-- SQL Workbench bound query ${token}\n`;
  state.vscode.window.activeTextEditor = editor(sql, a);
  await state.commands.get('dbClient.execute')();
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(workspace.usedSqlSessions.tokens, [token]);
  state.vscode.window.activeTextEditor = editor(sql, b);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(workspace.usedSqlSessions.tokens, [token]);
  assert.match(state.errors.at(-1), /session for this query ended/i);
});

test('a repeated shared-session run waits for its reload marker before dispatch', async () => {
  const cfg = profile();
  const workspace = { usedSqlSessions: { tokens: [], profiles: [cfg.id] } };
  await activateFresh({ profiles: [cfg], workspace });
  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /connection was lost/i);
  assert.deepEqual(workspace.usedSqlSessions.profiles, []);

  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  state.workspaceUpdate = async (key, value, values) => {
    if (key === 'usedSqlSessions' && value.profiles?.includes(cfg.id)) {
      entered();
      await resumed;
    }
    values[key] = value;
  };
  const run = state.commands.get('dbClient.execute')();
  await entered;
  assert.deepEqual(state.queryCalls, []);
  release();
  await run;
  assert.deepEqual(workspace.usedSqlSessions.profiles, [cfg.id]);
  assert.ok(state.queryCalls.includes('SELECT 1'));
  state.workspaceUpdate = undefined;
});

test('a failed reload-marker write blocks SQL and retries on the next run', async () => {
  const cfg = profile();
  await activateFresh({ profiles: [cfg] });
  state.workspaceUpdate = async (key, value) => {
    if (key === 'usedSqlSessions' && value.profiles?.includes(cfg.id)) throw new Error('workspace state unavailable');
  };
  state.vscode.window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  state.workspaceUpdate = undefined;
  await state.commands.get('dbClient.execute')();
  assert.ok(state.queryCalls.includes('SELECT 1'));
});

test('shared-session reload markers are not evicted with query-token history', async () => {
  const profiles = Array.from({ length: 201 }, (_, i) => profile({ id: `shared-${i}` }));
  const workspace = {};
  await activateFresh({ profiles, active: profiles[0].id, workspace });
  for (const [i, cfg] of profiles.entries()) {
    state.activeProfile = cfg.id;
    state.vscode.window.activeTextEditor = editor('SELECT 1', `untitled:shared-${i}.sql`);
    await state.commands.get('dbClient.execute')();
  }
  assert.deepEqual(workspace.usedSqlSessions.profiles, profiles.map(cfg => cfg.id));
});

test('the reload record never drops the token of a query tab that is still open', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const workspace = { queryBindings: {} };
  const tokens = Array.from({ length: 202 }, (_, i) => {
    const token = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    workspace.queryBindings[`file:///q${i}.sql`] = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
    return token;
  });
  await activateFresh({ profiles: [cfg], workspace });
  for (const [i, token] of tokens.entries()) {
    state.vscode.window.activeTextEditor = editor(`SELECT ${i};\n-- SQL Workbench bound query ${token}\n`, `file:///q${i}.sql`);
    await state.commands.get('dbClient.execute')();
  }
  assert.ok(workspace.usedSqlSessions.tokens.includes(tokens[0]));
});

test('reload markers keep tokens referenced by closed saved queries', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = i => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const oldToken = token(1);
  const bindings = {
    'file:///closed-saved.sql': { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token: oldToken },
  };
  for (let i = 2; i <= 202; i++) {
    const uri = `file:///q${i}.sql`;
    bindings[uri] = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token: token(i) };
  }
  const workspace = { queryBindings: bindings };
  await activateFresh({ profiles: [cfg], workspace });
  const oldSql = `SELECT 1;\n-- SQL Workbench bound query ${oldToken}\n`;
  const old = editor(oldSql, 'file:///closed-saved.sql');
  state.vscode.window.activeTextEditor = old;
  await state.commands.get('dbClient.execute')();
  old.document.isClosed = true;
  state.closed(old.document);
  for (let i = 2; i <= 202; i++) {
    state.vscode.window.activeTextEditor = editor(`SELECT ${i};\n-- SQL Workbench bound query ${token(i)}\n`, `file:///q${i}.sql`);
    await state.commands.get('dbClient.execute')();
  }
  assert.ok(workspace.usedSqlSessions.tokens.includes(oldToken));

  await activateFresh({ profiles: [cfg], workspace });
  state.vscode.window.activeTextEditor = editor(oldSql, 'file:///closed-saved.sql');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /session for this query ended/i);
});

test('Set as Default Schema is recorded for the reload report', async () => {
  const cfg = profile();
  const workspace = {};
  await activateFresh({ profiles: [cfg], workspace });
  state.transactionStatus = 'idle';
  await state.commands.get('dbClient.setDefaultSchema')({ kind: 'schema', cfg, schema: 'analytics' });
  assert.deepEqual(workspace.usedSqlSessions?.profiles, [cfg.id]);
});

test('workspace SQL stays blocked when its session marker cannot be made durable', async t => {
  await activateFresh({ workspaceFolder: true });
  state.vscode.window.activeTextEditor = editor('SELECT 1');
  const root = join(context.storageUri.fsPath, 'used-sql-sessions');
  const open = fs.openSync;
  const fault = t.mock.method(fs, 'openSync', (path, flags, ...args) => {
    if (typeof path === 'string' && path.startsWith(root) && flags === 'r') {
      throw Object.assign(new Error('test marker flush failed'), { code: 'EIO' });
    }
    return open(path, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, []);
    assert.match(state.errors.at(-1), /could not persist the SQL session recovery record/i);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
});

test('unverified workspace storage requires review of the target and revision before first SQL use', async () => {
  const cfg = profile({ production: false, profileRevision: 1 });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  let approve = false;
  let reviews = 0;
  window.showWarningMessage = async (message, _options, action) => {
    if (action !== 'Continue') return action;
    assert.match(message, /review the previous SQL session.*\n.*Configured login fixture.*Schema public.*\nShared SQL session/i);
    reviews++;
    if (approve) return action;
  };
  try {
    await activateFresh({ profiles: [cfg], workspaceFolder: true, unverifiedStorage: true });
    window.activeTextEditor = editor('SELECT 1');
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, []);
    approve = true;
    await state.commands.get('dbClient.execute')();
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, ['SELECT 1', 'SELECT 1']);
    assert.equal(reviews, 2);
    state.profiles = [{ ...cfg, profileRevision: 2 }];
    approve = false;
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls, ['SELECT 1', 'SELECT 1']);
    assert.equal(reviews, 3);
  } finally { window.showWarningMessage = warning; }
});

test('a newly unconfirmed session marker publication triggers review before dispatch', async t => {
  await activateFresh({ workspaceFolder: true });
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT 1');
  const open = fs.openSync;
  const root = join(context.storageUri.fsPath, 'used-sql-sessions');
  trustStorage(context.storageUri.fsPath, false);
  const fault = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (typeof file === 'string' && file.startsWith(root) && flags === 'r') {
      throw Object.assign(new Error('fixture directory flush unsupported'), { code: 'EINVAL' });
    }
    return open(file, flags, ...args);
  });
  syncBuiltinESMExports();
  const warning = window.showWarningMessage;
  let reviews = 0;
  window.showWarningMessage = async (message, _options, action) => {
    assert.equal(action, 'Continue');
    assert.match(message, /configured login postgres/i);
    reviews++;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.equal(reviews, 1);
    assert.deepEqual(state.queryCalls, []);
  } finally { window.showWarningMessage = warning; fault.mock.restore(); syncBuiltinESMExports(); }
});

test('Run Statement on a whole-line selection runs the selected statement, not the next one', async () => {
  await activateFresh();
  const sql = 'SELECT 1;\nDROP TABLE b;';
  const at = offset => ({ offset });
  const document = { languageId: 'sql', isClosed: false, uri: new state.vscode.Uri('untitled:lines.sql'), version: 1, getText: () => sql, offsetAt: p => p.offset };
  const select = (start, end) => { state.vscode.window.activeTextEditor = { document, selection: { start: at(start), end: at(end), active: at(end) }, viewColumn: 1 }; };
  select(0, sql.indexOf('\n') + 1);
  await state.commands.get('dbClient.executeCurrent')();
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
  select(0, sql.length);
  await state.commands.get('dbClient.executeCurrent')();
  assert.match(state.errors.at(-1), /more than one statement/);
  assert.deepEqual(state.queryCalls, ['SELECT 1']);
});

test('Set as Default Schema waits for the open PostgreSQL transaction to finish', async () => {
  await activateFresh();
  state.transactionStatus = 'active';
  await state.commands.get('dbClient.setDefaultSchema')({ kind: 'schema', cfg: profile(), schema: 'analytics' });
  assert.match(state.errors.at(-1), /Finish the open transaction/);
  assert.doesNotMatch(state.status.text, /analytics/);
});

test('Run Statement refuses a fragment that may lie inside a misjudged stored program', async () => {
  await activateFresh();
  const sql = 'CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1 end;\nEND;';
  state.vscode.window.activeTextEditor = editor(sql, undefined, sql.lastIndexOf('END'));
  await state.commands.get('dbClient.executeCurrent')();
  assert.match(state.errors.at(-1), /cannot tell where this statement ends/);
  assert.deepEqual(state.queryCalls, []);
});

test('Run Statement and Run All check a long script for compound blocks in linear time', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  // Re-lexing every earlier statement for each statement took seconds here, four times as long per doubling.
  const sql = 'x;'.repeat(10_000) + '\nCREATE PROCEDURE p() BEGIN SELECT 1; END;\nSELECT 2;';
  state.vscode.window.activeTextEditor = editor(sql);
  for (const command of ['dbClient.executeCurrent', 'dbClient.execute']) {
    const started = performance.now();
    await state.commands.get(command)();
    assert.ok(performance.now() - started < 1000, command);
  }
  assert.deepEqual(state.queryCalls, ['x']);
  assert.match(state.errors.at(-1), /Run All cannot tell where a stored program/);
});

test('a native save of an untitled bound tab reports its lost session before the saved file runs', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000004';
  const untitled = 'untitled:/home/u/Fixture · public.sql';
  const workspace = { queryBindings: { [untitled]: { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token } } };
  await activateFresh({ profiles: [cfg], workspace });
  const text = sql => `${sql};\n-- SQL Workbench bound query ${token}\n`;
  const tab = editor(text('UPDATE t SET x = 1 WHERE id = 1'), untitled);
  state.vscode.window.activeTextEditor = tab;
  await state.commands.get('dbClient.execute')();
  // File > Save writes the file, then VS Code disposes the untitled document and its SQL session.
  tab.document.isClosed = true;
  state.closed(tab.document);
  assert.equal(state.closedScopes.length, 1);
  state.vscode.window.activeTextEditor = editor(text('COMMIT'), 'file:///home/u/saved.sql');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /session for this query ended/);
  assert.deepEqual(state.queryCalls, ['UPDATE t SET x = 1 WHERE id = 1']);
});

test('a batch stopped before a statement shows what already ran and replaces the discarded grid', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const oldId = state.results.sets[0].id;
  state.results.onMessage({ type: 'dirty', value: true, id: oldId });
  const ed = editor("UPDATE t SET name = 'x' WHERE id = 1;\nSELECT * FROM t;");
  window.activeTextEditor = ed;
  // The user types while the UPDATE runs.
  state.queryResponse = sql => { if (/^UPDATE/.test(sql)) ed.document.version++; };
  const errors = state.errors.length;
  try { await state.commands.get('dbClient.execute')(); } finally { state.queryResponse = undefined; }
  assert.deepEqual(state.results.output.slice(-2).map(o => [o.sql, o.ok]), [["UPDATE t SET name = 'x' WHERE id = 1", true], ['SELECT * FROM t', false]]);
  assert.match(state.results.output.at(-1).message, /^Not run: The SQL document changed/);
  assert.equal(state.errors.length, errors);
  assert.ok(!state.results.sets.some(set => set.id === oldId));
  const writes = state.backendWrites;
  await state.results.onMessage({ type: 'apply', id: oldId, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
  assert.equal(state.backendWrites, writes);
});

test('Refresh does not query a repeatable-read PostgreSQL session before its confirmation', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const cfg = profile({ production: true });
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t;\nBEGIN ISOLATION LEVEL REPEATABLE READ;');
  await state.commands.get('dbClient.execute')();
  state.transactionStatus = 'active';
  state.isolation = 'repeatable read';
  const before = state.queryCalls.length;
  const warning = window.showWarningMessage;
  window.showWarningMessage = async () => undefined; // the user cancels the refresh
  try { await state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id, dirty: false }); }
  finally { window.showWarningMessage = warning; }
  assert.ok(state.queryCalls.slice(before).every(sql => /^SHOW /.test(sql)), JSON.stringify(state.queryCalls.slice(before)));
});

test('a statement cannot dispatch after the document or its selected profile changes during confirmation', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  for (const change of ['document', 'profile']) {
    const cfg = profile({ production: true });
    cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
    const alternative = { ...cfg, id: 'second-profile', name: 'Second' };
    await activateFresh({ profiles: [cfg, alternative] });
    const { window } = state.vscode;
    const sql = 'UPDATE t SET name = NULL';
    const active = editor(sql);
    window.activeTextEditor = active;
    const warning = window.showWarningMessage;
    window.showWarningMessage = async (_message, _options, action) => {
      if (change === 'document') active.document.version++;
      else state.activeProfile = alternative.id;
      return action;
    };
    try { await state.commands.get('dbClient.execute')(); }
    finally { window.showWarningMessage = warning; }
    assert.ok(!state.queryCalls.includes(sql));
    assert.match(state.results.output.at(-1).message, /document changed|query target changed/i);
  }
});

test('custom Run accepts only acknowledged document versions and maps split-editor CRLF selections independently', async () => {
  await activateFresh();
  const { QueryEditor } = await import('../src/query-editor.ts');
  const raw = 'SELECT 1;\r\nSELECT 2;';
  const doc = { ...editor(raw).document, eol: 1 };
  const runs = [];
  const errors = [];
  const ui = new QueryEditor(context.extensionUri, {
    run: async (currentOnly, document, selection) => { runs.push({ currentOnly, document, selection }); },
    completionTarget: () => ({ dialect: 'postgres', targetKey: 'target' }),
    activeChanged() {},
    fail(error) { errors.push(error.message); },
  });
  const split = () => {
    let send;
    const disposes = () => ({ dispose() {} });
    ui.resolveCustomTextEditor(doc, {
      webview: {
        onDidReceiveMessage(listener) { send = listener; return disposes(); },
        postMessage: async () => true,
        asWebviewUri: uri => uri,
      },
      onDidChangeViewState: disposes,
      onDidDispose: disposes,
    });
    return message => send(message);
  };
  const left = split(), right = split();
  await left({ type: 'run', currentOnly: true, version: 1, start: 10, end: 10, cursor: 10 });
  await right({ type: 'run', currentOnly: false, version: 1, start: 0, end: 9, cursor: 9 });
  assert.deepEqual(runs.map(run => run.selection), [
    { text: raw, version: 1, start: 11, end: 11, cursor: 11 },
    { text: raw, version: 1, start: 0, end: 9, cursor: 9 },
  ]);
  doc.version++;
  await left({ type: 'run', currentOnly: true, version: 1, start: 10, end: 10, cursor: 10 });
  assert.equal(runs.length, 2);
  assert.match(errors.at(-1), /SQL document changed/);
});

test('result relabeling follows promotion and the promoted grid is cleared when the target changes', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const origin = profile({ production: false });
  origin.postgresSessionAffinity = postgresIsolationApproval(origin);
  await activateFresh({ profiles: [origin] });
  state.vscode.window.activeTextEditor = editor('SELECT id, name FROM t');
  await state.commands.get('dbClient.execute')();
  const result = state.results.sets[0];
  assert.match(result.targetLabel, /Fixture.*127\.0\.0\.1:5432/);
  state.profiles = [{ ...origin, name: 'Renamed', production: true }];
  state.targetChanged();
  const lastOrigin = result.targetLabel;
  assert.match(lastOrigin, /Production · Renamed.*127\.0\.0\.1:5432/);
  state.results.onMessage({ type: 'dirty', value: true });
  const freezes = state.results.freezeCalls;
  const replacements = state.results.replaceCalls;
  state.profiles = [{ ...origin, host: 'different.example', name: 'Replacement' }];
  state.targetChanged();
  assert.equal(result.targetLabel, lastOrigin);
  assert.deepEqual(state.results.sets, []);
  assert.equal(state.results.freezeCalls, freezes);
  assert.equal(state.results.replaceCalls, replacements);
});

test('deleting a connection freezes its editable result grid', async () => {
  await activateFresh();
  const { window } = state.vscode;
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.sets[0].readOnly, undefined);
  state.results.onMessage({ type: 'dirty', value: true });
  const warning = window.showWarningMessage;
  let detail;
  window.showWarningMessage = async (_message, options, action) => { detail = options?.detail; return action; };
  try { await state.commands.get('dbClient.deleteConnection')(); }
  finally { window.showWarningMessage = warning; }
  assert.match(detail, /unapplied grid edits.*discarded/i);
  assert.match(state.results.sets[0].readOnly, /connection was deleted/i);
});

test('an externally frozen dirty grid still gates a query rerun', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  state.results.onMessage({ type: 'dirty', value: true });
  state.profiles = [{ ...profile(), host: 'different.example' }];
  state.targetChanged();
  const warning = window.showWarningMessage;
  let asked = false;
  window.showWarningMessage = async message => {
    if (/Discard the edits in the result grid/.test(message)) asked = true;
    return undefined;
  };
  try {
    window.activeTextEditor = editor('SELECT 2');
    await state.commands.get('dbClient.execute')();
  } finally { window.showWarningMessage = warning; }
  assert.equal(asked, true);
  assert.deepEqual(state.queryCalls, ['SELECT * FROM t']);
});

test('delete gives cross-tab rollback details and cancellation keeps the profile', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  let choice;
  window.showWarningMessage = async (_message, { detail }) => {
    assert.match(detail, /all open query tabs.*Uncommitted work.*rolled back/i);
    assert.match(detail, /known saved passwords.*cannot be recovered/i);
    assert.match(detail, /production results are discarded/i);
    return choice;
  };
  try {
    await state.commands.get('dbClient.deleteConnection')();
    assert.deepEqual(state.removed, []);
    choice = 'Delete';
    await state.commands.get('dbClient.deleteConnection')();
    assert.equal(state.removed[0]?.id, 'mock');
  } finally {
    window.showWarningMessage = warning;
  }
});

test('a MySQL profile requires production confirmation for Oracle-mode sequence access', async () => {
  await activateFresh({ profiles: [writeProfile({ engine: 'mysql', production: true })] });
  const { window } = state.vscode;
  const sql = 'SELECT invoice_seq.NEXTVAL FROM dual';
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  let prompts = 0;
  window.showWarningMessage = async (message, { detail }) => {
    assert.match(message, /Run this statement on production/);
    assert.ok(detail.includes(sql));
    prompts++;
  };
  try {
    await state.commands.get('dbClient.execute')();
    assert.equal(prompts, 1);
    assert.deepEqual(state.queryCalls, []);
  } finally {
    window.showWarningMessage = warning;
  }
});

test('production generated views require confirmation before opening and refreshing at the current limit', async () => {
  const cfg = writeProfile({ engine: 'mysql', production: true });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let approved = false;
  let duringPrompt;
  window.showWarningMessage = async (message, { detail }, action) => {
    assert.match(message, /Run this statement on production/);
    prompts.push(detail);
    await duringPrompt?.();
    return approved ? action : undefined;
  };
  try {
    await state.commands.get('dbClient.selectRows')({ kind: 'table', cfg, schema: 'public', table: 'v', view: true });
    assert.match(prompts.at(-1), /LIMIT 1000$/);
    assert.deepEqual(state.queryCalls, []);
    const doc = state.sessionTargets.at(-1).document;
    const run = () => state.queryActions.run(false, doc, { text: doc.getText(), version: doc.version, start: 0, end: 0, cursor: 0 });

    approved = true;
    await run();
    assert.match(state.results.sets[0].targetLabel, /View v$/);
    assert.match(state.results.sets[0].readOnly, /read only/i);
    const refresh = () => state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id });
    await state.queryActions.setRowLimit(7, doc);
    await refresh();
    assert.match(prompts.at(-1), /LIMIT 7$/);
    assert.equal(state.queryCalls.at(-1), prompts.at(-1));

    const before = state.queryCalls.length;
    duringPrompt = () => state.queryActions.setRowLimit(5, doc);
    await refresh();
    assert.equal(state.queryCalls.length, before);
    assert.match(state.results.output.at(-1).message, /result limit changed/i);
  } finally { window.showWarningMessage = warning; }
});

test('Apply replays a generated table preview using its current server-side row limit', async () => {
  const { postgresIsolationApproval } = await import('../src/operation-target.ts');
  const cfg = profile();
  cfg.postgresSessionAffinity = postgresIsolationApproval(cfg);
  await activateFresh({ profiles: [cfg] });
  await state.commands.get('dbClient.selectRows')({ kind: 'table', cfg, schema: 'public', table: 't', view: false });
  assert.match(state.queryCalls.at(-1), /LIMIT 1000$/);
  const doc = state.sessionTargets.at(-1).document;
  await state.queryActions.setRowLimit(5, doc);
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: { 0: { 1: 'Grace' } }, inserts: [], deletes: [] } });
  assert.equal(state.backendWrites, 1);
  assert.match(state.queryCalls.at(-1), /LIMIT 5$/);
  await state.queryActions.setRowLimit(0, doc);
  await state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id });
  assert.equal(state.queryCalls.at(-1), 'SELECT *\nFROM "public"."t"');
});

test('a PostgreSQL query remains readable when the catalog version or session provenance cannot be verified', async () => {
  const sql = 'SELECT * FROM public.t';
  const cfg = profile();
  await activateFresh({ profiles: [cfg] });
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.match(state.results.sets[0].readOnly, /could not verify/i);

  state.transactionStatus = 'active';
  let version = 0;
  state.postgresTableSnapshot = relation => {
    assert.deepEqual(relation, { schema: 'public', table: 't' });
    return { oid: 1, version: String(++version), database: state.currentDatabase, backend: 12 };
  };
  await state.commands.get('dbClient.execute')();
  assert.equal(version, 2);
  assert.deepEqual(state.queryCalls, [sql, sql]);
  assert.match(state.results.sets[0].readOnly, /could not verify/i);
});

test('credential classification follows the SQL batch and grid edit into history', async () => {
  await activateFresh();
  state.vscode.window.activeTextEditor = editor("SELECT 'fixture-value';\nALTER ROLE example PASSWORD 'fixture-value';");
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.output.length, 2);
  assert.ok(state.results.output.every(entry => entry.sensitive));

  await activateFresh();
  state.vscode.window.activeTextEditor = editor("UPDATE app_settings SET apiKey = 'fixture-value'");
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.output.at(-1).sensitive, true);

  await activateFresh();
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  state.editTarget = { schema: 'public', table: 't', columns: ['id', 'password'], pk: ['id'], canDelete: true };
  state.applyMode = 'unknown';
  await state.commands.get('dbClient.execute')();
  const changes = { updates: { 0: { 1: 'fixture-value' } }, inserts: [], deletes: [] };
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes });
  assert.equal(state.results.output.at(-1).ok, false);
  assert.equal(state.results.output.at(-1).sensitive, true);
});

test('sensitive routine failures preserve partial-effects guidance without server details', async () => {
  for (const sql of ['CALL refresh_reports(\'DEMO-ONLY\')', 'DO $$ BEGIN PERFORM refresh_reports(\'DEMO-ONLY\'); END $$', 'EXECUTE refresh_reports(\'DEMO-ONLY\')']) {
    await activateFresh();
    state.queryFailure = { sql, error: Object.assign(new Error('server detail DEMO-ONLY'), { sqlState: '22000' }) };
    state.vscode.window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    const entry = state.results.output.at(-1);
    assert.equal(entry.sensitive, true);
    assert.equal(entry.sql, 'Credential-related SQL hidden');
    assert.doesNotMatch(entry.message, /DEMO-ONLY/);
    assert.match(entry.message, /statements within this routine or block may have taken effect/i);
  }
  await activateFresh();
  const batch = "SELECT 1;\nCALL refresh_reports('DEMO-ONLY')";
  state.queryFailure = { sql: "CALL refresh_reports('DEMO-ONLY')", error: Object.assign(new Error('server detail DEMO-ONLY'), { sqlState: '22000' }) };
  state.vscode.window.activeTextEditor = editor(batch);
  await state.commands.get('dbClient.execute')();
  const failed = state.results.output.at(-1);
  assert.equal(failed.sensitive, true);
  assert.equal(failed.sql, 'Credential-related SQL hidden');
  assert.doesNotMatch(failed.message, /DEMO-ONLY/);
  assert.match(failed.message, /statements within this routine or block may have taken effect/i);
});

test('a failed production MySQL-family write requires review before another write', async () => {
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const execute = async (sql, uri) => {
    window.activeTextEditor = editor(sql, uri);
    await state.commands.get('dbClient.execute')();
  };
  for (const [engine, sql] of [
    ['mysql', 'UPDATE t SET name = NULL'], ['mariadb', 'WITH ids AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT * FROM ids)'],
  ]) {
    await activateFresh({ profiles: [writeProfile({ engine, production: true, database: 'public', port: 3306 })] });
    let acknowledge = false;
    let reviews = 0;
    window.showWarningMessage = async (message, { detail }, action) => {
      if (action !== 'Acknowledge Partial Effects') return action;
      reviews++;
      assert.match(message, /review the previous statement.*\nProduction.*Configured login fixture.*Database public/i);
      assert.match(detail, /part of the statement may have taken effect.*check what changed before retrying/i);
      assert.doesNotMatch(detail, /fixture row 41837/);
      if (acknowledge) return action;
    };
    try {
      state.queryFailure = { sql, error: Object.assign(new Error('Duplicate value in fixture row 41837'), { sqlState: '23000' }) };
      await execute(sql);
      const failed = state.results.output.at(-1);
      assert.equal(failed.production, true);
      assert.equal(failed.notices.partialEffectsPossible, 'dml');
      assert.equal(failed.notices.outcomeUnknown, false);
      assert.match(failed.message, /part of the statement may have taken effect/i);
      assert.equal(state.unknownOutcomes.size, 0);
      await state.commands.get('dbClient.clearOutput')();
      state.queryFailure = undefined;
      await execute('SELECT * FROM t');
      assert.deepEqual(state.queryCalls, [sql], 'a possible view read requires review too');
      await execute('SELECT 1');
      await execute('SHOW WARNINGS');
      await execute('ROLLBACK');
      await execute(sql, 'untitled:retry.sql');
      assert.deepEqual(state.queryCalls, [sql, 'SELECT 1', 'SHOW WARNINGS', 'ROLLBACK']);
      assert.equal(reviews, 2);
      acknowledge = true;
      await execute(sql, 'untitled:retry.sql');
      assert.deepEqual(state.queryCalls, [sql, 'SELECT 1', 'SHOW WARNINGS', 'ROLLBACK', sql]);
      assert.equal(reviews, 3);
    } finally { window.showWarningMessage = warning; }
  }
});

test('failed and explicitly stopped production view reads gate retries and writes across restarts', async () => {
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const read = 'SELECT * FROM shop.review_report';
  const write = 'UPDATE t SET name = NULL WHERE id = 1';
  const execute = sql => {
    window.activeTextEditor = editor(sql);
    return state.commands.get('dbClient.execute')();
  };
  for (const engine of ['mysql', 'mariadb']) {
    const cfg = writeProfile({ engine, production: true, database: 'shop', port: 3306 });
    await activateFresh({ profiles: [cfg] });
    const { globalStorageUri } = context;
    const store = new PartialWriteStore(globalStorageUri.fsPath);
    if (engine === 'mysql') {
      state.queryFailure = { sql: read, error: Object.assign(new Error('fixture read failed'), { errno: 1644, sqlState: '45000' }) };
      await execute(read);
    } else {
      let started, interrupt;
      const running = new Promise(resolve => { started = resolve; });
      state.queryResponse = sql => sql === read && new Promise((_resolve, reject) => { interrupt = reject; started(); });
      const run = execute(read);
      await running;
      await state.commands.get('dbClient.stop')();
      assert.equal(state.cancelCalls, 1);
      interrupt(Object.assign(new Error('Query execution was interrupted'), { errno: 1317, sqlState: '70100' }));
      await run;
    }
    const failed = state.results.output.at(-1);
    assert.equal(failed.ok, false);
    assert.equal(failed.notices.partialEffectsPossible, 'dml');
    assert.equal(failed.notices.outcomeUnknown, false);
    assert.match(failed.message, /part of the statement may have taken effect.*check what changed before retrying/i);
    assert.equal(store.pending(cfg).length, 1);

    await activateFresh({ profiles: [cfg], globalStorageUri });
    const prompts = [];
    window.showWarningMessage = async (_message, _options, action) => { prompts.push(action); };
    try {
      await execute(read);
      await execute(write);
      assert.deepEqual(prompts, ['Acknowledge Partial Effects', 'Acknowledge Partial Effects']);
      assert.deepEqual(state.queryCalls, []);
      assert.equal(store.pending(cfg).length, 1);
    } finally { window.showWarningMessage = warning; }
    await execute(write);
    assert.deepEqual(state.queryCalls, [write]);
    assert.deepEqual(store.pending(cfg), []);
  }
});

test('a pending partial-effects review created during a relation prompt blocks dispatch and grid writes', async () => {
  const cfg = writeProfile({ engine: 'mysql', production: true, database: 'public' });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const store = new PartialWriteStore(context.globalStorageUri.fsPath);
  const read = 'SELECT * FROM t';
  window.activeTextEditor = editor(read);
  await state.commands.get('dbClient.execute')();
  assert.ok(state.results.sets?.length, JSON.stringify(state.errors));
  const grid = state.results.sets[0];
  const prompts = [];
  window.showWarningMessage = async (_message, _options, action) => {
    prompts.push(action);
    if (action === 'Rerun') {
      store.record(cfg);
      return action;
    }
  };
  try {
    await state.results.onMessage({ type: 'refresh', id: grid.id });
    assert.deepEqual(state.queryCalls, [read]);
    assert.match(state.results.output.at(-1).message, /another production statement may have taken effect/i);
    await state.results.onMessage({ type: 'apply', id: grid.id, changes: { updates: { 0: { 1: 'sample' } }, inserts: [], deletes: [] } });
    assert.equal(state.applyCalls, 0);
    assert.deepEqual(prompts, ['Rerun', 'Acknowledge Partial Effects']);
  } finally { window.showWarningMessage = warning; }
});

test('a failed production routine or compound statement requires review before another write, also after restart', async () => {
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  let reviews = 0;
  window.showWarningMessage = async (_message, _options, action) => {
    if (action !== 'Acknowledge Partial Effects') return action;
    reviews++;
  };
  try {
    for (const [engine, sql] of [['mysql', 'CALL post_batch(7)'], ['mariadb', 'EXECUTE ins_m'], ['mysql', 'DO touch_m()']]) {
      const cfg = writeProfile({ engine, production: true, database: 'public', port: 3306 });
      await activateFresh({ profiles: [cfg] });
      const store = new PartialWriteStore(context.globalStorageUri.fsPath);
      window.activeTextEditor = editor(sql);
      state.queryFailure = { sql, error: Object.assign(new Error('Fixture routine failure'), { sqlState: '45000' }) };
      await state.commands.get('dbClient.execute')();
      assert.equal(state.results.output.at(-1).notices.partialEffectsPossible, 'routine');
      assert.equal(store.pending(cfg).length, 1, sql);
      await activateFresh({ profiles: [cfg], globalStorageUri: context.globalStorageUri });
      window.activeTextEditor = editor('UPDATE t SET name = NULL');
      await state.commands.get('dbClient.execute')();
      assert.deepEqual(state.queryCalls, [], sql);
    }
    assert.equal(reviews, 3);
  } finally { window.showWarningMessage = warning; }
});

test('failed development writes keep partial-effects guidance without adding review prompts', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql', production: false })] });
  const sql = 'REPLACE INTO payments VALUES (1)';
  const { window } = state.vscode;
  window.activeTextEditor = editor(sql);
  state.queryFailure = { sql, error: Object.assign(new Error('Rejected fixture row'), { sqlState: '23000' }) };
  await state.commands.get('dbClient.execute')();
  assert.match(state.results.output.at(-1).message, /part of the statement may have taken effect.*Rejected fixture row/i);
  state.queryFailure = undefined;
  const warning = window.showWarningMessage;
  window.showWarningMessage = async () => assert.fail('unexpected review');
  try { await state.commands.get('dbClient.execute')(); }
  finally { window.showWarningMessage = warning; }
  assert.deepEqual(state.queryCalls, [sql, sql]);
});

test('sensitive grid Apply hides server values in notifications and history while retaining safe outcomes', async () => {
  const cases = [
    { name: 'ordinary failure', setup: () => { state.applyFailure = Object.assign(new Error('Duplicate entry DEMO-ONLY for api_token'), { sqlState: '23000' }); }, notice: /Details hidden/ },
    { name: 'unknown outcome', setup: () => { state.applyMode = 'unknown'; }, notice: /outcome is unknown.*database in a new query/i },
    { name: 'rollback', setup: () => { state.applyMode = 'deadlock'; }, notice: /server rolled back the open transaction/i },
  ];
  for (const { name, setup, notice } of cases) {
    await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
    state.editTarget = { schema: 'public', table: 't', columns: ['id', 'api_token'], pk: ['id'], canDelete: true };
    setup();
    state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    const grid = state.results.sets[0];
    await state.results.onMessage({ type: 'apply', id: grid.id, changes: { updates: { 0: { 1: 'DEMO-ONLY' } }, inserts: [], deletes: [] } });
    assert.match(state.errors.at(-1), notice, name);
    assert.doesNotMatch(state.errors.at(-1), /DEMO-ONLY/);
    const entry = state.results.output.at(-1);
    assert.equal(entry.sensitive, true, name);
    assert.doesNotMatch(entry.message, /DEMO-ONLY/, name);
  }
});

test('a routine that ends or fails inside the open MySQL transaction gates the next statement', async () => {
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const execute = async sql => {
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
  };
  let prompts = 0;
  window.showWarningMessage = async (_message, { detail }, action) => {
    if (action !== 'Acknowledge Rollback') return action;
    prompts++;
    assert.match(detail, /routine or block failed or ended the open MySQL\/MariaDB transaction/);
  };
  try {
    // A handler that hides a deadlock returns OK without the transaction; one that SIGNALs returns an ERR without status flags.
    for (const [outcome, gated] of [['ended', true], ['failed', true], ['kept', false]]) {
      await activateFresh({ profiles: [profile({ engine: 'mysql', production: false })] });
      await execute('START TRANSACTION');
      const session = state.connections.sharedDrivers.get('mock');
      session.inTransaction = true;
      if (outcome === 'failed') state.queryFailure = { sql: 'CALL p()', error: Object.assign(new Error('transfer failed'), { errno: 1644, sqlState: '45000' }) };
      if (outcome === 'ended') state.queryResponse = sql => { if (sql === 'CALL p()') session.inTransaction = false; };
      await execute('CALL p()');
      await execute('INSERT INTO t VALUES (2)');
      assert.deepEqual(state.queryCalls, ['START TRANSACTION', 'CALL p()', ...gated ? [] : ['INSERT INTO t VALUES (2)']], outcome);
    }
    assert.equal(prompts, 2);
  } finally { window.showWarningMessage = warning; }
});

test('SQL editor reports MySQL warning counts without issuing another SQL statement', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const sql = 'INSERT INTO t VALUES (1)';
  state.warningCounts.set(sql, 2);
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.match(state.results.output[0].message, /1 row\(s\) affected.*2 warnings.*SHOW WARNINGS/);
  assert.equal(state.results.output[0].ok, true);
});

test('an ordinary SQL deadlock preserves diagnostics and blocks the next write until acknowledged', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql', production: false })] });
  const failed = 'UPDATE t SET name = NULL', next = 'DELETE FROM t WHERE id = 1';
  state.queryFailure = { sql: failed, error: Object.assign(new Error('1213 Deadlock found'), { code: 'ER_LOCK_DEADLOCK' }) };
  const { window } = state.vscode;
  const execute = async sql => {
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
  };
  await execute(failed);
  assert.match(state.results.output[0].message, /1213 Deadlock found/);
  assert.match(state.results.output[0].message, /rolled back.*part of the statement may have taken effect/i);
  assert.equal(state.results.output[0].ok, false);
  const warning = window.showWarningMessage;
  let acknowledge = false;
  window.showWarningMessage = async (_message, { detail }, action) => {
    assert.match(detail, /rolled back/);
    return acknowledge ? action : undefined;
  };
  try {
    await execute('SHOW ERRORS');
    await execute(next);
    assert.deepEqual(state.queryCalls, [failed, 'SHOW ERRORS']);
    acknowledge = true;
    await execute(next);
    assert.deepEqual(state.queryCalls, [failed, 'SHOW ERRORS', next]);
  } finally { window.showWarningMessage = warning; }
});

test('a lock timeout preserves diagnostics and gates an uncertain transaction loss', async () => {
  const failed = 'UPDATE t SET name = NULL WHERE id = 1', next = 'DELETE FROM t WHERE id = 1';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  try {
    for (const rollbackOnTimeout of [false, true, undefined]) {
      await activateFresh({ profiles: [profile({ engine: 'mysql', production: false })] });
      state.rollbackOnTimeout = rollbackOnTimeout;
      state.queryFailure = { sql: failed, error: Object.assign(new Error('1205 Lock wait timeout'), { code: 'ER_LOCK_WAIT_TIMEOUT', sqlState: 'HY000' }) };
      const execute = async sql => { window.activeTextEditor = editor(sql); await state.commands.get('dbClient.execute')(); };
      let prompts = 0;
      window.showWarningMessage = async (_message, { detail }, action) => {
        prompts++;
        assert.match(detail, /may have rolled back/);
        assert.equal(action, 'Acknowledge Rollback');
      };
      await execute(failed);
      const entry = state.results.output.at(-1);
      assert.match(entry.message, /part of the statement may have taken effect/i);
      assert.match(entry.message, rollbackOnTimeout === false ? /earlier uncommitted work may still be pending/i : /may have rolled back/i);
      assert.match(entry.message, /metadata-lock waits .* at most 10 seconds; row-lock waits follow innodb_lock_wait_timeout\. To wait longer, run SET SESSION lock_wait_timeout/);
      await execute('SHOW WARNINGS');
      await execute(next);
      assert.equal(prompts, rollbackOnTimeout === false ? 0 : 1);
      assert.deepEqual(state.queryCalls, rollbackOnTimeout === false ? [failed, 'SHOW WARNINGS', next] : [failed, 'SHOW WARNINGS']);
    }
  } finally { window.showWarningMessage = warning; }
});

test('production lock failures retain rollback and partial-write guidance and permit recovery SQL', async () => {
  const sql = 'UPDATE t SET name = NULL';
  const retry = 'DELETE FROM t WHERE id = 1';
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const execute = async text => { window.activeTextEditor = editor(text); await state.commands.get('dbClient.execute')(); };
  for (const [code, policy, guidance] of [
    ['ER_LOCK_DEADLOCK', undefined, /rolled back the entire transaction/i],
    ['ER_LOCK_WAIT_TIMEOUT', true, /may have rolled back/i],
    ['ER_LOCK_WAIT_TIMEOUT', false, /earlier uncommitted work may still be pending/i],
  ]) {
    await activateFresh({ profiles: [writeProfile({ engine: 'mysql', production: true, database: 'public' })] });
    state.rollbackOnTimeout = policy;
    state.queryFailure = { sql, error: Object.assign(new Error('Private fixture row'), { code, sqlState: 'HY000' }) };
    const reviews = [];
    window.showWarningMessage = async (_message, _options, action) => {
      reviews.push(action);
      if (action === 'Acknowledge Partial Effects') return;
      return action;
    };
    try {
      await execute(sql);
      const failure = state.results.output.at(-1);
      assert.equal(failure.notices.partialEffectsPossible, 'dml');
      assert.match(failure.notices.rollbackNotice, guidance);
      await execute('SHOW ERRORS LIMIT 5');
      await execute('SELECT 1');
      await execute('ROLLBACK');
      assert.deepEqual(reviews, ['Run', 'Run']);
      await execute(retry);
      assert.deepEqual(reviews.slice(2), policy === false ? ['Acknowledge Partial Effects'] : ['Acknowledge Rollback', 'Acknowledge Partial Effects']);
      assert.deepEqual(state.queryCalls, [sql, 'SHOW ERRORS LIMIT 5', 'SELECT 1', 'ROLLBACK']);
    } finally { window.showWarningMessage = warning; }
  }
});

test('pending partial writes survive credential changes and concurrent failures in a second workspace', async () => {
  const cfg = writeProfile({ engine: 'mysql', production: true, database: 'public' });
  const sql = 'UPDATE t SET name = NULL';
  const { window } = state.vscode;
  await activateFresh({ profiles: [cfg], workspaceFolder: true });
  window.activeTextEditor = editor(sql);
  const globalStorageUri = context.globalStorageUri;
  state.queryFailure = { sql, error: Object.assign(new Error('Duplicate fixture row'), { sqlState: '23000' }) };
  await state.commands.get('dbClient.execute')();
  const store = new PartialWriteStore(globalStorageUri.fsPath);
  assert.equal(store.pending(cfg).length, 1);

  const edited = { ...cfg, targetRevision: 2, passwordKey: 'updated' };
  await activateFresh({ profiles: [edited], workspaceFolder: true, globalStorageUri });
  window.activeTextEditor = editor(sql);
  const warning = window.showWarningMessage;
  window.showWarningMessage = async (_message, _options, action) => {
    assert.equal(action, 'Acknowledge Partial Effects');
    store.record(cfg);
    return action;
  };
  try { await state.commands.get('dbClient.execute')(); }
  finally { window.showWarningMessage = warning; }
  assert.deepEqual(state.queryCalls, []);
  assert.match(state.errors.at(-1), /another production statement may have taken effect/i);
  assert.equal(store.pending(edited).length, 1);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.deepEqual(store.pending(edited), []);
});

test('unavailable partial-write storage retains a local review and allows inspection', async t => {
  const cfg = writeProfile({ engine: 'mysql', production: true, database: 'public' });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  const sql = 'UPDATE t SET name = NULL';
  const execute = async text => { window.activeTextEditor = editor(text); await state.commands.get('dbClient.execute')(); };
  const root = join(context.globalStorageUri.fsPath, 'pending-write-reviews');
  const open = fs.openSync;
  const recordFault = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (typeof file === 'string' && file.startsWith(root) && flags === 'wx') throw Object.assign(new Error('Fixture write fault'), { code: 'EIO' });
    return open(file, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    state.queryFailure = { sql, error: Object.assign(new Error('Duplicate fixture row'), { sqlState: '23000' }) };
    await execute(sql);
    assert.equal(state.results.output.at(-1).notices.partialEffectsNotSaved, true);
  } finally { recordFault.mock.restore(); syncBuiltinESMExports(); }
  state.queryFailure = undefined;

  const access = fs.accessSync;
  const readFault = t.mock.method(fs, 'accessSync', (file, ...args) => {
    if (file === root) throw Object.assign(new Error('Fixture read fault'), { code: 'EACCES' });
    return access(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    await execute('SELECT 1');
    await execute('SELECT * FROM t');
    assert.match(state.errors.at(-1), /could not read pending write reviews/i);
    await execute('ROLLBACK');
    await execute(sql);
    assert.match(state.errors.at(-1), /could not read pending write reviews/i);
    assert.deepEqual(state.queryCalls, [sql, 'SELECT 1', 'ROLLBACK']);
  } finally { readFault.mock.restore(); syncBuiltinESMExports(); }

  const warning = window.showWarningMessage;
  window.showWarningMessage = async (_message, _options, action) => { assert.equal(action, 'Acknowledge Partial Effects'); };
  try { await execute(sql); } finally { window.showWarningMessage = warning; }
  assert.deepEqual(state.queryCalls, [sql, 'SELECT 1', 'ROLLBACK']);
});

test('an uncertain SQL response stays gated even after results from the old session disappear', async () => {
  const workspace = {};
  await activateFresh({ workspace });
  const { window } = state.vscode;
  const sql = 'UPDATE t SET name = NULL WHERE id = 1';
  window.activeTextEditor = editor(sql);
  state.queryFailure = { sql, error: Object.assign(new Error('statement completion unknown'), { sqlState: '40003' }) };
  await state.commands.get('dbClient.execute')();
  assert.match(state.results.output.at(-1).message, /outcome is unknown.*Check what committed/i);
  state.queryFailure = undefined;
  window.activeTextEditor = editor(sql, 'file:///reopened.sql');
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.match(state.errors.at(-1), /outcome is unknown/i);
  assert.deepEqual(workspace.usedSqlSessions.profiles, ['mock']);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql, sql]);
});

test('MySQL and MariaDB DDL warns before dispatch and retains earlier-commit guidance in history', async () => {
  for (const engine of ['mysql', 'mariadb']) {
    const cfg = writeProfile({ engine, port: 3306, production: true });
    await activateFresh({ profiles: [cfg] });
    const { window } = state.vscode;
    const warning = window.showWarningMessage;
    const details = [];
    window.showWarningMessage = async (message, options, action) => {
      assert.match(message, /Configured login fixture/);
      assert.match(message, engine === 'mysql' ? /Effective account fixture@localhost/ : /Effective account unverified/);
      assert.ok(!state.queryCalls.includes(window.activeTextEditor.document.getText()));
      details.push(options.detail);
      return action;
    };
    try {
      const sql = 'ALTER TABLE orders ADD COLUMN note TEXT';
      state.queryFailure = { sql, error: Object.assign(new Error('duplicate column'), { sqlState: '42S21' }) };
      window.activeTextEditor = editor(sql);
      await state.commands.get('dbClient.execute')();
      assert.match(details[0], /may implicitly commit earlier uncommitted work.*even if the statement fails/);
      assert.match(state.results.output.at(-1).message, /earlier uncommitted work may have been implicitly committed/i);
      assert.deepEqual(state.queryCalls, [sql], 'no preflight ran on the SQL session');
      window.activeTextEditor = editor('CREATE TEMPORARY TABLE temp_orders (id INT)');
      await state.commands.get('dbClient.execute')();
      assert.doesNotMatch(details[1], /implicitly commit/);
    } finally { window.showWarningMessage = warning; }
  }
});

test('production confirmations lead with the high-risk reason', async () => {
  await activateFresh({ profiles: [writeProfile({ engine: 'mariadb', port: 3306, production: true })] });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const details = [];
  window.showWarningMessage = async (_message, { detail }, action) => { details.push(detail); return action; };
  try {
    for (const sql of ['DROP TABLE orders', 'UPDATE orders SET fee = 5 WHERE id = 1']) {
      window.activeTextEditor = editor(sql);
      await state.commands.get('dbClient.execute')();
    }
    assert.deepEqual(details, [
      'DROP permanently removes database objects and any data in them.\n\nThis statement may implicitly commit earlier uncommitted work, even if the statement fails.\n\nDROP TABLE orders',
      'UPDATE orders SET fee = 5 WHERE id = 1',
    ]);
  } finally { window.showWarningMessage = warning; }
});

const recordWarnings = async (answer, action) => {
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [], notices = [];
  window.showWarningMessage = async (message, options, button) => {
    if (!button) return void notices.push(message);
    prompts.push(options.detail);
    return answer(options.detail) ? button : undefined;
  };
  try { await action(); }
  finally { window.showWarningMessage = warning; }
  return { prompts, notices };
};
const runSql = async (sql, uri) => {
  state.vscode.window.activeTextEditor = editor(sql, uri);
  await state.commands.get('dbClient.execute')();
};

test('a production write that Stop could not undo needs an open transaction', async () => {
  const sql = 'UPDATE t SET name = NULL WHERE id = 1';
  for (const engine of ['mysql', 'mariadb']) {
    const cfg = writeProfile({ engine, port: 3306, production: true });
    const closing = { ...cfg, mysqlCancellationRoute: mysqlCloseOnStopChoice(cfg) };
    // A profile saved before Stop was a required choice also closes its session.
    for (const saved of [closing, { ...cfg, mysqlCancellationRoute: undefined }]) {
      await activateFresh({ profiles: [saved] });
      state.transactionState = 'idle';
      const { prompts } = await recordWarnings(() => true, () => runSql(sql));
      assert.deepEqual([prompts, state.queryCalls], [[], []]);
      assert.match(state.errors.at(-1), /would commit even if you stop it.*START TRANSACTION first/);
      assert.equal(state.transactionStatusReads, 0);
    }
    for (const transactionState of ['open', 'manual']) {
      await activateFresh({ profiles: [closing] });
      state.transactionState = transactionState;
      assert.deepEqual((await recordWarnings(() => true, () => runSql(sql))).prompts, [sql]);
      assert.deepEqual([state.queryCalls, state.transactionStatusReads], [[sql], 0]);
    }
    // An error carries no status, so the state it leaves is read from the server.
    for (const [status, calls] of [['active', [sql]], ['idle', []]]) {
      await activateFresh({ profiles: [closing] });
      Object.assign(state, { transactionState: 'unknown', transactionStatus: status });
      await recordWarnings(() => true, () => runSql(sql));
      assert.deepEqual([state.queryCalls, state.transactionStatusReads], [calls, 1]);
    }
    for (const allowed of [cfg, writeProfile({ engine, port: 3306, production: false, mysqlCancellationRoute: mysqlCloseOnStopChoice({ ...cfg, production: false }) })]) {
      await activateFresh({ profiles: [allowed] });
      state.transactionState = 'idle';
      await recordWarnings(() => true, () => runSql(sql));
      assert.deepEqual(state.queryCalls, [sql]);
    }
    // No transaction can hold DDL or a procedure that commits, so their confirmation says what Stop cannot do.
    for (const [profile, warned] of [[closing, true], [cfg, false]]) {
      await activateFresh({ profiles: [profile] });
      state.transactionState = 'idle';
      const { prompts } = await recordWarnings(() => true, () => runSql('CALL post_batch(7);\nALTER TABLE t ADD note TEXT;\nSTART TRANSACTION;\nSELECT * FROM t'));
      assert.deepEqual(prompts.map(detail => /server may still finish and commit this statement/.test(detail)), [warned, warned, false, false]);
    }
  }
});

test('an open transaction stays visible and a run that ends early says so', async () => {
  const open = /transaction is still open.*Run COMMIT or ROLLBACK/;
  for (const production of [true, false]) {
    const cfg = writeProfile({ engine: 'mysql', port: 3306, production });
    await activateFresh({ profiles: [cfg] });
    const background = () => state.status.backgroundColor?.id;
    const quiet = production ? 'statusBarItem.warningBackground' : undefined;
    state.transactionState = 'idle';
    const track = sql => { state.transactionState = /^BEGIN/.test(sql) ? 'open' : /^(COMMIT|ROLLBACK)/.test(sql) ? 'idle' : state.transactionState; };
    state.queryResponse = track;
    const script = 'BEGIN;\nDELETE FROM t;\nCOMMIT';

    // Cancelling a confirmation leaves the transaction to the user. It is never committed or rolled back for them.
    const cancelled = await recordWarnings(detail => !/DELETE/.test(detail), () => runSql(script));
    assert.deepEqual(state.queryCalls, ['BEGIN']);
    assert.equal(cancelled.notices.filter(text => open.test(text)).length, 1);
    assert.match(state.status.text, /\$\(warning\) Open transaction$/);
    assert.match(state.status.tooltip, /not committed and it can hold locks/);
    assert.equal(background(), production ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');

    const finished = await recordWarnings(() => true, () => runSql('ROLLBACK'));
    assert.deepEqual(finished.notices, []);
    assert.doesNotMatch(state.status.text, /transaction/i);
    assert.equal(background(), quiet);

    state.queryFailure = { sql: 'DELETE FROM t', error: Object.assign(new Error('Cannot delete a parent row'), { errno: 1451, code: 'ER_ROW_IS_REFERENCED_2', sqlState: '23000' }) };
    const failed = await recordWarnings(() => true, () => runSql(script));
    assert.ok(!state.queryCalls.includes('COMMIT'));
    assert.equal(failed.notices.filter(text => open.test(text)).length, 1);
    state.transactionState = 'unknown';
    await runSql('SHOW WARNINGS');
    assert.match(state.status.text, /Transaction may be open$/);

    // Starting a transaction on purpose needs no warning, and the end of the session ends its transaction.
    state.queryFailure = undefined;
    assert.deepEqual((await recordWarnings(() => true, () => runSql('BEGIN'))).notices, []);
    assert.match(state.status.text, /Open transaction$/);
    state.connections.sharedDrivers.clear();
    state.targetChanged();
    assert.doesNotMatch(state.status.text, /transaction/i);
  }
});

test('an open transaction on another connection is visible from the active editor', async () => {
  const first = writeProfile({ id: 'first', name: 'First', engine: 'mysql', port: 3306, production: false });
  const second = writeProfile({ id: 'second', name: 'Second', engine: 'mysql', port: 3307, production: false });
  await activateFresh({ profiles: [first, second], active: 'first' });
  state.transactionState = 'open';
  await runSql('BEGIN', 'untitled:first.sql');
  const retained = state.connections.sharedDrivers.get('first');
  Object.defineProperty(retained, 'transactionState', { value: 'open' });
  state.transactionState = 'idle';
  await state.connections.setActive(second);
  assert.match(state.status.text, /Second.*Open transaction in another SQL session$/);
  assert.match(state.status.tooltip, /Return to untitled:first\.sql and run COMMIT or ROLLBACK/);
});

test('table locks stay visible until they are released', async () => {
  const cfg = writeProfile({ engine: 'mysql', port: 3306, production: false });
  await activateFresh({ profiles: [cfg] });
  state.transactionState = 'idle';
  const run = sql => recordWarnings(() => true, () => runSql(sql));
  const locked = /\$\(warning\) Tables locked$/;
  for (const [lock, transactionEndsIt] of [['LOCK TABLES t WRITE', true], ['FLUSH TABLES WITH READ LOCK', false]]) {
    await run(lock);
    assert.match(state.status.text, locked);
    assert.match(state.status.tooltip, /block other sessions.*Run UNLOCK TABLES/);
    await run('SELECT * FROM t');
    assert.match(state.status.text, locked);
    await run('START TRANSACTION');
    assert.equal(locked.test(state.status.text), !transactionEndsIt);
    await run('UNLOCK TABLES');
    assert.doesNotMatch(state.status.text, /locked/);
  }
  // A lock that was not granted is not reported, and a script that fails after taking one says so.
  const failure = Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205, code: 'ER_LOCK_WAIT_TIMEOUT', sqlState: 'HY000' });
  state.queryFailure = { sql: 'LOCK TABLES t WRITE', error: failure };
  await run('LOCK TABLES t WRITE');
  assert.doesNotMatch(state.status.text, /locked/);
  state.queryFailure = { sql: 'DELETE FROM t', error: failure };
  const { notices } = await run('LOCK TABLES t WRITE;\nDELETE FROM t;\nUNLOCK TABLES');
  assert.equal(notices.filter(text => /table locks are still held.*Run UNLOCK TABLES/.test(text)).length, 1);
  assert.match(state.status.text, locked);
});

test('an idle production session closes only when nothing but plain reads would be lost silently', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const start = async () => {
    await activateFresh({ profiles: [writeProfile({ engine: 'mysql', port: 3306, production: true })] });
    state.transactionState = 'idle';
  };
  const idle = () => { t.mock.timers.tick(15_000); return state.idleClosed.splice(0); };
  const run = sql => recordWarnings(() => true, () => runSql(sql));

  await start();
  await run('SELECT * FROM t');
  assert.deepEqual(idle(), [{ key: 'mock', notify: false }]);
  assert.equal(state.idleLimit, 15 * 60_000);
  for (const sql of ['USE shop', 'SET @a = 1', 'CREATE TEMPORARY TABLE x (id INT)', 'SELECT my_function()']) {
    await start();
    await run(sql);
    assert.deepEqual(idle(), [{ key: 'mock', notify: true }], sql);
  }
  for (const sql of ['LOCK TABLES t WRITE', 'FLUSH TABLES WITH READ LOCK', "SELECT GET_LOCK('job', 1)"]) {
    await start();
    await run(sql);
    assert.deepEqual(idle(), [], sql);
  }
  await start();
  await run('LOCK TABLES t WRITE');
  await run('UNLOCK TABLES');
  assert.equal(idle().length, 1);
});

test('an idle production session stays open for unapplied grid edits and running commands', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  await activateFresh({ profiles: [writeProfile({ engine: 'mysql', port: 3306, production: true })] });
  state.transactionState = 'idle';
  await runSql('SELECT id, name FROM t');
  assert.ok(!state.results.sets[0].readOnly, state.results.sets[0].readOnly);
  await state.results.onMessage({ type: 'dirty', value: true });
  t.mock.timers.tick(15_000);
  assert.deepEqual(state.idleClosed, []);
  assert.ok(!state.results.sets[0].readOnly);
  await state.results.onMessage({ type: 'dirty', value: false });

  // The confirmation of a running command names a session it already chose.
  let waiting;
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const asked = new Promise(resolve => {
    window.showWarningMessage = (_message, _options, button) => button && new Promise(answer => { waiting = answer; resolve(); });
  });
  const running = runSql('DELETE FROM t');
  await asked;
  t.mock.timers.tick(15_000);
  assert.deepEqual(state.idleClosed, []);
  waiting(undefined);
  await running;
  window.showWarningMessage = warning;

  t.mock.timers.tick(15_000);
  assert.equal(state.idleClosed.length, 1);
  assert.match(state.results.sets[0].readOnly, /was idle, so it was closed/);
  await state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id, dirty: false });
  assert.match(state.errors.at(-1), /was idle, so it was closed\. Run the query again\./);
});

test('development profiles confirm each high-risk statement with its target, and nothing else', async () => {
  await activateFresh();
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let answer = 'Run';
  window.showWarningMessage = async (message, { detail }, action) => { prompts.push({ message, detail }); return answer && action; };
  try {
    const batch = ['SELECT 1', 'DELETE FROM t', "UPDATE t SET name = 'x' WHERE id = 1", 'TRUNCATE t', 'DROP TABLE t',
      'DELETE FROM t WHERE 1 = 1', 'ALTER TABLE t DROP COLUMN name', 'ALTER TABLE t ADD note TEXT', 'CALL purge()'];
    window.activeTextEditor = editor(batch.join(';\n'));
    await state.commands.get('dbClient.execute')();
    assert.deepEqual(state.queryCalls.filter(sql => batch.includes(sql)), batch);
    assert.deepEqual(prompts.map(({ detail }) => detail), [
      'This DELETE has no WHERE clause and can delete every row.\n\nDELETE FROM t',
      'TRUNCATE deletes every row.\n\nTRUNCATE t',
      'DROP permanently removes database objects and any data in them.\n\nDROP TABLE t',
      'This DELETE has a WHERE condition that does not depend on the row and can delete every row.\n\nDELETE FROM t WHERE 1 = 1',
      'This ALTER TABLE drops columns, partitions or other stored data and can permanently remove it.\n\nALTER TABLE t DROP COLUMN name',
      'CALL runs SQL that is not checked here and can change or delete data.\n\nCALL purge()',
    ]);
    for (const { message } of prompts) assert.match(message, /^Run this statement\?\nConnection · Mock PostgreSQL · 127\.0\.0\.1:5432 · .*Schema public/);

    prompts.length = 0;
    answer = undefined;
    state.queryCalls = [];
    window.activeTextEditor = editor('DELETE FROM t');
    await state.commands.get('dbClient.executeCurrent')();
    assert.equal(prompts.length, 1);
    assert.ok(!state.queryCalls.includes('DELETE FROM t'), 'a cancelled confirmation sent the statement');

    answer = 'Run';
    const sql = 'UPDATE t SET name = NULL RETURNING id';
    state.queryResponse = query => query === sql ? { fields: ['id'], raw: [], rows: [[1]], affected: 1, command: 'UPDATE' } : undefined;
    window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    await state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id, dirty: false });
    assert.match(prompts.at(-1).message, /^Rerun this statement\? It can change data\.\nConnection · Mock PostgreSQL/);
    assert.equal(prompts.at(-1).detail, `This UPDATE has no WHERE clause and can change every row.\n\n${sql}`);
    assert.equal(state.queryCalls.filter(query => query === sql).length, 2);
  } finally { window.showWarningMessage = warning; }
});

test('a development MySQL-family confirmation without Performance Schema reads the session database instead of refusing', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mariadb', port: 3306, production: false })] });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  window.showWarningMessage = async (message, { detail }, action) => { prompts.push({ message, detail }); return action; };
  // MariaDB ships with performance_schema off, so the original session cannot be matched from another connection.
  state.schemaConfirmationFailure = new MySqlSessionUnavailableError('Could not verify the original MySQL session.');
  try {
    window.activeTextEditor = editor('DROP TABLE t');
    await state.commands.get('dbClient.execute')();
  } finally { window.showWarningMessage = warning; }
  assert.equal(prompts.length, 1, JSON.stringify(state.errors));
  assert.equal(prompts[0].message, 'Run this statement?\nConnection · Fixture · 127.0.0.1:3306 · Configured login fixture · Effective account unverified · Database public (session default)');
  assert.match(prompts[0].detail, /^DROP permanently removes database objects and any data in them\.\n\nPerformance Schema cannot show this SQL session.*\n\nDROP TABLE t$/s);
  assert.deepEqual(state.queryCalls, ['DROP TABLE t']);
});

test('a received development write remains successful and shows a read-only result after profile removal', async () => {
  await activateFresh({ profiles: [profile({ production: false })] });
  const sql = 'UPDATE t SET name = NULL WHERE id = 1 RETURNING id';
  state.queryResponse = query => {
    if (query !== sql) return;
    state.profiles = [];
    return { fields: ['id'], raw: [], rows: [[1]], affected: 1, command: 'UPDATE' };
  };
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.equal(state.results.output[0].ok, true);
  assert.match(state.results.output[0].message, /UPDATE.*1 row/);
  assert.deepEqual(state.results.sets[0].rows, [['1']]);
  assert.match(state.results.sets[0].readOnly, /SQL session ended/);
});

test('PostgreSQL results identify a fallback table and separate ambiguous and unknown origins', async () => {
  await activateFresh();
  const execute = async sql => {
    state.vscode.window.activeTextEditor = editor(sql);
    await state.commands.get('dbClient.execute')();
    return state.results.sets[0];
  };
  state.editTarget = { schema: 'fallback', table: 't', columns: ['id', 'name'], pk: ['id'] };
  const fallback = await execute('SELECT * FROM t');
  assert.match(fallback.targetLabel, /Schema fallback · Table t/);
  assert.match(fallback.readOnly, /selected relation does not match/);
  state.raw = [{ tableID: 1 }, { tableID: 2 }];
  assert.match((await execute('SELECT * FROM t JOIN other USING (id)')).targetLabel, /Multiple result sources/);
  state.raw = [{ tableID: 0 }];
  const expression = await execute('SELECT 42');
  assert.match(expression.targetLabel, /Result source unknown/);
  assert.doesNotMatch(expression.targetLabel, /Schema public/);
});

test('default schema selection updates the active connection only after the driver verifies it', async () => {
  const selected = profile({ id: 'selected' });
  await activateFresh({ profiles: [profile(), selected] });
  const setDefault = state.commands.get('dbClient.setDefaultSchema');
  const node = { kind: 'schema', cfg: selected, schema: 'analytics' };
  state.rejectSchema = true;
  await setDefault(node);
  assert.equal(state.activeProfile, 'mock');
  assert.equal(state.syncedSchema, 1);
  assert.match(state.errors.at(-1), /could not select schema/i);
  state.rejectSchema = false;
  await setDefault(node);
  assert.equal(state.activeProfile, 'selected');
  assert.match(state.status.text, /analytics/);
});

test('production grid errors retain client guidance for blank inserts and a changed schema', async () => {
  await activateFresh({ profiles: [verifiedPostgresProfile({ production: true })] });
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  await state.results.onMessage({ type: 'apply', id: grid.id, changes: { updates: {}, inserts: [{}], deletes: [] } });
  assert.match(state.errors.at(-1), /new row has no values.*enter a value in it or delete it/i);
  assert.equal(state.applyCalls, 0);

  state.currentSchema = 'another_schema';
  await state.results.onMessage({ type: 'refresh', id: grid.id, dirty: false });
  assert.match(state.errors.at(-1), /query session changed schemas.*run the query from its editor/i);
  assert.equal(state.results.replaceCalls, 0);
});

test('a forged delete request for an editable partial result cannot reach the driver', async () => {
  await activateFresh();
  state.editTarget = { schema: 'public', table: 't', columns: ['id', 'name'], pk: ['id'] };
  state.vscode.window.activeTextEditor = editor('SELECT id, name FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  assert.equal(grid.readOnly, undefined);
  assert.match(grid.deleteDisabled, /every column/);
  await state.results.onMessage({ type: 'apply', id: grid.id, changes: { updates: {}, deletes: [0], inserts: [] } });
  assert.equal(state.applyCalls, 0);
  assert.match(state.errors.at(-1), /every column/);
});

test('later result sets and refreshes share the batch data budget', async () => {
  await activateFresh();
  const first = 'SELECT 1', second = 'SELECT 2', third = 'SELECT 3';
  const large = 'x'.repeat(3 * 1024 * 1024);
  state.rowsByStatement.set(first, [[1, large]]);
  state.rowsByStatement.set(second, [[2, large]]);
  state.vscode.window.activeTextEditor = editor([first, second, third].join('; '));
  await state.commands.get('dbClient.execute')();
  assert.equal(state.results.sets[0].rows.length, 1);
  const capped = state.results.sets[1];
  assert.deepEqual(capped.rows, []);
  assert.equal(capped.truncation, 'Batch data limit reached');
  assert.match(state.results.output[1].message, /batch data limit 8 MiB/);
  assert.equal(state.results.sets[2].rows.length, 1);
  const remainingAtSecond = state.queryBudgets[1];
  await state.results.onMessage({ type: 'refresh', id: capped.id });
  assert.ok(state.queryBudgets.at(-1) < remainingAtSecond);
  assert.match(state.results.output.at(-1).message, /batch data limit 8 MiB/);
  assert.equal(state.results.sets[1].rows.length, 0);
});

test('explicit Disconnect waits for SQL to finish and requires cross-tab rollback acknowledgement', async () => {
  const workspace = {};
  await activateFresh({ workspace });
  state.openSqlSessions = true;
  let entered, resume;
  const inMetadata = new Promise(resolve => { entered = resolve; });
  const metadataReady = new Promise(resolve => { resume = resolve; });
  state.metadataWait = () => { entered(); return metadataReady; };
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  const run = state.commands.get('dbClient.execute')();
  const disconnect = state.commands.get('dbClient.disconnect');
  await inMetadata;
  await disconnect();
  assert.deepEqual(state.disconnects, []);
  resume();
  await run;
  const warning = window.showWarningMessage;
  window.showWarningMessage = async (_message, { detail }, action) => {
    assert.equal(action, 'Disconnect');
    assert.match(detail, /all query tabs.*rolls back uncommitted work/);
  };
  try {
    await disconnect();
    assert.deepEqual(state.disconnects, []);
  } finally { window.showWarningMessage = warning; }
  await disconnect();
  assert.deepEqual(state.disconnects, ['mock']);
  assert.deepEqual(workspace.usedSqlSessions.profiles, []);
  assert.match(state.results.sets[0].readOnly, /disconnected/);
});

test('Stop aborts a stalled result metadata connection and leaves the SQL transaction alone', async () => {
  await activateFresh();
  let entered;
  const inMetadata = new Promise(resolve => { entered = resolve; });
  state.editTargetWait = () => { entered(); return new Promise(() => {}); };
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t; SELECT 42');
  const run = state.commands.get('dbClient.execute')();
  await inMetadata;
  await state.commands.get('dbClient.stop')();
  await run;
  assert.equal(state.cancelCalls, 0);
  assert.deepEqual(state.abortedDrivers, [state.connections.metadataDriver]);
  assert.deepEqual(state.queryCalls, ['SELECT * FROM t']);
  assert.equal(state.results.output[0].ok, true);
});

test('Stop releases an execution slot waiting on unopened SQL or metadata connections', async () => {
  for (const setup of ['driverWait', 'metadataWait']) {
    await activateFresh();
    let entered;
    const opening = new Promise(resolve => { entered = resolve; });
    state[setup] = () => { entered(); return new Promise(() => {}); };
    state.vscode.window.activeTextEditor = editor('SELECT * FROM t; SELECT 42');
    const run = state.commands.get('dbClient.execute')();
    await opening;
    assert.equal(state.commandContext.get('dbClient.executing'), true);
    assert.equal(state.queryEditorRunning, true);
    await state.commands.get('dbClient.stop')();
    await run;
    assert.equal(state.commandContext.get('dbClient.executing'), false);
    assert.equal(state.queryEditorRunning, false);
    assert.equal(state.abortCalls, 0);
    assert.deepEqual(state.queryCalls, setup === 'driverWait' ? [] : ['SELECT * FROM t']);
  }
});

test('Stop aborts a stalled MySQL table guard while leaving the original query session alone', async () => {
  const cfg = profile({ engine: 'mysql', database: 'public' });
  await activateFresh({ profiles: [cfg] });
  const { connections } = state;
  const sql = connections.retainedDriver(connections.sharedDrivers, cfg.id, cfg.engine);
  state.guardDriver = new connections.metadataDriver.constructor();
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  sql.pinResultTable = guard => {
    entered();
    return guard.hold(new Promise(() => {}));
  };
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  const run = state.commands.get('dbClient.execute')();
  await checking;
  await state.commands.get('dbClient.stop')();
  await run;
  assert.deepEqual(state.abortedDrivers, [state.guardDriver]);
  assert.equal(state.cancelCalls, 0);
  assert.deepEqual(state.queryCalls, []);
});

async function mysqlGuardFixture(guardStatus = 1) {
  const cfg = profile({ engine: 'mysql', database: 'public' });
  await activateFresh({ profiles: [cfg] });
  const sql = state.connections.retainedDriver(state.connections.sharedDrivers, cfg.id, cfg.engine);
  const guard = state.guardDriver = new state.connections.metadataDriver.constructor();
  const events = [];
  let closed;
  const guardClosed = new Promise(resolve => { closed = resolve; });
  guard.query = async q => {
    events.push(q);
    return guard.hold(Promise.resolve({ fields: [], raw: [], rows: [], serverStatus: guardStatus }));
  };
  guard.close = async () => { events.push('close'); closed(); };
  sql.pinResultTable = async () => ({ id: '7', columns: new Map(), probe: 'probe' });
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  return { sql, guard, events, guardClosed };
}

test('the MySQL table guard closes once the SELECT has opened the table, before its rows finish', async () => {
  for (const [status, editable] of [[1, true], [0, false]]) {
    const { events, guardClosed } = await mysqlGuardFixture(status);
    let finish;
    state.queryResponse = q => q === 'SELECT * FROM t' && new Promise(resolve => { finish = resolve; });
    const run = state.commands.get('dbClient.execute')();
    await guardClosed;
    assert.deepEqual(events, ['DO 0', 'close']);
    finish({ fields: ['id', 'name'], raw: [{}, {}], rows: [[1, 'Ada']], command: 'SELECT' });
    await run;
    assert.deepEqual(state.results.sets[0].rows, [['1', 'Ada']]);
    assert.deepEqual(state.mysqlTable, editable ? { schema: 'public', table: 't', id: '7', columns: new Map(), probe: 'probe' } : undefined);
  }
});

test('a MySQL SELECT that cannot open its table within the guard timer returns a read-only result', async t => {
  const { sql, guard, events } = await mysqlGuardFixture();
  const query = sql.query;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  // The SELECT reaches its columns only after the guard gives up, as when it queues behind a DDL waiting for the guard.
  sql.query = function (q, ...args) {
    if (q !== 'SELECT * FROM t') return query.call(this, q, ...args);
    entered();
    return new Promise(resolve => { guard.abort = () => { state.abortedDrivers.push(guard); resolve(); }; })
      .then(() => query.call(this, q, ...args));
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = state.commands.get('dbClient.execute')();
  await waiting;
  t.mock.timers.tick(2_000);
  await run;
  assert.deepEqual(state.abortedDrivers, [guard]);
  assert.deepEqual(state.results.sets[0].rows, [['1', 'Ada']]);
  assert.equal(state.mysqlTable, undefined);
  assert.ok(events.includes('close'));
});

test('a MySQL SELECT that fails after its columns arrive still releases the table guard', async () => {
  const { events } = await mysqlGuardFixture();
  state.queryResponse = q => q === 'SELECT * FROM t' && Promise.reject(Object.assign(new Error('Query execution was interrupted'), { sqlState: '70100' }));
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(events.slice(0, 2), ['DO 0', 'close']);
  assert.equal(state.results?.sets?.length ?? 0, 0);
  assert.equal(state.mysqlTable, undefined);
});

test('a second Stop closes the session while a check before the statement waits on it', async () => {
  await activateFresh();
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  state.stallSearchPath = entered;
  state.vscode.window.activeTextEditor = editor('SELECT 42');
  const run = state.commands.get('dbClient.execute')();
  await checking;
  assert.equal(state.commandContext.get('dbClient.executing'), true);
  await state.commands.get('dbClient.stop')();
  assert.equal(state.cancelCalls, 1);
  assert.equal(state.abortCalls, 0);
  await state.commands.get('dbClient.stop')();
  await run;
  assert.equal(state.abortCalls, 1);
  assert.deepEqual(state.queryCalls, []);
});

test('Stop reaches the SQL connection checking PostgreSQL transaction status before confirmation', async () => {
  await activateFresh();
  state.production = true;
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  state.stallTransactionStatus = entered;
  state.vscode.window.activeTextEditor = editor('UPDATE t SET v = 1');
  const run = state.commands.get('dbClient.execute')();
  const driver = await checking;
  assert.equal(state.commandContext.get('dbClient.executing'), true);
  await state.commands.get('dbClient.stop')();
  assert.deepEqual(state.cancelledDrivers, [driver]);
  assert.deepEqual(state.abortedDrivers, []);
  await state.commands.get('dbClient.stop')();
  await run;
  assert.deepEqual(state.abortedDrivers, [driver]);
  assert.deepEqual(state.queryCalls, []);
});

test('an editable result that finishes after its query tab closes is published read-only', async () => {
  const { connectionTarget } = await import('../src/operation-target.ts');
  const cfg = profile();
  const token = '00000000-0000-4000-8000-000000000009';
  const uri = 'file:///late-result.sql';
  const binding = { profileId: cfg.id, target: connectionTarget(cfg), schema: 'public', token };
  await activateFresh({ profiles: [cfg], workspace: { queryBindings: { [uri]: binding } } });
  state.transactionStatus = 'active';
  const tab = editor(`SELECT * FROM t;\n-- SQL Workbench bound query ${token}\n`, uri);
  state.vscode.window.activeTextEditor = tab;
  let entered, resume;
  const inMetadata = new Promise(resolve => { entered = resolve; });
  const ready = new Promise(resolve => { resume = resolve; });
  state.editTargetWait = () => { entered(); return ready; };
  const run = state.commands.get('dbClient.execute')();
  await inMetadata;
  tab.document.isClosed = true;
  state.closed(tab.document);
  resume();
  await run;
  assert.deepEqual(state.results.sets[0].rows, [['1', 'Ada']]);
  assert.match(state.results.sets[0].readOnly, /SQL session ended/);
  await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id, changes: { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] } });
  assert.equal(state.applyCalls, 0);
});

test('Run All refuses ambiguous quoting and Run Selection sends the selected SQL verbatim', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const text = "SELECT 0;\nSELECT 'a\\'; -- literal quote ends here ';\nSELECT 2;\nSELECT 3;";
  const tab = editor(text);
  state.vscode.window.activeTextEditor = tab;
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /string-escape settings/);
  assert.deepEqual(state.queryCalls, []);
  const selected = "SELECT 'a\\'; -- literal quote ends here '";
  const start = text.indexOf(selected);
  await state.queryActions.run(false, tab.document, { text, version: 1, start, end: start + selected.length, cursor: start });
  assert.deepEqual(state.queryCalls, [selected]);
});

test('Run All refuses an uncertain compound split before dispatching any statement', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mysql' })] });
  const text = 'CREATE PROCEDURE p() BEGIN UPDATE staging SET end = 0; DELETE FROM staging; END;\nSELECT 1;';
  state.vscode.window.activeTextEditor = editor(text);
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /Run All cannot tell where .*compound block ends/i);
  assert.deepEqual(state.queryCalls, []);
});

test('MariaDB bracket identifiers cannot dispatch a fragment from Run All, Run Statement or Run Selection', async () => {
  await activateFresh({ profiles: [profile({ engine: 'mariadb' })] });
  const statement = 'SELECT 1 AS [order]];label]';
  const text = 'SELECT 0;\n' + statement + ';\nSELECT 2';
  const tab = editor(text, 'file:///brackets.sql', text.indexOf('label'));
  state.vscode.window.activeTextEditor = tab;
  await state.commands.get('dbClient.execute')();
  await state.commands.get('dbClient.executeCurrent')();
  const selection = (start, end) => state.queryActions.run(false, tab.document, { text, version: 1, start, end, cursor: end });
  await assert.rejects(selection(text.indexOf('label'), text.lastIndexOf('];') + 1), /Select one complete statement/);
  assert.deepEqual(state.queryCalls, []);
  assert.equal(state.errors.length, 2);
  const start = text.indexOf(statement);
  await selection(start, start + statement.length);
  assert.deepEqual(state.queryCalls, [statement]);
});

test('Stop gives the driver an exclusively owned helper that can interrupt the running statement', async () => {
  await activateFresh();
  let dispatched, finish;
  const running = new Promise(resolve => { dispatched = resolve; });
  state.queryResponse = sql => sql === 'UPDATE t SET v = 1' && (dispatched(), new Promise(resolve => { finish = resolve; }));
  state.vscode.window.activeTextEditor = editor('UPDATE t SET v = 1');
  const run = state.commands.get('dbClient.execute')();
  await running;
  await state.commands.get('dbClient.stop')();
  assert.equal(state.cancelCalls, 1);
  assert.equal(state.freshCalls, 1);
  assert.ok(state.cancelHelper?.query, 'Stop must pass a dedicated helper session to cancel');
  finish({ fields: [], raw: [], rows: [], affected: 0, command: 'UPDATE' });
  await run;
});

test('CSV Export uses the full database buffer even when the grid displays a BLOB label', async () => {
  await activateFresh();
  const bytes = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
  state.rows = [[bytes, '=1+1']];
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  assert.equal(grid.rows[0][0], 'BLOB (100 bytes)');
  await state.results.onMessage({ type: 'export', id: grid.id });
  assert.equal(state.exported, `id,name\r\n0x${bytes.toString('hex')},'=1+1`);
});

test('production profile retirement clears editable and read-only tabs and expires pending CSV dialogs', async () => {
  for (const command of ['disconnect', 'deleteConnection', 'editConnection']) {
    const cfg = verifiedPostgresProfile({ production: true });
    await activateFresh({ profiles: [cfg] });
    const { window, Uri } = state.vscode;
    window.activeTextEditor = editor('SELECT * FROM t; SELECT 1');
    await state.commands.get('dbClient.execute')();
    const [editable, readOnly] = state.results.sets;
    assert.equal(editable.readOnly, undefined);
    assert.ok(readOnly.readOnly);
    const save = window.showSaveDialog, warn = window.showWarningMessage;
    const retire = state.commands.get('dbClient.' + command);
    const dialog = Promise.withResolvers();
    let opened = 0;
    window.showSaveDialog = () => { opened++; return dialog.promise; };
    try {
      state.results.onMessage({ type: 'dirty', value: true });
      if (command !== 'editConnection') {
        window.showWarningMessage = async () => undefined;
        await retire();
        assert.deepEqual(state.results.sets, [editable, readOnly]);
        window.showWarningMessage = warn;
      }
      state.connectionDraft = { cfg, password: 'rotated' };
      const exporting = state.results.onMessage({ type: 'export', id: readOnly.id });
      assert.equal(opened, 1);
      await retire();
      assert.deepEqual(state.results.sets, []);
      assert.deepEqual(state.connections.retainedResultProfiles(), []);
      dialog.resolve(Uri.file('/fixture.csv'));
      await exporting;
      for (const { id } of [editable, readOnly]) await state.results.onMessage({ type: 'export', id });
      assert.equal(opened, 1);
      assert.equal(state.exported, undefined);
    } finally { window.showSaveDialog = save; window.showWarningMessage = warn; }
  }
});

test('production results remain tied to the original target through loss, downgrade and cross-window changes', async () => {
  const cfg = verifiedPostgresProfile({ production: true, passwordKey: 'a', targetRevision: 1 });
  for (const replacement of [undefined, { passwordKey: 'b' }, { targetRevision: 2 }, { host: 'new.example' }]) {
    await activateFresh({ profiles: [cfg] });
    state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    state.connections.lostIds.add(cfg.id);
    state.targetChanged();
    assert.ok(state.results.sets[0].readOnly);
    const id = state.results.sets[0].id;
    const renamed = { ...cfg, production: false, name: 'Renamed' };
    state.profiles = [renamed];
    state.targetChanged();
    assert.equal(state.results.sets[0].id, id);
    state.profiles = replacement ? [{ ...renamed, ...replacement }] : [];
    state.targetChanged();
    assert.deepEqual(state.results.sets, []);
    await state.results.onMessage({ type: 'export', id });
    assert.equal(state.exported, undefined);
  }
});

test('a CSV save or panel restore checks profile retirement even before the next poll', async () => {
  for (const action of ['export', 'restore']) {
    const cfg = verifiedPostgresProfile({ production: true });
    await activateFresh({ profiles: [cfg] });
    const { window, Uri } = state.vscode;
    window.activeTextEditor = editor('SELECT 1');
    await state.commands.get('dbClient.execute')();
    const id = state.results.sets[0].id;
    const save = window.showSaveDialog;
    window.showSaveDialog = async () => { state.profiles = []; return Uri.file('/fixture.csv'); };
    try {
      if (action === 'export') await state.results.onMessage({ type: 'export', id });
      else { state.profiles = []; state.results.beforeRestore(); }
      assert.deepEqual(state.results.sets, []);
      assert.equal(state.exported, undefined);
    } finally { window.showSaveDialog = save; }
  }
});

test('late production Run, Refresh and Apply completions cannot restore retired tabs', async () => {
  for (const [action, polled] of [['run', true], ['refresh', true], ['apply', true], ['apply', false]]) {
    const cfg = verifiedPostgresProfile({ production: true });
    await activateFresh({ profiles: [cfg] });
    const execute = state.commands.get('dbClient.execute');
    state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
    await execute();
    const id = state.results.sets[0].id;
    const done = Promise.withResolvers();
    state.applyMode = 'waiting';
    state.applyWait = done.promise;
    state.queryResponse = sql => sql === 'SELECT * FROM t' ? done.promise : undefined;
    const pending = action === 'run' ? execute() : state.results.onMessage({ type: action, id,
      changes: { updates: { 0: { 1: 'private edit' } }, inserts: [], deletes: [] } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.results.busy, true);
    state.profiles = [];
    if (polled) {
      state.targetChanged();
      assert.deepEqual(state.results.sets, []);
    }
    done.resolve({ fields: ['id'], raw: [], rows: [[1]], command: 'SELECT' });
    await pending;
    assert.deepEqual(state.results.sets, []);
    assert.equal(state.results.output.at(-1).ok, true);
  }
});

test('production UPDATE counts reach history independently of warning text and command tag', async () => {
  await activateFresh({ profiles: [writeProfile({ engine: 'mysql', database: 'public', production: true })] });
  const sql = "UPDATE t SET name = 'private' WHERE id = 1";
  state.queryResponse = query => query === sql ? { fields: [], raw: [], rows: [], affected: 2, changed: 0,
    warnings: 1, warning: 'private server warning', command: 'private command' } : undefined;
  state.vscode.window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.deepEqual(state.queryCalls, [sql]);
  assert.equal(state.results.output[0].production, true);
  assert.deepEqual(state.results.output[0].notices, { affected: 2, changed: 0, warningCount: 1 });
});

test('clearing results confirms dirty drafts and invalidates an already-open CSV save dialog', async () => {
  await activateFresh();
  const { window } = state.vscode;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  assert.ok(state.results.sets?.length, JSON.stringify(state.errors));
  const grid = state.results.sets[0];
  const save = window.showSaveDialog, warning = window.showWarningMessage;
  let choose;
  window.showSaveDialog = () => new Promise(resolve => { choose = resolve; });
  try {
    state.exported = undefined;
    const exporting = state.results.onMessage({ type: 'export', id: grid.id });
    state.results.onMessage({ type: 'dirty', value: true });
    window.showWarningMessage = async () => undefined;
    await state.commands.get('dbClient.clearResults')();
    assert.equal(state.results.sets[0].id, grid.id);
    window.showWarningMessage = async (_message, _options, action) => action;
    await state.results.onMessage({ type: 'clearResults' });
    assert.deepEqual(state.results.sets, []);
    choose(state.vscode.Uri.file('/fixture.csv'));
    await exporting;
    assert.equal(state.exported, undefined);
  } finally { window.showSaveDialog = save; window.showWarningMessage = warning; }
});

test('saving a profile whose MySQL sessions cannot be verified warns first and still allows saving', async () => {
  await activateFresh();
  const cfg = writeProfile({ id: 'new-prod', name: 'Orders', engine: 'mysql', production: true });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let approve = false;
  window.showWarningMessage = async (message, { detail }, action) => {
    prompts.push(message);
    assert.match(detail, /performance_schema\.session_account_connect_attrs.*production writes.*Select Rows, are refused.*ROW_COUNT\(\).*ROLLBACK remain available.*KILL QUERY.*read-only.*PROCESSLIST_ID, ATTR_NAME and ATTR_VALUE/);
    assert.doesNotMatch(detail, /performance_schema\.threads|variables_by_thread|SELECT command denied/);
    if (approve) return action;
  };
  try {
    state.connectionDraft = { cfg };
    state.sessionWarning = 'SELECT command denied';
    await state.commands.get('dbClient.addConnection')();
    assert.deepEqual(state.savedProfiles, []);
    approve = true;
    await state.commands.get('dbClient.addConnection')();
    assert.deepEqual(state.savedProfiles, [cfg]);
    state.sessionWarning = undefined;
    await state.commands.get('dbClient.addConnection')();
  } finally { window.showWarningMessage = warning; }
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Orders cannot verify its SQL sessions/);
  assert.equal(state.savedProfiles.length, 2);
});

test('a production MySQL write requires an independent session check before review and again before dispatch', async () => {
  await activateFresh({ profiles: [writeProfile({ engine: 'mysql', production: true })] });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const unavailable = () => new MySqlSessionUnavailableError('Could not verify the original MySQL session identity.');
  const prompts = [];
  window.showWarningMessage = async (message, { detail }, action) => { prompts.push({ message, detail }); return action; };
  try {
    state.schemaConfirmationFailure = unavailable();
    state.currentSchema = 'sales';
    window.activeTextEditor = editor('UPDATE t SET name = NULL');
    await state.commands.get('dbClient.execute')();
    assert.equal(prompts.length, 0);
    assert.match(state.errors.at(-1), /verify the original MySQL session identity/);
    assert.equal(state.currentSchemaReads, 0);
    assert.deepEqual(state.queryCalls, []);

    // A recheck never starts an undisclosed read on the SQL session.
    state.schemaConfirmationFailure = undefined;
    window.showWarningMessage = async (message, { detail }, action) => {
      prompts.push({ message, detail });
      state.schemaConfirmationFailure = unavailable();
      return action;
    };
    await state.commands.get('dbClient.execute')();
    assert.match(prompts[0].message, /Database public \(session default\)/);
    assert.doesNotMatch(prompts[0].detail, /read on the session itself/);
    assert.equal(state.currentSchemaReads, 0);
    assert.deepEqual(state.queryCalls, []);
    assert.match(state.results.output.at(-1).notices.notRunGuidance, /verify the original MySQL session identity/);
  } finally { window.showWarningMessage = warning; }
});

test('a MySQL relation refresh preserves diagnostics when independent verification fails', async () => {
  for (const production of [true, false]) {
    await activateFresh({ profiles: [writeProfile({ engine: 'mysql', production })] });
    const { window } = state.vscode;
    const warning = window.showWarningMessage;
    const details = [];
    window.showWarningMessage = async (_message, { detail }, action) => { details.push(detail); return action; };
    try {
      window.activeTextEditor = editor('SELECT * FROM t');
      await state.commands.get('dbClient.execute')();
      assert.ok(state.results.sets?.length, JSON.stringify(state.errors));
      state.schemaConfirmationFailure = new MySqlSessionUnavailableError('Could not verify the original MySQL session identity.');
      const refresh = () => state.results.onMessage({ type: 'refresh', id: state.results.sets[0].id });
      await refresh();
      assert.equal(details.length, production ? 1 : 0);
      assert.equal(state.currentSchemaReads, 0);
      assert.deepEqual(state.queryCalls, ['SELECT * FROM t']);
      state.schemaConfirmationFailure = undefined;
      await refresh();
      assert.deepEqual(state.queryCalls, ['SELECT * FROM t', 'SELECT * FROM t']);
    } finally { window.showWarningMessage = warning; }
  }
});

test('leaving a catalog selection cancels the pending Information read', async () => {
  const cfg = verifiedPostgresProfile({ production: true });
  await activateFresh({ profiles: [cfg] });
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  state.metadataWait = () => {
    started();
    return new Promise(resolve => { release = resolve; });
  };
  let finished = false;
  const reading = state.selectObject({ kind: 'table', cfg, schema: 'public', table: 'orders' })
    .then(() => { finished = true; });
  await entered;
  try {
    await state.selectObject(undefined);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, true);
    assert.deepEqual(state.errors, []);
  } finally {
    release();
    await reading;
  }
});

test('production catalog, connection, and target-check notifications hide server diagnostics', async () => {
  const cfg = verifiedPostgresProfile({ production: true });
  await activateFresh({ profiles: [cfg] });
  const { window } = state.vscode;
  const diagnostic = new Error('Query failed on fixture row 41837');
  state.metadataWait = async () => { throw diagnostic; };
  await state.selectObject({ kind: 'table', cfg, schema: 'public', table: 'orders' });
  assert.match(state.errors.at(-1), /could not read the database catalog/i);
  await state.commands.get('dbClient.newQuery')();
  assert.match(state.errors.at(-1), /could not read the database catalog/i);
  state.metadataWait = undefined;

  state.driverWait = async () => { throw diagnostic; };
  window.activeTextEditor = editor('SELECT 1');
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /could not open.*verify its target, TLS settings, and login/i);
  state.driverWait = undefined;

  state.targetProbeFailure = diagnostic;
  const sql = 'UPDATE orders SET fee = 1';
  window.activeTextEditor = editor(sql);
  await state.commands.get('dbClient.execute')();
  assert.match(state.errors.at(-1), /could not verify the current PostgreSQL database or role/i);
  assert.ok(!state.queryCalls.includes(sql));

  state.connectionDraft = { cfg };
  const addConnection = state.commands.get('dbClient.addConnection');
  state.connectionTestFailure = diagnostic;
  await addConnection();
  assert.match(state.errorDetails.at(-1), /verify its target, TLS settings, and login/i);
  state.connectionTestFailure = new ConnectionActionError('Use the TLS certificate hostname in Edit Connection.', { cause: diagnostic });
  await addConnection();
  assert.equal(state.errorDetails.at(-1), 'Use the TLS certificate hostname in Edit Connection.');
  assert.doesNotMatch([...state.errors, ...state.errorDetails].join(' '), /fixture row 41837/i);
});

test('CSV Export warns before writing a truncated result', async () => {
  await activateFresh();
  state.queryResponse = sql => sql === 'SELECT * FROM t' && {
    fields: ['id', 'name'], raw: [{ tableID: 1, columnID: 1 }, { tableID: 1, columnID: 2 }],
    rows: [[1, 'Ada']], truncated: true, command: 'SELECT',
  };
  state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  const grid = state.results.sets[0];
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const prompts = [];
  let approve = false;
  window.showWarningMessage = async (message, { detail }, action) => {
    prompts.push(message);
    assert.match(detail, /^Row limit reached\. The file will contain only the 1 row in this result.*LIMIT and OFFSET/);
    if (approve) return action;
  };
  try {
    state.exported = undefined;
    await state.results.onMessage({ type: 'export', id: grid.id });
    assert.equal(state.exported, undefined);
    approve = true;
    await state.results.onMessage({ type: 'export', id: grid.id });
    assert.equal(state.exported, 'id,name\r\n1,Ada');
  } finally { window.showWarningMessage = warning; }
  assert.deepEqual(prompts, ['Export only the 1 row in this result?', 'Export only the 1 row in this result?']);
});

test('Run All stops between statements when another window edits only Production, even if the flag changes back', async () => {
  const { ProfileStore } = await import('../src/profile-store.ts');
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  const first = 'UPDATE t SET n = 1 WHERE id = 1';
  const second = 'UPDATE t SET n = 2 WHERE id = 2';
  try {
    for (const engine of ['mysql', 'mariadb', 'postgres']) {
      for (const production of [true, false]) {
        await activateFresh();
        const storage = context.globalStorageUri.fsPath;
        const running = new ProfileStore(storage), otherWindow = new ProfileStore(storage);
        const createProfile = engine === 'postgres' ? verifiedPostgresProfile : writeProfile;
        const cfg = createProfile({ engine, production, profileRevision: 1, targetRevision: 1 });
        running.publish(cfg.id, 1, cfg);
        state.connections.list = () => running.list([]);
        const reviews = [];
        window.showWarningMessage = async (_message, { detail }, action) => { reviews.push(detail); return action; };
        let finish;
        state.queryResponse = sql => {
          if (sql !== first) return;
          return new Promise(resolve => { finish = resolve; });
        };
        window.activeTextEditor = editor(first + ';\n' + second);
        const batch = state.commands.get('dbClient.execute')();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(typeof finish, 'function', JSON.stringify(state.errors));
        otherWindow.publish(cfg.id, 2, { ...cfg, production: !production, profileRevision: 2 });
        if (engine === 'mariadb') otherWindow.publish(cfg.id, 3, { ...cfg, profileRevision: 3 });
        finish({ fields: [], raw: [], rows: [], command: 'UPDATE', affected: 1 });
        await batch;
        assert.deepEqual(state.queryCalls.filter(sql => /^UPDATE/.test(sql)), [first]);
        assert.deepEqual(reviews, production ? [first] : []);
        assert.equal(state.results.output[0].ok, true);
        assert.match(state.results.output[1].notices.notRunGuidance, /Production setting changed/i);
        assert.equal(state.results.output[1].production, true);
      }
    }
  } finally { window.showWarningMessage = warning; }
});

test('an in-place Production change while the results panel is locking cancels Run before review', async () => {
  for (const production of [true, false]) {
    await activateFresh();
    state.production = production;
    state.vscode.window.activeTextEditor = editor('UPDATE t SET n = 1 WHERE id = 1');
    const execution = state.commands.get('dbClient.execute')();
    state.production = !production;
    await execution;
    assert.deepEqual(state.queryCalls, []);
    assert.match(state.errors.at(-1), /Production setting changed/i);
  }
});

test('an in-place Production change during statement approval cancels the approved SQL in either direction', async () => {
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  try {
    for (const production of [true, false]) {
      const cfg = writeProfile({ engine: 'mysql', production });
      await activateFresh({ profiles: [cfg] });
      window.activeTextEditor = editor('DELETE FROM t');
      window.showWarningMessage = async (_message, _options, action) => { cfg.production = !production; return action; };
      await state.commands.get('dbClient.execute')();
      assert.deepEqual(state.queryCalls, []);
      assert.match(state.errors.at(-1), /Production setting changed/i);
    }
  } finally { window.showWarningMessage = warning; }
});

test('a stale MySQL grid cannot be applied or refreshed after either Production change', async () => {
  for (const production of [true, false]) {
    const cfg = writeProfile({ engine: 'mysql', production });
    await activateFresh({ profiles: [cfg] });
    state.vscode.window.activeTextEditor = editor('SELECT * FROM t');
    await state.commands.get('dbClient.execute')();
    const id = state.results.sets[0].id;
    cfg.production = !production;
    await state.results.onMessage({ type: 'refresh', id });
    await state.results.onMessage({ type: 'apply', id, changes: { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] } });
    assert.deepEqual(state.queryCalls, ['SELECT * FROM t']);
    assert.equal(state.backendWrites, 0);
    assert.equal(state.errors.filter(e => /Production setting changed/i.test(e)).length, 2);
  }
});

test('production ROW_COUNT writes preserve diagnostics or stop before dispatch when metadata becomes unavailable', async () => {
  const first = 'UPDATE t SET n = 1 WHERE id = 1';
  const second = 'UPDATE t SET n = 2 WHERE id = 2 AND ROW_COUNT() = -1';
  for (const engine of ['mysql', 'mariadb']) {
    for (const unavailable of ['never', 'at start', 'after first']) {
      await activateFresh({ profiles: [writeProfile({ engine, production: true })] });
      const failure = new MySqlSessionUnavailableError('Cannot verify SQL session.');
      if (unavailable === 'at start') state.schemaConfirmationFailure = failure;
      let affected = 0;
      state.queryResponse = sql => {
        if (sql === first && unavailable === 'after first') state.schemaConfirmationFailure = failure;
        if (sql === second && state.currentSchemaReads) affected++;
      };
      state.vscode.window.activeTextEditor = editor(first + ';\n' + second);
      await state.commands.get('dbClient.execute')();
      assert.deepEqual(state.queryCalls, unavailable === 'never' ? [first, second] : unavailable === 'at start' ? [] : [first]);
      if (unavailable === 'at start') assert.match(state.errors.at(-1), /Cannot verify SQL session/);
      if (unavailable === 'after first') assert.match(state.results.output.at(-1).notices.notRunGuidance, /Cannot verify SQL session/);
      assert.equal(state.currentSchemaReads, 0);
      assert.equal(affected, 0);
      state.schemaConfirmationFailure = failure;
      state.vscode.window.activeTextEditor = editor('SELECT 1; SHOW WARNINGS; ROLLBACK');
      await state.commands.get('dbClient.execute')();
      assert.deepEqual(state.queryCalls.slice(-3), ['SELECT 1', 'SHOW WARNINGS', 'ROLLBACK']);
      assert.equal(state.currentSchemaReads, 0);
    }
  }
});

test('conflicting MySQL identity always stops confirmation, even after a development fallback', async () => {
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  try {
    for (const production of [true, false]) {
      for (const mismatchBeforePrompt of [true, false]) {
        await activateFresh({ profiles: [writeProfile({ engine: 'mysql', production })] });
        const mismatch = new MySqlSessionMismatchError('The metadata session reached a different MySQL server.');
        if (mismatchBeforePrompt) state.schemaConfirmationFailure = mismatch;
        else if (!production) state.schemaConfirmationFailure = new MySqlSessionUnavailableError('Missing connection attributes.');
        const prompts = [];
        window.showWarningMessage = async (message, _options, action) => {
          prompts.push(message);
          state.schemaConfirmationFailure = mismatch;
          return action;
        };
        window.activeTextEditor = editor('DROP TABLE t');
        await state.commands.get('dbClient.execute')();
        assert.equal(prompts.length, mismatchBeforePrompt ? 0 : 1);
        assert.deepEqual(state.queryCalls, []);
        assert.equal(state.currentSchemaReads, !mismatchBeforePrompt && !production ? 1 : 0);
        assert.match(mismatchBeforePrompt ? state.errors.at(-1) : state.results.output.at(-1).notices.notRunGuidance, /different MySQL server/);
      }
    }
  } finally { window.showWarningMessage = warning; }
});

test('production grid Apply rechecks MySQL session identity after the modal', async () => {
  await activateFresh({ profiles: [writeProfile({ engine: 'mysql', production: true })] });
  const { window } = state.vscode;
  const warning = window.showWarningMessage;
  window.activeTextEditor = editor('SELECT * FROM t');
  await state.commands.get('dbClient.execute')();
  window.showWarningMessage = async (_message, _options, action) => {
    state.schemaConfirmationFailure = new MySqlSessionMismatchError('The metadata session reached a different MySQL server.');
    return action;
  };
  try {
    await state.results.onMessage({ type: 'apply', id: state.results.sets[0].id,
      changes: { updates: {}, inserts: [{ 1: 'Ada' }], deletes: [] } });
    assert.equal(state.backendWrites, 0);
    assert.equal(state.currentSchemaReads, 0);
    assert.match(state.errors.at(-1), /different MySQL server/);
  } finally { window.showWarningMessage = warning; }
});
