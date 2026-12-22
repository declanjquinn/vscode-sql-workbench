import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { Connections, Navigator, ObjectInfo, promptConnection, reviseConnection, errText, connectionErrorText, lockWaitSeconds, productionIdleMinutes } from './navigator.ts';
import type { Node, QueryScope } from './navigator.ts';
import { ConnectionActionError, MySqlSessionUnavailableError } from './connection-error.ts';
import { unverifiedStorageUri } from './private-file.ts';
import { ResultsView, implicitCommitHistory, partialEffectsHistory, partialEffectsStorageFailure } from './results.ts';
import { SchemasView, schemasViewId } from './schemas-view.ts';
import { QueryEditor, queryEditorId, rowLimitLabel, rowLimits } from './query-editor.ts';
import type { QueryText } from './query-editor.ts';
import type { GridSet, HistoryNotices } from './results.ts';
import { schemas, tables, columns, columnNames, tableNames, editTarget, applyEdits, binaryColumns, canIdentifyMySqlTable, CommitOutcomeUnknownError,
  UserTransactionRolledBackError, PostgresEncodingError, acknowledgeRollback, transactionRollbackNotice, recordStatementRollback, serverError,
  recordRoutineRollback, statementCompletionUnknown, currentCatalogSnapshot, inspectGridApply, mysqlTimestampProjected, readMySqlTimestampOffset, fixedQuery, queryCommand, GridApplyDeadlineError } from './drivers.ts';
import type { Column, ConnConfig, Driver, ObjectDetail, Result } from './drivers.ts';
import { splitForExecution, isCompleteStatementSelection, statementAt, uncertainSplit, editableRelation, isTransactionControl, commitsTransaction, mayImplicitlyCommit, endsPostgresTransaction, postgresEncodingCommand, readsOnly, setsSession, requiresPostgresSessionAffinity,
  requiresProductionConfirmation, mayWriteNontransactionally, mysqlAutocommitWrite, mysqlTableLock, holdsSession, mysqlRecoveryStatement, partialEffectsStatement, selectFrom, buildEdits, show, toCsv, incompleteDeleteProjection, queryMarkerScan, sameQueryMarkers, highRiskReason } from './sql.ts';
import type { EditTarget, QueryMarker } from './sql.ts';
import { connectionTarget, endpointTarget, hasMySqlCancellationRoute, hasPostgresSessionAffinity, matchesQueryBinding, mysqlProductionAccess, mysqlReadOnlyMessage, requireMySqlUserStatement, postgresAffinityRequired, requireBoundPostgresSchema, sameRetainedTarget, targetLabel,
  canRollbackPostgresSession, postgresIsolationRequired, requirePostgresUserStatement, commandMessage, displayLabel, displayName, displaySql, hasHiddenNameChars, mysqlGridProofRequired, hasMySqlCancellationChoice } from './operation-target.ts';
import { resultBudgetBytes, resultBudgetLabel } from './result-budget.ts';
import { containsCredentialSql } from './query-history.ts';
import { UsedSessionStore } from './used-session-store.ts';
import { PartialWriteStore } from './partial-write-store.ts';
import type { UsedSessions } from './used-session-store.ts';
import { QueryBindingStore } from './query-binding-store.ts';
import type { QueryBinding } from './query-binding-store.ts';

/** What the extension keeps for each result tab: the grid sent to the webview plus what edits need. */
type TableRef = Pick<EditTarget, 'schema' | 'table'>;
type ResultSource = (TableRef & { view?: boolean }) | 'unknown' | 'multiple';
type TablePreview = { statement: string; rowLimit: number; relation: TableRef; view: boolean };
interface Live {
  cfg: ConnConfig; driver: Driver; sql: string; rows: unknown[][]; target?: EditTarget; grid: GridSet;
  production: boolean;
  scope?: EditorQueryScope; sessionSchema?: string; resultSchema?: string; database?: string;
  tablePreview?: TablePreview; source?: ResultSource; retainedBytes: number; historySensitive?: boolean; privateGrid?: boolean;
}
type RunningOperation = { driver: Driver; cfg: ConnConfig; cancel?: Promise<void>; cancelDeadline?: ReturnType<typeof setTimeout>; auxiliary: boolean };
interface Execution { stop: AbortController; operation?: RunningOperation; readonly stopped: boolean; mysqlSchemaOnSession?: boolean }
type StatementApproval = { profile: ConnConfig; database?: string; implicitCommit?: boolean; productionAtStart?: boolean; verify?: () => Promise<void> };
class StatementDispatchError extends Error {
  readonly notices: HistoryNotices;
  constructor(message: string, cause: unknown, notices: HistoryNotices) {
    super(message, { cause });
    this.notices = notices;
  }
}
class GridReviewError extends Error {}
type EditorQueryScope = QueryScope & { token: string; bindingUri: string; binding?: QueryBinding; tablePreview?: TablePreview };
type QueryCommandSource = vscode.Uri | { queryDocument: vscode.TextDocument };
type QueryTarget = { bound: boolean; scope?: EditorQueryScope; cfg?: ConnConfig; schema?: string; token?: string; binding?: QueryBinding };
const queryMarker = (token: string) => `-- SQL Workbench bound query ${token}`;
const markerScans = new WeakMap<vscode.TextDocument, { version: number; results: Map<string, ReturnType<typeof queryMarkerScan>> }>();
function markerScan(doc: vscode.TextDocument, dialect?: ConnConfig['engine'], forInsertion = false) {
  let cached = markerScans.get(doc);
  if (cached?.version !== doc.version) {
    cached = { version: doc.version, results: new Map() };
    markerScans.set(doc, cached);
  }
  const key = (dialect ?? '') + (forInsertion ? '/insert' : '');
  let result = cached.results.get(key);
  if (!result) {
    result = queryMarkerScan(doc.getText(), dialect, forInsertion);
    cached.results.set(key, result);
  }
  return result;
}
const markerInsertion = (length: number, token: string, canAppend: boolean) => ({
  offset: canAppend ? length : 0, text: (canAppend ? '\n' : '') + queryMarker(token) + '\n',
});
const queryBindingsKey = 'queryBindings';
const browserTargetNotice = 'Target chosen for this browser tab. A reload ends its SQL sessions. Check what committed before running again.';
const encodingPreflightFailure = 'The SQL statement was not sent. The PostgreSQL target check could not read its result as UTF-8. Restore the session to UTF-8 before retrying.';
const connectionFailure = 'Could not open the database connection. Verify its target, TLS settings, and login in Edit Connection.';
const catalogFailure = 'Could not read the database catalog. Check the connection and catalog permissions, then try again.';
const targetCheckFailure = 'Could not verify the current PostgreSQL database or role. Check the connection before trying again.';
const resultSessionEnded = 'The SQL session ended. Run the query again before editing.';
const implicitCommitWarning = 'This statement may implicitly commit earlier uncommitted work, even if the statement fails.';
const closeOnStopWarning = 'Stop and the time limit can only close this SQL session. The server may still finish and commit this statement.';
const transactionRequired = 'This write would commit even if you stop it or it times out, because Stop can only close this SQL session. ' +
  'Run START TRANSACTION first, then this statement, then COMMIT or ROLLBACK. On a direct or verified route you can instead choose Verified cancellation routing in Edit Connection.';
const pendingLabels = { open: 'Open transaction', unknown: 'Transaction may be open', locked: 'Tables locked' };
const pendingAdvice = (state: keyof typeof pendingLabels) => state === 'locked'
  ? 'This SQL session holds table locks that block other sessions, and may have uncommitted changes. Run UNLOCK TABLES, and COMMIT or ROLLBACK if you changed data.'
  : 'Its changes are not committed and it can hold locks that block other sessions. Run COMMIT or ROLLBACK.';
const mysqlSchemaOnSessionNotice = 'Performance Schema cannot show this SQL session to another connection, so its database was read on the session itself. ' +
  'The previous statement\'s ROW_COUNT() and FOUND_ROWS(), and on MySQL its warnings, are no longer available.';
const productionGridLimit = 12;
const postgresProbeMaxBytes = 64 * 1024;
const previewSql = (preview: TablePreview, rowLimit: number) => rowLimit > 0 ? `${preview.statement}\nLIMIT ${rowLimit}` : preview.statement;
async function observePostgresTarget(d: Driver) {
  const failure = () => new ConnectionActionError(targetCheckFailure);
  const { rows } = await fixedQuery(d, 'SELECT pg_catalog.current_schema(), pg_catalog.array_to_json(pg_catalog.current_schemas(true)), pg_catalog.pg_backend_pid(), pg_catalog.current_database(), CURRENT_USER',
    1, 5, [], postgresProbeMaxBytes);
  const [schema, path, backend, database, role] = rows[0] ?? [];
  if (typeof database !== 'string' || !database || !/^[1-9]\d*$/.test(String(backend)) || typeof role !== 'string' || !role ||
      (schema !== null && schema !== undefined && typeof schema !== 'string') || typeof path !== 'string') throw failure();
  let lookupOrder: unknown;
  try { lookupOrder = JSON.parse(path); }
  catch { throw failure(); }
  if (!Array.isArray(lookupOrder) || lookupOrder.some(item => typeof item !== 'string')) throw failure();
  return { schema: schema ?? undefined, lookupOrder: lookupOrder as string[], backend: String(backend), database, role };
}
const resultLabel = (cfg: ConnConfig, schema?: string, source?: ResultSource, database?: string) => {
  if (source === 'unknown') return targetLabel(cfg, undefined, 'database', database) + ' · Result source unknown';
  if (source === 'multiple') return targetLabel(cfg, undefined, 'database', database) + ' · Multiple result sources';
  if (source) return targetLabel(cfg, source.schema, 'result', database) + (source.view ? ' · View ' : ' · Table ') + displayName(source.table);
  return targetLabel(cfg, schema, 'result', database);
};

let activeConnections: Connections | undefined;
let activeUsedSessionStore: UsedSessionStore | undefined;
export function deactivate() {
  const conns = activeConnections;
  const store = activeUsedSessionStore;
  activeConnections = undefined;
  activeUsedSessionStore = undefined;
  return conns?.dispose().finally(() => store?.close());
}

export function activate(ctx: vscode.ExtensionContext) {
  const conns = activeConnections = new Connections(ctx);
  const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
  const navigator = new Navigator(conns, media);
  const info = new ObjectInfo();
  const results = new ResultsView(media);
  const navView = new SchemasView(navigator, media, ctx.workspaceState);
  const infoView = vscode.window.createTreeView('dbClient.objectInfo', { treeDataProvider: info });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);

  let live: Live[] = [];
  let execution: Execution | undefined;
  let dirty = false; // the grid has edits that were not applied
  let gridIds = 0;
  const openingQueries = new Set<string>();
  const queryScopes = new Map<vscode.TextDocument, EditorQueryScope>();
  const querySaveTargets = new WeakMap<vscode.TextDocument, vscode.Uri>();
  const pendingQuerySaves = new Map<vscode.TextDocument, string | undefined>();
  // Browser tabs can share the workspace memento while owning independent database sessions.
  const sqlStorage = vscode.env.uiKind === vscode.UIKind.Web ? undefined : ctx.workspaceState;
  const browserTargets = new WeakMap<vscode.TextDocument, ConnConfig>();
  const legacyBindings = sqlStorage?.get<Record<string, QueryBinding>>(queryBindingsKey) ?? {};
  const bindingStorage = (ctx.storageUri ?? ctx.globalStorageUri).fsPath;
  const queryBindings = sqlStorage
    ? new QueryBindingStore(bindingStorage, legacyBindings)
    : new Map<string, QueryBinding>();
  // Disk publication is complete before migration returns. Clearing only this
  // desktop snapshot prevents stale memento copies from being reconsidered;
  // browser state remains the per-tab fallback.
  if (sqlStorage && Object.keys(legacyBindings).length) {
    void Promise.resolve().then(() => sqlStorage.update(queryBindingsKey, {})).catch(() => {});
  }
  const closedQuerySessions = new Map<string, string>();
  const stopNotices = new Set<string>();
  const postgresSessions = new WeakMap<Driver, { database: string; backend: string }>();
  async function observedPostgresSession(cfg: ConnConfig, driver: Driver, probe = driver) {
    const target = await observePostgresTarget(probe);
    if (hasPostgresSessionAffinity(conns.currentProfile(cfg))) {
      const previous = postgresSessions.get(driver);
      if (previous && (previous.database !== target.database || previous.backend !== target.backend)) {
        driver.abort();
        throw new ConnectionActionError('The PostgreSQL database target changed on a verified connection. The SQL session was closed. Check the transaction outcome and verify the endpoint session mode in Edit Connection.');
      }
      postgresSessions.set(driver, { database: target.database, backend: target.backend });
    }
    return target;
  }
  // Server code (set_config in a function, a DO block, ROLLBACK of SET LOCAL) can change search_path without a SET
  // statement. SHOW takes no snapshot, so it is safe in any transaction.
  const searchPaths = new WeakMap<Driver, string>();
  type SharedTransactionOwner = { document: vscode.TextDocument; uri: string };
  // Unbound SQL editors intentionally share the connection session. Keep the
  // local owner when we can identify the editor that opened its transaction so
  // another editor does not mistake it for an independent transaction.
  const sharedTransactionOwners = new WeakMap<Driver, SharedTransactionOwner>();
  const transactionStart = (sql: string, engine: ConnConfig['engine']) => {
    const text = sql.replace(/^(\s|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)*/, '');
    return /^(?:begin\b|start\s+transaction\b)/i.test(text) &&
      (engine !== 'mariadb' || !/^begin\s+not\s+atomic\b/i.test(text));
  };
  const transactionEnd = (sql: string, engine: ConnConfig['engine']) => {
    if (engine === 'postgres') return endsPostgresTransaction(sql);
    const text = sql.replace(/^(\s|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)*/, '').replace(/;\s*$/, '').trim().toLowerCase();
    // Keep CHAIN and ROLLBACK TO conservative: they leave a transaction open
    // or only roll back to a savepoint.
    return /^(?:commit|rollback)(?:\s+work)?$/.test(text);
  };
  const transactionOwnerText = (driver: Driver, document?: vscode.TextDocument) => {
    const owner = sharedTransactionOwners.get(driver);
    const origin = !owner ? 'transaction origin unknown (it may have been started by another SQL editor)'
      : owner.document === document ? 'last explicit BEGIN issued from this SQL editor'
        : `last explicit BEGIN issued from ${displayName(owner.uri)}`;
    return `Shared SQL session · ${origin}. Other SQL editors share this transaction.`;
  };
  const recordSharedTransaction = (driver: Driver, engine: ConnConfig['engine'], sql: string,
    document: vscode.TextDocument | undefined, scope: EditorQueryScope | undefined, ok: boolean, completed: boolean) => {
    if (scope || !document || !completed) return;
    const prepared = engine === 'postgres' && ok && commitsTransaction(sql, engine) && !isTransactionControl(sql, engine);
    if (prepared || transactionEnd(sql, engine)) sharedTransactionOwners.delete(driver);
    else if (transactionStart(sql, engine)) {
      if (engine !== 'postgres' || !sharedTransactionOwners.has(driver)) sharedTransactionOwners.set(driver, { document, uri: document.uri.toString() });
    } else if (engine !== 'postgres' && ok && mayImplicitlyCommit(sql, engine)) {
      sharedTransactionOwners.delete(driver);
    }
  };
  const searchPathChanged = async (d: Driver) => {
    const path = (await fixedQuery(d, 'SHOW search_path', 1, 1, [], postgresProbeMaxBytes).catch(() => undefined))?.rows[0]?.[0];
    if (typeof path !== 'string') return false;
    const before = searchPaths.get(d);
    searchPaths.set(d, path);
    return before !== undefined && before !== path;
  };
  // SQL sessions that ran statements, so an open transaction stays visible after its script ends or another editor is active.
  const transactionSessions = new Map<EditorQueryScope | string, { cfg: ConnConfig; driver: Driver; uri: string }>();
  const tableLocks = new WeakMap<Driver, 'tables' | 'global'>();
  const recordTableLock = (driver: Driver, sql: string, engine: ConnConfig['engine']) => {
    const lock = mysqlTableLock(sql, engine);
    if (lock === 'released' || !lock && tableLocks.get(driver) === 'tables' && transactionStart(sql, engine)) tableLocks.delete(driver);
    else if (lock && tableLocks.get(driver) !== 'global') tableLocks.set(driver, lock);
  };
  // Sessions an idle close would take something from. `kept` ones hold a lock or similar and stay open. `changed` ones may
  // have temporary tables, variables or settings, so the next run stops once and says they are gone.
  const keptSessions = new WeakSet<Driver>(), changedSessions = new WeakSet<Driver>();
  const recordSessionState = (driver: Driver, sql: string, engine: ConnConfig['engine']) => {
    if (holdsSession(sql, engine)) keptSessions.add(driver);
    if (setsSession(sql, engine) || !readsOnly(sql, engine) && !isTransactionControl(sql, engine)) changedSessions.add(driver);
  };
  const pendingTransactions = () => {
    const pending = new Map<EditorQueryScope | string, { state: 'open' | 'unknown' | 'locked'; uri: string }>();
    for (const [key, { cfg, driver, uri }] of transactionSessions) {
      if (!conns.isCurrentSession(cfg, driver, typeof key === 'string' ? undefined : key)) { transactionSessions.delete(key); continue; }
      const state = tableLocks.has(driver) ? 'locked' : driver.transactionState;
      if (state === 'open' || state === 'unknown' || state === 'locked') pending.set(key, { state, uri });
    }
    return pending;
  };
  let columnCache = new Map<string, { until: number; names: string[] }>();
  let completionLookups = 0;
  const writeBinding = (uri: string, expected: QueryBinding | undefined, next: QueryBinding | undefined) => {
    if (queryBindings instanceof QueryBindingStore) return queryBindings.compareAndSet(uri, expected, next);
    if (queryBindings.get(uri) !== expected) throw new Error('The saved query target changed. Choose the query target again.');
    if (next) queryBindings.set(uri, next);
    else queryBindings.delete(uri);
    return next;
  };
  const recordQueryBinding = (scope: EditorQueryScope, expected: QueryBinding | undefined, sessionLost?: QueryBinding['sessionLost']) => {
    const { cfg, schema, bindingUri, token } = scope;
    scope.binding = writeBinding(bindingUri, expected, { profileId: cfg.id, target: connectionTarget(cfg), schema, token, ...(sessionLost && { sessionLost }) });
  };
  const savedTarget = (cfg: ConnConfig) => conns.list().find(c => c.id === cfg.id && sameRetainedTarget(c, cfg));
  const savedProfile = (cfg: ConnConfig) => savedTarget(cfg) ?? cfg;
  // Some edits retain the SQL session. Pin the revision so a change and reversal between
  // two checks still invalidate the operation, even if the settings match again.
  const checkExecutionProfile = (start: ConnConfig, current = conns.currentProfile(start)) => {
    if (current.production !== start.production || current.profileRevision !== start.profileRevision) {
      throw new ConnectionActionError('The saved connection or its Production setting changed. Review the target and run the query again from the editor.');
    }
    return { ...current };
  };
  const privateHistory = (cfg: ConnConfig, approved?: ConnConfig) => {
    if (cfg.production !== false || (approved && approved.production !== false)) return true;
    try {
      const current = conns.currentProfile(cfg);
      return current.production !== false || current.profileRevision !== cfg.profileRevision;
    }
    catch { return true; }
  };
  const databaseAction = <T>(cfg: ConnConfig, task: Promise<T>, fallback: string, signal?: AbortSignal, sensitive = false): Promise<T> => task.catch(error => {
    signal?.throwIfAborted();
    if (error instanceof PostgresEncodingError || error instanceof MySqlSessionUnavailableError ||
        !sensitive && !privateHistory(cfg) && !containsCredentialSql(errText(error))) throw error;
    throw new ConnectionActionError(connectionErrorText(error, fallback));
  });
  const catalogRequest = <T>(cfg: ConnConfig, action: (driver: Driver) => Promise<T>, signal?: AbortSignal, sensitive?: boolean) =>
    databaseAction(cfg, conns.withMetadata(cfg, action, signal), catalogFailure, signal, sensitive);
  const privateGrid = (set: Live, approved?: ConnConfig) => {
    if (set.privateGrid || set.cfg.production !== false || (approved && approved.production !== false)) return set.privateGrid = true;
    try {
      const current = conns.currentProfile(set.cfg);
      return set.privateGrid = current.production !== false || current.profileRevision !== set.cfg.profileRevision;
    }
    catch { return set.privateGrid = true; }
  };
  const bindingProfile = (binding?: QueryBinding) => binding && conns.list().find(c => c.id === binding.profileId && matchesQueryBinding(c, binding.target));
  // Marker tokens whose SQL session ended with their document. A native save reopens the query under a new URI, so the
  // first run of any document carrying the token reports the lost transaction.
  const endedSessions = new Set<string>();
  // Query tabs and shared connections whose SQL session ran statements. Deactivate cannot write workspace state, so
  // they are recorded while in use: the next activation reports the sessions a reload or extension-host restart ended.
  const usedSessionsKey = 'usedSqlSessions';
  const legacyUsed = sqlStorage?.get<UsedSessions>(usedSessionsKey) ?? {};
  // A desktop window without a workspace has no storageUri. Keep its session
  // snapshot on the extension's global disk store too, with a distinct retired
  // owner so one window cannot acknowledge another window's warning.
  let markerStorageUnavailable = false;
  const usedStore = activeUsedSessionStore = (() => {
    if (!sqlStorage) return;
    const uri = ctx.storageUri ?? ctx.globalStorageUri;
    try { return new UsedSessionStore(uri.fsPath, legacyUsed, !ctx.storageUri, unverifiedStorageUri(uri, vscode.env.uiKind === vscode.UIKind.Desktop)); }
    catch {
      markerStorageUnavailable = true;
      void vscode.window.showWarningMessage('SQL Workbench could not open its SQL session recovery storage. Check that the extension storage is readable and reload the window.');
    }
  })();
  const used = usedStore?.previous ?? legacyUsed;
  const usedTokens = new Set(used.tokens ?? []), usedProfiles = new Set(used.profiles ?? []);
  const pendingUsed = new Map<Set<string>, Set<string>>([
    [usedTokens, new Set<string>()], [usedProfiles, new Set<string>()],
  ]);
  for (const token of usedTokens) endedSessions.add(token);
  // Each file bound to such a session reports it too: copies can share a token, and the marker can be deleted.
  if (usedTokens.size) {
    for (const [uri, binding] of queryBindings.entries()) {
      if (!usedTokens.has(binding.token)) continue;
      if (usedStore) {
        try { usedStore.retainBindingLoss(binding.token, uri); continue; }
        catch { /* Keep the recovery gate on the saved binding when its owner storage is unavailable. */ }
      }
      if (!binding.sessionLost) writeBinding(uri, binding, { ...binding, sessionLost: true });
    }
  }
  if (usedStore?.recoveryNeedsReview) {
    void vscode.window.showWarningMessage('SQL Workbench could not verify a saved session recovery record. Check the outcome of affected transactions before retrying and check that the extension storage is readable.');
  }
  for (const id of usedProfiles) conns.markLost(id);
  const persistUsedSessions = () => sqlStorage?.update(usedSessionsKey, { tokens: [...usedTokens], profiles: [...usedProfiles] }) ?? Promise.resolve();
  // The memento is only a migration snapshot once the filesystem markers exist.
  // Leave workspace-scoped snapshots untouched for compatibility; no-workspace
  // snapshots must be cleared or every activation would import them again.
  if (usedStore && !ctx.storageUri && (legacyUsed.tokens?.length || legacyUsed.profiles?.length)) {
    void Promise.resolve().then(() => sqlStorage?.update(usedSessionsKey, { tokens: [], profiles: [] })).catch(() => {});
  }
  const recordUsed = async (set: Set<string>, value: string, use: boolean) => {
    if (markerStorageUnavailable) throw new Error('SQL session recovery storage is unavailable. Check extension storage and reload the window.');
    if (usedStore) {
      try { usedStore.record(set === usedTokens ? 'tokens' : 'profiles', value, use); }
      catch (error) { throw new Error('SQL Workbench could not persist the SQL session recovery record. Check that the extension storage is writable before retrying.', { cause: error }); }
      if (use) set.add(value); else set.delete(value);
      if (!ctx.storageUri) await persistUsedSessions();
      return;
    }
    const pending = pendingUsed.get(set)!;
    if (set.has(value) === use && !pending.has(value)) return;
    if (use) set.add(value); else set.delete(value);
    // Retain every token needed by an open tab or a saved binding, including after a reload.
    if (set === usedTokens && set.size > 200) {
      const referenced = new Set([...queryBindings.entries()].map(([, binding]) => binding.token));
      for (const scope of queryScopes.values()) referenced.add(scope.token);
      const expired = [...set].find(old => !referenced.has(old));
      if (expired) set.delete(expired);
    }
    try { await persistUsedSessions(); pending.delete(value); }
    catch (error) { pending.add(value); throw error; }
  };
  const forgetUsedToken = async (token: string, except?: EditorQueryScope) => {
    if ([...queryScopes.values()].some(scope => scope !== except && scope.token === token && conns.hasQuerySession(scope))) return;
    await recordUsed(usedTokens, token, false);
  };
  const bindingLoss = (uri: string, binding?: QueryBinding): QueryBinding['sessionLost'] =>
    binding?.sessionLost ?? (binding && usedStore?.hasBindingLoss(binding.token, uri) ? true : undefined);
  async function checkSessionLoss(cfg: ConnConfig, scope?: EditorQueryScope) {
    const key = scope ?? cfg.id;
    const lost = conns.hasLostSession(key);
    try { conns.checkLost(key); }
    catch (error) {
      if (lost && !conns.hasLostSession(key)) {
        try {
          if (scope) {
            await forgetUsedToken(scope.token, scope);
            usedStore?.acknowledgeToken(scope.token, scope.bindingUri);
          } else {
            await recordUsed(usedProfiles, cfg.id, false);
            usedStore?.acknowledgeSession('profiles', cfg.id);
          }
        } catch { /* If acknowledgement cannot be saved, let a future activation review the record again. */ }
      }
      throw error;
    }
  }
  const closeQueryDocument = (scope: EditorQueryScope) => {
    const key = scope.bindingUri;
    queryScopes.delete(scope.document);
    for (let index = 0; index < live.length; index++) {
      if (live[index].scope === scope && live[index].target) {
        finishGrid(index, live[index], 'The query tab closed and ended its SQL session. Run the query again before editing.', true);
      }
    }
    if (conns.hasQuerySession(scope)) {
      endedSessions.add(scope.token);
      if (queryBindings.get(key)?.token === scope.token) closedQuerySessions.set(key, scope.token);
    }
    return conns.closeQuery(scope);
  };
  const idleClosed = new WeakSet<Driver>();
  const idleClosedReason = 'This production session was idle, so it was closed. Run the query again';
  /** Close production sessions nobody has used for a while, but never one with unfinished work. */
  const closeIdleSessions = () => {
    const limit = productionIdleMinutes() * 60_000;
    // A running command may be waiting on a confirmation for a session it already chose.
    if (!limit || execution) return;
    conns.closeIdleMetadata(limit);
    for (const { key, driver } of conns.idleProductionSessions(limit)) {
      const grids = live.filter(set => set.driver === driver && set.target);
      if (tableLocks.has(driver) || keptSessions.has(driver) || dirty && grids.length) continue;
      const changed = changedSessions.has(driver);
      for (const set of grids) finishGrid(live.indexOf(set), set, `${idleClosedReason} before editing.`, true);
      idleClosed.add(driver);
      conns.closeIdle(key, driver, changed);
      // Nothing was lost, so a later reload has nothing to report either.
      if (!changed) void (typeof key === 'string' ? recordUsed(usedProfiles, key, false) : forgetUsedToken((key as EditorQueryScope).token)).catch(() => {});
    }
  };
  const idleTimer = setInterval(closeIdleSessions, 15_000).unref();
  ctx.subscriptions.push({ dispose: () => clearInterval(idleTimer) });
  const queryTarget = (doc: vscode.TextDocument): QueryTarget => {
    const scope = queryScopes.get(doc);
    const binding = queryBindings.get(doc.uri.toString());
    const bindingCfg = scope ? undefined : bindingProfile(binding);
    const scan = markerScan(doc, scope?.cfg.engine ?? bindingCfg?.engine);
    if (scan.ambiguous) return { bound: true, scope };
    const markers = scan.markers;
    const token = markers.length === 1 ? markers[0].token : undefined;
    if (scope) {
      if (!binding || binding !== scope.binding || (markers.length && token !== scope.token)) return { bound: true, scope };
      return { bound: true, scope, cfg: savedTarget(scope.cfg), schema: sessionSchema(scope.cfg, scope) };
    }
    if (binding) {
      if (!token || token !== binding.token) return { bound: true };
      return { bound: true, cfg: bindingCfg, schema: binding.schema, token, binding };
    }
    // A generated filename or binding marker can identify a bound query even without a saved target.
    if (/[^/]+ · [^/]+\.sql$/i.test(doc.uri.path) || markers.length) return { bound: true };
    const cfg = conns.active;
    return { bound: false, cfg, schema: cfg && conns.defaults.get(cfg.id) };
  };
  // Column names of a table, or table names of a schema when no table is given.
  const metadataNames = async (doc: vscode.TextDocument, cancel: AbortSignal, refSchema?: string, table?: string) => {
    const target = queryTarget(doc);
    if (!target.cfg) return [];
    const { cfg } = target;
    const schema = refSchema ?? target.schema;
    const key = JSON.stringify([cfg.id, cfg.targetRevision, schema, table]);
    const cache = columnCache;
    const cached = cache.get(key);
    if (cached && cached.until > Date.now()) return cached.names;
    if (cancel.aborted || completionLookups >= 8) return [];
    // Inspect metadata outside the SQL session to preserve transactions and diagnostics.
    completionLookups++;
    try {
      const names = await catalogRequest(cfg, driver => table === undefined ? tableNames(driver, cfg.engine, schema)
        : columnNames(driver, cfg.engine, schema, table), cancel);
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      cache.set(key, { until: Date.now() + 60_000, names });
      return names;
    } finally { completionLookups--; }
  };
  const limit = (doc?: vscode.TextDocument) => {
    const preview = doc && queryScopes.get(doc)?.tablePreview;
    if (preview) return preview.rowLimit;
    const rows = vscode.workspace.getConfiguration('dbClient').get<number>('rowLimit', 1000);
    return Number.isSafeInteger(rows) && rows >= 0 ? rows : 1000;
  };
  let limitUpdate = Promise.resolve();
  const setLimit = async (rows: number, doc?: vscode.TextDocument) => {
    const preview = doc && queryScopes.get(doc)?.tablePreview;
    if (preview) {
      preview.rowLimit = rows;
      queryEditor.syncRowLimit(doc);
      return;
    }
    const update = limitUpdate.then(() => {
      const config = vscode.workspace.getConfiguration('dbClient');
      const target = config.inspect('rowLimit')?.workspaceValue === undefined
        ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;
      return config.update('rowLimit', rows, target);
    });
    limitUpdate = update.catch(() => {});
    return update;
  };
  const queryEditor = new QueryEditor(ctx.extensionUri, {
    run: runText,
    buildSelect: buildSelectText,
    columns: (doc, ref, cancel) => metadataNames(doc, cancel, ref.schema, ref.table),
    tables: (doc, schema, cancel) => metadataNames(doc, cancel, schema),
    stop,
    rowLimit: limit,
    setRowLimit: setLimit,
    completionTarget: doc => {
      const { cfg, schema } = queryTarget(doc);
      return { dialect: cfg?.engine ?? 'mysql', targetKey: JSON.stringify([cfg?.id, cfg?.targetRevision, schema, cfg && conns.epochs.get(cfg.id)]) };
    },
    beginSave: beginQuerySave,
    activeChanged: () => paint(),
    fail: error => fail(error),
  });

  const paint = () => {
    const doc = queryEditor.activeDocument ?? vscode.window.activeTextEditor?.document;
    const active = conns.active;
    // The Query Editor runs its document whatever language the file is associated with.
    const { bound, cfg, schema, scope } = doc && (doc.languageId === 'sql' || doc === queryEditor.activeDocument) ? queryTarget(doc) : {
      cfg: active, schema: active && conns.defaults.get(active.id), bound: false, scope: undefined,
    };
    const pending = pendingTransactions();
    const own = cfg && pending.get(scope ?? cfg.id);
    const [other] = own ? [] : pending.values();
    const transaction = own ? pendingLabels[own.state] : other && `${pendingLabels[other.state === 'unknown' ? 'open' : other.state]} in another SQL session`;
    const transactionText = transaction ? ` · $(warning) ${transaction}` : '';
    const transactionTip = own ? `\n${transaction}. ${pendingAdvice(own.state)}`
      : other ? `\n${transaction}. Return to ${displayName(other.uri)} and run ${other.state === 'locked' ? 'UNLOCK TABLES' : 'COMMIT or ROLLBACK'}.` : '';
    // Production already uses the warning colour, so an open transaction there needs a different one.
    const background = cfg?.production ? own ? 'error' : 'warning' : transaction && 'warning';
    status.backgroundColor = background ? new vscode.ThemeColor(`statusBarItem.${background}Background`) : undefined;
    const prod = cfg?.production ? mysqlProductionAccess(cfg) === 'read' ? 'Production · Read-only · ' : 'Production · ' : '';
    if (bound) {
      const ready = cfg && (scope || schema);
      status.text = ready ? `$(database) ${prod}${displayLabel(cfg.name)} · ${schema === undefined ? '(no schema)' : displayLabel(schema)}${transactionText}` : `$(database) Choose Query Target${transactionText}`;
      status.command = 'dbClient.chooseQueryTarget';
      status.tooltip = (ready ? targetLabel(cfg, schema) : 'Choose a saved connection and schema for this query.') + transactionTip;
      return;
    }
    status.text = `$(database) ${prod}${cfg ? displayLabel(cfg.name) + (schema ? ` · ${displayLabel(schema)}` : '') : 'No connection'}${transactionText}`;
    status.command = 'dbClient.switchConnection';
    status.tooltip = (cfg ? targetLabel(cfg, schema) + '. Click to switch.' : 'Choose a database connection.') + transactionTip;
  };
  function canRetainResult(set: Live) {
    let saved: ConnConfig | undefined;
    try { saved = savedTarget(set.cfg); }
    catch { /* An unverifiable target cannot retain production rows. */ }
    // Never downgrade a grid that was produced or subsequently classified as production.
    if (saved && saved.production !== false) set.production = true;
    return !set.production || (!!saved && !conns.isDisconnected(set.cfg.id));
  }
  function removeResults(predicate: (set: Live) => boolean) {
    const removed = new Set(live.filter(predicate).map(set => set.grid.id));
    if (!removed.size) return;
    live = live.filter(set => !removed.has(set.grid.id));
    if (!live.some(set => set.target || set.grid.frozen)) dirty = false;
    results.remove(removed);
  }
  function retireResults(id: string, reason: string) {
    removeResults(set => set.cfg.id === id && set.production);
    for (const [index, set] of live.entries()) {
      if (set.cfg.id === id && (set.target || set.grid.frozen)) finishGrid(index, set, reason);
    }
  }
  const discardStaleResults = () => removeResults(set => !canRetainResult(set));
  conns.retainedResultProfiles = () => live.filter(set => set.production).map(set => set.cfg);
  results.beforeRestore = discardStaleResults;
  const targetChanged = () => {
    discardStaleResults();
    columnCache.clear();
    queryEditor.syncCompletionTarget();
    paint();
    for (let index = 0; index < live.length; index++) {
      const set = live[index];
      privateGrid(set);
      const cfg = savedTarget(set.cfg);
      const lost = set.scope ? conns.hasLostSession(set.scope) : conns.hasLostSession(set.cfg.id);
      if (cfg && !lost) results.updateTarget(set.grid, resultLabel(cfg, set.resultSchema, set.source, set.database));
      else if (lost && set.target) finishGrid(index, set, 'The SQL session ended or its connection target changed. Run the query again before editing.', true);
      else if (set.target) finishGrid(index, set, 'The connection target changed or was deleted. Run the query again before editing.', true);
    }
  };
  conns.onChange(targetChanged);
  paint();
  status.show();

  const confirm = async (message: string, action: string, detail?: string) =>
    (await vscode.window.showWarningMessage(errText(message), { modal: true, detail: detail === undefined ? undefined : errText(detail) }, action)) === action;
  const reviewedSessions = new Set<string>();
  const recoveryKey = (cfg: ConnConfig, scope?: EditorQueryScope) => JSON.stringify([
    cfg.id, connectionTarget(cfg), cfg.profileRevision, cfg.targetRevision, scope?.token, scope?.bindingUri, scope?.schema,
  ]);
  const reviewSessionRecovery = async (cfg: ConnConfig, scope?: EditorQueryScope, selectedSchema?: string) => {
    if (markerStorageUnavailable) throw new Error('SQL session recovery storage is unavailable. Check extension storage and reload the window.');
    if (!usedStore?.conservativeRecovery) return true;
    const current = conns.currentProfile(cfg);
    const key = recoveryKey(current, scope);
    if (reviewedSessions.has(key)) return true;
    const schema = selectedSchema ?? sessionSchema(cfg, scope) ?? current.database;
    const label = targetLabel(current, schema, 'result', undefined, {}) + '\n' +
      (scope ? `Bound query · ${displayName(scope.bindingUri)}` : 'Shared SQL session');
    if (!await confirm(`Review the previous SQL session before continuing.\n${label}`, 'Continue',
      'SQL Workbench cannot verify all recovery records from previous sessions. Check what committed and which schema is selected before starting a new session. Use persistent local VS Code profile storage. Temporary or unsupported volumes can repeat this warning after restart.')) return false;
    if (key !== recoveryKey(conns.currentProfile(cfg), scope)) throw new Error('The connection changed during session review. Review the target and try again.');
    reviewedSessions.add(key);
    return true;
  };
  const partialWriteStore = new PartialWriteStore(ctx.globalStorageUri.fsPath);
  const partialWrites = new Map<string, { target: string; unsaved?: true }>();
  function pendingPartialWrite(cfg: ConnConfig) {
    if (cfg.engine === 'postgres') return;
    const key = endpointTarget(cfg);
    const local = partialWrites.get(key);
    if (cfg.production === false && !local) return;
    const markers = partialWriteStore.pending(cfg);
    if (!markers.length && !local?.unsaved) {
      partialWrites.delete(key);
      return;
    }
    return { markers, target: local?.target ?? targetLabel({ ...cfg, production: true }, cfg.database, 'database', undefined, {}) };
  }
  function requirePartialWriteReviewed(cfg: ConnConfig) {
    if (pendingPartialWrite(cfg)) throw new ConnectionActionError('Part of another production statement may have taken effect. Review it before writing again.');
  }
  async function reviewPartialWrite(cfg: ConnConfig, previous = pendingPartialWrite(cfg)) {
    if (!previous) return true;
    if (!await confirm(`Review the previous statement before writing again.\n${previous.target}`, 'Acknowledge Partial Effects',
      partialEffectsHistory('dml'))) return false;
    if (previous.markers.length) partialWriteStore.acknowledge(cfg, previous.markers);
    partialWrites.delete(endpointTarget(cfg));
    requirePartialWriteReviewed(cfg);
    return true;
  }
  const safeGridFailure = (e: unknown) => e instanceof UserTransactionRolledBackError
    ? (e.possible ? 'The server may have rolled back the open transaction. Check the transaction and refresh the result.'
      : 'The server rolled back the open transaction. Refresh the result before editing it again.')
    : e instanceof CommitOutcomeUnknownError
      ? 'The outcome is unknown. Check the database in a new query before entering further edits.'
      : e instanceof GridReviewError || e instanceof GridApplyDeadlineError || e instanceof ConnectionActionError ? e.message : '';
  const fail = (e: unknown, prefix = '') => void vscode.window.showErrorMessage(errText(prefix) + errText(e));
  const failGrid = (set: Live | undefined, error: unknown, sensitive?: boolean) => {
    const message = errText(error);
    fail(sensitive || containsCredentialSql(message) || (set && (set.historySensitive || privateGrid(set)))
      ? ['Failed. Details hidden.', safeGridFailure(error)].filter(Boolean).join(' ') : message);
  };

  async function chooseConnection(list: ConnConfig[], placeHolder: string) {
    const pick = await vscode.window.showQuickPick(
      list.map(cfg => ({
        label: displayLabel(cfg.name),
        description: [cfg.production && 'Production', cfg.engine, `${displayLabel(cfg.user)}@${displayLabel(cfg.host)}:${cfg.port}`,
          cfg.database && displayLabel(cfg.database)].filter(Boolean).join(' · '),
        cfg,
      })),
      { placeHolder });
    return pick?.cfg;
  }

  async function pickConnection(): Promise<ConnConfig | undefined> {
    const list = conns.list();
    if (!list.length) {
      if (await vscode.window.showInformationMessage('No database connections yet.', 'Add Connection')) await addOrEdit();
      return conns.active;
    }
    const cfg = await chooseConnection(list, 'Connection to run SQL against');
    if (cfg) await conns.setActive(cfg);
    return cfg;
  }

  async function addOrEdit(old?: ConnConfig) {
    if (old) old = { ...conns.profileForEdit(old) };
    const r = await promptConnection(old);
    if (!r) return;
    let testedSavedPassword: string | null | undefined;
    let sessionWarning = false;
    while (true) {
      const cancellation = new AbortController();
      try {
        sessionWarning = false;
        testedSavedPassword = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Testing database connection…', cancellable: true },
          async (_progress, token) => {
            const subscription = token?.onCancellationRequested(() => cancellation.abort());
            if (token?.isCancellationRequested) cancellation.abort();
            try { return await conns.test(r.cfg, r.password, old, () => { sessionWarning = true; }, cancellation.signal); }
            finally { subscription?.dispose(); }
          });
        break;
      } catch (e) {
        if (cancellation.signal.aborted) return;
        const action = await vscode.window.showErrorMessage('Connection test failed.', { modal: true, detail: connectionErrorText(e, connectionFailure) }, 'Edit Details');
        if (action !== 'Edit Details' || !(await reviseConnection(r, old))) return;
      }
    }
    if (sessionWarning && !(await confirm(`${displayName(r.cfg.name)} cannot verify its SQL sessions. Save anyway?`, 'Save Anyway',
      'A second connection could not verify this session using performance_schema.session_account_connect_attrs. ' +
      'Until verification succeeds, production writes and queries requiring confirmation, including Select Rows, are refused to preserve ROW_COUNT(), FOUND_ROWS() and warnings. ' +
      'Simple scalar checks, SHOW WARNINGS and ROLLBACK remain available. ' +
      'If Stop cannot verify the session for KILL QUERY, it closes the connection and a running statement may still commit. ' +
      'Without connection attributes, SQL with non-ASCII text is refused and result grids are read-only. ' +
      'Ask your DBA to check routing, enable Performance Schema and allow this login to read the PROCESSLIST_ID, ATTR_NAME and ATTR_VALUE ' +
      'columns of performance_schema.session_account_connect_attrs.'))) return;
    const previousEffective = old && conns.list().find(cfg => cfg.id === old.id);
    const replacesSession = !!old && (!sameRetainedTarget(old, r.cfg) ||
      (previousEffective !== undefined && !sameRetainedTarget(previousEffective, r.cfg)) ||
      (r.password !== undefined && (!old.passwordKey || r.password !== testedSavedPassword)));
    const saved = await conns.save(r.cfg, r.password, old, testedSavedPassword, () =>
      confirm(`Save the new connection settings for ${displayName(old?.name ?? r.cfg.name)}?`, 'Close and Save',
        `This closes sessions using the old settings across VS Code windows and rolls back uncommitted work. Unapplied grid edits for this connection are discarded and production results are cleared. Cancel to finish the transaction first.`));
    if (!saved) return;
    if (!old && usedStore?.conservativeRecovery) {
      const created = conns.list().find(cfg => cfg.id === r.cfg.id);
      if (created) reviewedSessions.add(recoveryKey(created));
    }
    if (replacesSession) retireResults(old!.id, 'The connection settings changed. Run the query again before editing.');
    if (!conns.active) await conns.setActive(r.cfg);
    if (old && conns.list().length === 1) navView.refresh();
  }

  async function chooseSchema(cfg: ConnConfig, job?: Execution) {
    const current = conns.defaults.get(cfg.id);
    const names = catalogRequest(cfg, schemas, job?.stop.signal);
    const choices = names.then(names => names.map(name => ({ label: displayLabel(name), name, description: name === current ? 'Default' : undefined })));
    return (await vscode.window.showQuickPick(choices, {
      title: 'Query Target', placeHolder: `Choose a database or schema on ${displayName(cfg.name)}`,
    }))?.name;
  }

  async function chooseQueryTarget(job: Execution, doc: vscode.TextDocument, verifyVersion?: () => void) {
    const bindingUri = doc.uri.toString();
    const binding = queryBindings.get(bindingUri);
    const list = conns.list();
    if (!list.length) {
      void vscode.window.showInformationMessage('Add a saved database connection before choosing a query target.');
      return;
    }
    const chosen = await chooseConnection(list, 'Choose a saved connection for this query');
    if (!chosen || doc.isClosed || job.stopped) return;
    requireBoundPostgresSchema(conns.currentProfile(chosen));
    const schema = await chooseSchema(chosen, job);
    if (schema === undefined || doc.isClosed || job.stopped) return;
    if (!savedTarget(chosen)) throw new Error('The selected connection changed. Choose the query target again.');
    const target = queryTarget(doc);
    const previous = target.scope;
    if (previous && target.cfg?.id === chosen.id && sameRetainedTarget(previous.cfg, chosen) && previous.schema === schema) return previous;
    if (previous && !(await confirm('Change the target for this query tab?', 'Change Target',
      'This closes the tab’s SQL session and rolls back any uncommitted work.'))) return;
    if (doc.isClosed || job.stopped) return;
    verifyVersion?.();
    const token = randomUUID();
    if (queryBindings.get(bindingUri) !== binding) throw new Error('The saved query target changed. Choose the query target again.');
    const chosenScan = markerScan(doc, chosen.engine, true);
    const previousDialect = previous?.cfg.engine ?? bindingProfile(binding)?.engine;
    const previousScan = (previous || binding) && previousDialect !== chosen.engine ? markerScan(doc, previousDialect, true) : chosenScan;
    if (chosenScan.ambiguous || previousScan.ambiguous || !sameQueryMarkers(chosenScan.markers, previousScan.markers)) {
      throw new Error('Could not safely mark this SQL document while a quote or comment is unfinished or dialect-ambiguous.');
    }
    const [first, ...rest] = chosenScan.markers;
    // Marker-only copies have no binding yet. A saved binding has its own recovery state.
    const ended = !binding && chosenScan.markers.some(({ token }) =>
      token && (endedSessions.has(token) || usedStore?.hasUnreadableSession('tokens', token)));
    if (ended) {
      const version = doc.version;
      await recordUsed(usedTokens, token, true);
      if (doc.isClosed || job.stopped) return;
      if (doc.version !== version) throw new Error('The SQL document changed. Choose the target again.');
    }
    const edit = new vscode.WorkspaceEdit();
    if (first) {
      const range = (m: QueryMarker) => new vscode.Range(doc.positionAt(m.start), doc.positionAt(m.end));
      edit.replace(doc.uri, range(first), queryMarker(token));
      for (const marker of rest) edit.delete(doc.uri, range(marker));
    } else {
      const insertion = markerInsertion(doc.getText().length, token, chosenScan.canAppend && previousScan.canAppend);
      edit.insert(doc.uri, doc.positionAt(insertion.offset), insertion.text);
    }
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error('Could not mark this SQL document as a bound query.');
    if (ended) endedSessions.add(token);
    const locallyLost = ended || (binding && closedQuerySessions.get(bindingUri) === binding.token) ||
      (previous && conns.hasLostSession(previous));
    if (previous) await closeQueryDocument(previous);
    if (doc.isClosed) return;
    const cfg = savedTarget(chosen);
    if (!cfg) throw new Error('The selected connection changed. Choose the query target again.');
    const scope = { cfg, schema, document: doc, token, bindingUri };
    recordQueryBinding(scope, binding, bindingLoss(bindingUri, binding) ?? (locallyLost ? true : undefined));
    if (!binding && !previous && !first && usedStore?.conservativeRecovery) reviewedSessions.add(recoveryKey(cfg, scope));
    closedQuerySessions.delete(bindingUri);
    queryScopes.set(doc, scope);
    targetChanged();
    if (binding) usedStore?.forgetBinding(binding.token, bindingUri);
    return scope;
  }

  function beginQuerySave(doc: vscode.TextDocument) {
    if (pendingQuerySaves.has(doc)) throw new Error('This SQL document is already being saved.');
    const source = doc.uri.toString();
    const scope = queryScopes.get(doc);
    const suggested = querySaveTargets.get(doc);
    const binding = queryBindings.get(source);
    const dialect = scope?.cfg.engine ?? bindingProfile(binding)?.engine;
    const sourceMarkers = markerScan(doc, dialect, true);
    const markers = sourceMarkers.markers;
    const verified = !sourceMarkers.ambiguous && binding && (!scope || scope.binding === binding) &&
      (markers.length === 1 && binding.token === markers[0].token || !markers.length && binding.token === scope?.token);
    pendingQuerySaves.set(doc, verified ? binding.token : undefined);
    const finish = async (uri?: vscode.Uri) => {
      try {
        if (!binding || !verified || !uri || uri.toString() === source || !uri.path.toLowerCase().endsWith('.sql')) return;
        const target = await vscode.workspace.openTextDocument(uri);
        const saved = markerScan(target, dialect);
        if (saved.ambiguous || saved.markers.length !== 1 || saved.markers[0].token !== binding.token) return;
        const key = uri.toString();
        const savedBinding = queryBindings.get(source);
        const destinationBinding = queryBindings.get(key);
        const destinationScope = queryScopes.get(target);
        const replacing = doc.isClosed || key === suggested?.toString();
        const used = !!scope && conns.hasQuerySession(scope);
        if (savedBinding !== binding) throw new Error('The saved source target changed during Save Query As. Choose the query target again.');
        const lost = !!(bindingLoss(source, binding) || bindingLoss(key, destinationBinding) ||
          closedQuerySessions.get(source) === binding.token || closedQuerySessions.get(key) === binding.token ||
          (scope && conns.hasLostSession(scope)));
        const move = replacing && !lost && scope?.binding === binding && queryScopes.get(doc) === scope &&
          !!savedTarget(scope.cfg) && !target.isClosed && !destinationScope;
        const next = destinationScope ? destinationBinding :
          writeBinding(key, destinationBinding, lost || (used && !move) ? { ...binding, sessionLost: 'saveAs' } : binding);
        const retireSource = !destinationScope && ((doc.isUntitled && doc.isClosed) || key === suggested?.toString());
        if (retireSource) writeBinding(source, binding, undefined);
        else if (move && used) writeBinding(source, binding, { ...binding, sessionLost: 'saveAs' });
        if (move) {
          queryScopes.delete(doc);
          scope.document = target;
          scope.bindingUri = key;
          scope.binding = next;
          queryScopes.set(target, scope);
        }
        targetChanged();
        if (retireSource) usedStore?.forgetBinding(binding.token, source);
        if (!destinationScope && destinationBinding && destinationBinding.token !== binding.token) {
          usedStore?.forgetBinding(destinationBinding.token, key);
        }
      } finally {
        pendingQuerySaves.delete(doc);
        if (doc.isClosed && scope && queryScopes.get(doc) === scope) await closeQueryDocument(scope);
      }
    };
    let expected;
    if (suggested && verified && binding) {
      let text = doc.getText().replace(/\r\n/g, '\n');
      if (!markers.length) {
        const insertion = markerInsertion(text.length, binding.token, sourceMarkers.canAppend);
        text = text.slice(0, insertion.offset) + insertion.text + text.slice(insertion.offset);
      }
      expected = { uri: suggested, text };
    }
    return { expected, finish };
  }

  async function openQuery(cfg: ConnConfig, schema: string, preview?: Omit<TablePreview, 'rowLimit'>) {
    requireBoundPostgresSchema(conns.currentProfile(cfg));
    const database = cfg.engine === 'postgres' ? cfg.database || cfg.user : schema;
    const target = cfg.engine === 'postgres' ? `${database} · ${schema}` : database;
    const name = `${cfg.name} · ${target}`.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_');
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(homedir());
    for (let i = 1; ; i++) {
      const file = vscode.Uri.joinPath(folder, `${name}${i === 1 ? '' : ` (${i})`}.sql`);
      const uri = file.with({ scheme: 'untitled' });
      const key = uri.toString();
      if (openingQueries.has(key) || vscode.workspace.textDocuments.some(doc => doc.uri.toString() === key)) continue;
      openingQueries.add(key);
      try {
        try {
          await vscode.workspace.fs.stat(file);
          continue;
        } catch (e) {
          if (!(e instanceof vscode.FileSystemError) || e.code !== 'FileNotFound') throw e;
        }
        let doc = await vscode.workspace.openTextDocument(uri);
        if (doc.getText()) continue; // A backup may hold an older query under this untitled name.
        if (doc.languageId !== 'sql') doc = await vscode.languages.setTextDocumentLanguage(doc, 'sql');
        const scope: EditorQueryScope = { cfg, schema, document: doc, token: randomUUID(), bindingUri: doc.uri.toString() };
        const edit = new vscode.WorkspaceEdit();
        edit.insert(doc.uri, new vscode.Position(0, 0), `${preview ? `${preview.statement};\n` : ''}\n${queryMarker(scope.token)}\n`);
        if (!(await vscode.workspace.applyEdit(edit))) throw new Error('Could not initialize the query editor.');
        if (preview) scope.tablePreview = { ...preview, statement: preview.statement.replace(/\r\n/g, '\n'), rowLimit: 1000 };
        recordQueryBinding(scope, queryBindings.get(scope.bindingUri));
        if (usedStore?.conservativeRecovery) reviewedSessions.add(recoveryKey(conns.currentProfile(cfg), scope));
        queryScopes.set(doc, scope);
        querySaveTargets.set(doc, file);
        await vscode.commands.executeCommand('vscode.openWith', doc.uri, queryEditorId, { preview: false });
        return doc;
      } finally {
        openingQueries.delete(key);
      }
    }
  }

  function sessionSchema(cfg: ConnConfig, scope?: QueryScope) {
    return scope ? (scope.sessionSchema ? scope.sessionSchema.name : scope.schema) : conns.defaults.get(cfg.id);
  }

  function rememberSchema(cfg: ConnConfig, scope: EditorQueryScope | undefined, schema: string | undefined, durable = true) {
    if (!scope) conns.recordSchema(cfg, schema);
    else if (!scope.document.isClosed && queryScopes.get(scope.document) === scope) {
      const previous = sessionSchema(cfg, scope);
      scope.sessionSchema = { name: schema };
      if (previous !== schema) targetChanged();
      if (durable && !postgresAffinityRequired(conns.currentProfile(cfg)) && scope.schema !== schema) {
        scope.binding = writeBinding(scope.bindingUri, scope.binding, { ...scope.binding!, schema });
        scope.schema = schema;
      }
    }
  }

  /** Only a disclosed development check can read MySQL's database on the SQL session itself. */
  async function effectiveSchema(job: Execution, cfg: ConnConfig, driver: Driver, sensitive?: boolean, confirming = false) {
    if (cfg.engine === 'postgres') return databaseAction(cfg, withRunningDriver(job, cfg, driver, () => driver.currentSchema()),
      'Could not verify the current PostgreSQL schema. Check the connection before trying again.', job.stop.signal, sensitive);
    if (!driver.schemaForConfirmation) throw new ConnectionActionError('The driver cannot verify the current database.');
    return catalogRequest(cfg, metadata => driver.schemaForConfirmation!(metadata), job.stop.signal, sensitive).catch(error => {
      if (!confirming || cfg.production !== false || !(error instanceof MySqlSessionUnavailableError)) throw error;
      job.stop.signal.throwIfAborted();
      checkExecutionProfile(cfg);
      // Never skip a later independent check. A conflicting identity must still stop the run.
      job.mysqlSchemaOnSession = true;
      return databaseAction(cfg, withRunningDriver(job, cfg, driver, () => driver.currentSchema()),
        'Could not read the current database on the SQL session. Check the connection before trying again.', job.stop.signal, sensitive);
    });
  }

  async function approveAfterRollback(driver: Driver) {
    const notice = transactionRollbackNotice(driver);
    if (!notice) return true;
    if (!(await confirm('Review the open transaction before proceeding.', 'Acknowledge Rollback', notice))) return false;
    acknowledgeRollback(driver);
    return true;
  }

  function readTransactionStatus(job: Execution, cfg: ConnConfig, d: Driver, sensitive?: boolean) {
    return databaseAction(cfg, withRunningDriver(job, cfg, d, () => d.transactionStatus()),
      'Could not verify the transaction status. Check the SQL session before trying again.', job.stop.signal, sensitive);
  }

  function checkBoundAffinity(job: Execution, cfg: ConnConfig, d: Driver, scope?: EditorQueryScope, sql?: string) {
    if (!scope || !postgresAffinityRequired(cfg)) return;
    if (!sql || !canRollbackPostgresSession(sql)) requireBoundPostgresSchema(cfg);
    return readTransactionStatus(job, cfg, d).then(status => { if (status === 'idle') requireBoundPostgresSchema(cfg); });
  }

  async function approveStatement(job: Execution, cfg: ConnConfig, d: Driver, scope: EditorQueryScope | undefined, sql: string,
    rerun = false, ownerDocument?: vscode.TextDocument, sensitive?: boolean): Promise<StatementApproval | undefined> {
    await conns.assertCurrentSession(cfg, d, scope);
    const profile = checkExecutionProfile(cfg);
    const productionAtStart = cfg.production !== false || profile.production !== false;
    job.stop.signal.throwIfAborted();
    requirePostgresUserStatement(profile, sql);
    requireMySqlUserStatement(profile, sql);
    const recovery = mysqlRecoveryStatement(sql, cfg.engine);
    const requiresReview = requiresProductionConfirmation(sql, cfg.engine);
    const inspection = cfg.engine !== 'postgres' && !requiresReview;
    const risk = highRiskReason(sql, cfg.engine);
    const needsConfirmation = profile.production ? requiresReview : !!risk || rerun && !readsOnly(sql, cfg.engine);
    let previous: ReturnType<typeof pendingPartialWrite>;
    let partialCheckFailed = false;
    if (!recovery && (!inspection || transactionRollbackNotice(d))) {
      try { previous = pendingPartialWrite(profile); }
      catch (error) {
        if (!inspection) throw error;
        partialCheckFailed = true;
      }
    }
    if (!recovery && !(inspection && (previous || partialCheckFailed)) && !await approveAfterRollback(d)) return;
    await conns.assertCurrentSession(cfg, d, scope);
    checkExecutionProfile(cfg);
    if (!recovery && !inspection && previous && !await reviewPartialWrite(profile, previous)) return;
    await checkBoundAffinity(job, profile, d, scope, sql);
    const closesOnStop = !!profile.production && cfg.engine !== 'postgres' && !hasMySqlCancellationRoute(profile);
    if (closesOnStop && mysqlAutocommitWrite(sql, cfg.engine)) {
      // Only ask the server when an earlier error left the state unknown: the check replaces ROW_COUNT() and warnings.
      const state = d.transactionState ?? 'unknown';
      if (state === 'idle' || state === 'unknown' && await readTransactionStatus(job, cfg, d, sensitive) === 'idle') {
        throw new ConnectionActionError(transactionRequired);
      }
    }
    if (!needsConfirmation) return { profile, productionAtStart };
    const sessionSetting = cfg.engine === 'postgres' && requiresPostgresSessionAffinity(sql);
    // A query before SET TRANSACTION can establish a snapshot. An aborted transaction only accepts recovery commands.
    const control = cfg.engine === 'postgres' ? isTransactionControl(sql, cfg.engine) : recovery === 'rollback';
    const readTarget = async (first = false) => {
      const profile = checkExecutionProfile(cfg);
      requirePostgresUserStatement(profile, sql);
      if (control) {
        const database = hasPostgresSessionAffinity(profile) ? postgresSessions.get(d)?.database : undefined;
        const owner = !scope && transactionOwnerText(d, ownerDocument);
        return { profile, database, identity: JSON.stringify({ affinity: hasPostgresSessionAffinity(profile), database }),
          label: targetLabel(profile, undefined, 'transaction', database, d.mysqlAccount ?? {}) + (owner ? `\n${owner}` : '') };
      }
      if (cfg.engine === 'postgres') {
        const status = await readTransactionStatus(job, cfg, d, sensitive);
        if (status === 'failed') throw new Error('The PostgreSQL transaction has failed. Roll it back before running this statement.');
        // A session resetting its encoding cannot safely return text from the usual target probe.
        if (d.postgresNeedsUtf8 && postgresEncodingCommand(sql) === 'restore') {
          const database = hasPostgresSessionAffinity(profile) ? postgresSessions.get(d)?.database : undefined;
          return { profile, database, identity: JSON.stringify({ affinity: hasPostgresSessionAffinity(profile), database }),
            label: targetLabel(profile, undefined, 'session', database, {}) };
        }
        // In repeatable read or serializable, a probe query would fix the snapshot before the user's LOCK or SET LOCAL; SHOW does not.
        if (status === 'active' && !await databaseAction(cfg, withRunningDriver(job, cfg, d, () => currentCatalogSnapshot(d)),
          targetCheckFailure, job.stop.signal, sensitive)) {
          const current = checkExecutionProfile(cfg);
          const database = hasPostgresSessionAffinity(current) ? postgresSessions.get(d)?.database : undefined;
          const owner = !scope && transactionOwnerText(d, ownerDocument);
          return { profile: current, database, identity: JSON.stringify({ affinity: hasPostgresSessionAffinity(current), database }),
            label: targetLabel(current, undefined, sessionSetting ? 'session' : 'transaction', database, {}) + (owner ? `\n${owner}` : '') };
        }
        const target = await databaseAction(cfg, withRunningDriver(job, cfg, d, () => observedPostgresSession(profile, d)),
          targetCheckFailure, job.stop.signal, sensitive);
        const affine = hasPostgresSessionAffinity(profile);
        const pinned = affine || status === 'active';
        await rememberSchema(cfg, scope, target.schema, false);
        const lookupOrder = target.lookupOrder.map(name => displayName(d.quoteId(name))).join(', ');
        const current = checkExecutionProfile(cfg);
        requirePostgresUserStatement(current, sql);
        const database = pinned ? target.database : undefined;
        const owner = status === 'active' && !scope ? `\n${transactionOwnerText(d, ownerDocument)}` : '';
        return { profile: current, database, identity: JSON.stringify({ ...target, backend: pinned ? target.backend : undefined, affinity: hasPostgresSessionAffinity(current) }),
          label: targetLabel(current, target.schema, 'statement', database, target) + '\nSearch path · ' + lookupOrder + owner };
      }
      // Disclosure covers this statement (including its refresh probe), not later statements in a batch.
      if (first && !rerun) job.mysqlSchemaOnSession = false;
      const schema = await effectiveSchema(job, cfg, d, sensitive, first || job.mysqlSchemaOnSession);
      await rememberSchema(cfg, scope, schema);
      const current = checkExecutionProfile(cfg);
      const owner = !scope && (transactionEnd(sql, cfg.engine) || sharedTransactionOwners.has(d))
        ? `\n${transactionOwnerText(d, ownerDocument)}` : '';
      return { profile: current, identity: schema, label: targetLabel(current, schema, 'statement', undefined, d.mysqlAccount ?? {}) + owner, onSession: job.mysqlSchemaOnSession };
    };
    const { label, database, identity, profile: approved, onSession } = await readTarget(true).catch(error => {
      if (error instanceof PostgresEncodingError) throw new PostgresEncodingError(encodingPreflightFailure);
      throw error;
    });
    checkExecutionProfile(cfg);
    const question = approved.production ? 'Run this statement on production?' : rerun ? 'Rerun this statement? It can change data.' : 'Run this statement?';
    const implicitCommit = approved.production && mayImplicitlyCommit(sql, cfg.engine);
    const unprotected = closesOnStop && !isTransactionControl(sql, cfg.engine) && (implicitCommit || partialEffectsStatement(sql));
    const detail = (risk ? risk + '\n\n' : '') + (implicitCommit ? implicitCommitWarning + '\n\n' : '') + (unprotected ? closeOnStopWarning + '\n\n' : '') +
      (sessionSetting ? 'This changes backend session state and can affect subsequent transactions.\n\n' : '') +
      (onSession ? mysqlSchemaOnSessionNotice + '\n\n' : '') + displaySql(sql);
    if (!(await confirm(question + '\n' + label, rerun ? 'Rerun' : 'Run', detail))) return;
    await conns.assertCurrentSession(cfg, d, scope);
    checkExecutionProfile(cfg);
    return { profile: approved, database, implicitCommit, productionAtStart, verify: async () => {
      const rechecked = await readTarget();
      if (label !== rechecked.label || identity !== rechecked.identity) throw new ConnectionActionError('The database target changed during confirmation. Review the statement and run it again.');
    } };
  }

  async function toLive(job: Execution, cfg: ConnConfig, driver: Driver, sql: string, r: Result, title: string,
    scope: EditorQueryScope | undefined, tablePreview?: TablePreview, database?: string): Promise<Live> {
    const relation = tablePreview?.relation ?? editableRelation(sql, cfg.engine);
    const owned = ownsResultSession(cfg, driver, scope);
    const affinityRequired = postgresAffinityRequired(savedProfile(cfg));
    let t = !owned ? resultSessionEnded
      : mysqlProductionAccess(cfg) === 'read' ? mysqlReadOnlyMessage
      : !relation || tablePreview?.view ? 'Read only: grid edits require a simple SELECT from one table.'
      : affinityRequired ? `Read only: ${postgresIsolationRequired}`
      : cfg.engine === 'postgres' && !r.postgresTable ? 'Read only: could not verify an ordinary PostgreSQL table on the original session.'
      : await withMetadata(job, cfg, m => editTarget(m, r.raw, mysqlGridProofRequired(conns.currentProfile(cfg)), r.mysqlTable, r.postgresTable,
        r.mysqlTimestampOffset)).catch(errText);
    const binary = binaryColumns(cfg.engine, r.raw);
    let observedSchema = affinityRequired ? undefined : sessionSchema(cfg, scope);
    let source: ResultSource | undefined = tablePreview?.view ? { ...tablePreview.relation, view: true } : undefined;
    if (cfg.engine === 'postgres' && !source) {
      const oids = new Set(r.raw.map(field => (field as { tableID?: number }).tableID).filter(Boolean));
      const resolved = typeof t !== 'string' ? t : owned && oids.size === 1 && !affinityRequired
        ? await withMetadata(job, cfg, m => m.source(r.raw)).catch(() => undefined) : undefined;
      source = resolved ?? (oids.size > 1 ? 'multiple' : 'unknown');
    }
    if (owned && cfg.engine === 'postgres' && relation && !relation.schema && !affinityRequired && !observedSchema) {
      observedSchema = await withRunningDriver(job, cfg, driver, () => driver.currentSchema()).catch(() => undefined);
    }
    if (typeof t !== 'string' && relation &&
      (relation.table !== t.table || (relation.schema ?? observedSchema) !== t.schema)) {
      t = 'Read only: the selected relation does not match the underlying table. Select the table by its qualified name to edit it.';
    }
    const resultSchema = typeof t === 'string' ? relation?.schema ?? observedSchema : t.schema;
    return {
      cfg, driver, sql, scope, production: cfg.production !== false, sessionSchema: observedSchema, resultSchema, tablePreview, source, database, rows: r.rows,
      retainedBytes: r.retainedBytes ?? 0, target: typeof t === 'string' ? undefined : t,
      grid: {
        id: ++gridIds, title, targetLabel: resultLabel(savedProfile(cfg), resultSchema, source, database), fields: r.fields, rows: r.rows.map(row => row.map(show)),
        readOnly: typeof t === 'string' ? t : undefined,
        deleteDisabled: typeof t !== 'string' && !t.canDelete ? incompleteDeleteProjection : undefined,
        truncation: r.byteLimitReached ? 'Batch data limit reached' : r.wireLimitReached ? 'Row over the 16 MiB wire limit'
          : r.truncated ? 'Row limit reached' : undefined,
        roCols: r.fields.map((_, c) => binary[c] || r.rows.some(row => Buffer.isBuffer(row[c]))),
      },
    };
  }

  async function run(currentOnly: boolean, ed: vscode.TextEditor) {
    const { document, selection } = ed;
    await runText(currentOnly, document, {
      text: document.getText(), version: document.version, start: document.offsetAt(selection.start),
      end: document.offsetAt(selection.end), cursor: document.offsetAt(selection.active),
    });
  }

  function stop() {
    const job = execution;
    if (!job) return;
    job.stop.abort(new Error('Stopped.'));
    const operation = job.operation;
    if (!operation) return;
    const { driver, cfg, auxiliary } = operation;
    if (auxiliary) {
      driver.abort();
      return;
    }
    if (!operation.cancel) {
      // KILL QUERY acknowledges a request. The original query might still be waiting
      // for a response after that acknowledgement or a network interruption.
      if (driver.mysqlQueryTimeoutMs) operation.cancelDeadline = setTimeout(() => {
        if (job.operation !== operation || driver.busy === false) return;
        driver.abort();
        void vscode.window.showWarningMessage('The server did not finish cancelling within 10 seconds. Closed this session. Verify the outcome before retrying.');
      }, 10_000);
      operation.cancel = driver.cancel(() => conns.fresh(cfg)).then(outcome => {
        if (outcome === 'disconnected') void vscode.window.showWarningMessage(
          'Closed the query’s SQL session. The server may still finish the statement. Check what committed before running it again.');
      });
      return operation.cancel;
    }
    // A second Stop closes the connection: a cancel request cannot reach a query whose connection died silently.
    if (driver.busy !== false) {
      driver.abort();
      void vscode.window.showWarningMessage('Closed the connection because the query did not stop. The server may still finish the statement. Check before running it again.');
    }
    return operation.cancel;
  }

  async function withExecution(action: (job: Execution) => Promise<void>) {
    if (execution) return void vscode.window.showWarningMessage('A query is already in progress.');
    const job: Execution = { stop: new AbortController(), get stopped() { return this.stop.signal.aborted; } };
    execution = job;
    queryEditor.setRunning(true);
    void vscode.commands.executeCommand('setContext', 'dbClient.executing', true);
    try {
      const busyDirty = await results.setBusy(true);
      if (busyDirty !== undefined) dirty = busyDirty;
      if (!job.stopped) await action(job);
    } catch (error) {
      if (error !== job.stop.signal.reason) throw error;
    } finally {
      results.setBusy(false);
      execution = undefined;
      queryEditor.setRunning(false);
      void vscode.commands.executeCommand('setContext', 'dbClient.executing', false);
      paint();
    }
  }

  async function withRunningDriver<T>(job: Execution, cfg: ConnConfig, driver: Driver, action: () => Promise<T>, auxiliary = false): Promise<T> {
    job.stop.signal.throwIfAborted();
    const previous = job.operation;
    const operation: RunningOperation = { driver, cfg, auxiliary };
    job.operation = operation;
    try {
      return await action();
    } finally {
      clearTimeout(operation.cancelDeadline);
      job.operation = previous;
      await operation.cancel?.catch(() => {});
    }
  }

  async function withMetadata<T>(job: Execution, cfg: ConnConfig, action: (driver: Driver) => Promise<T>): Promise<T> {
    return catalogRequest(cfg, action, job.stop.signal);
  }

  async function queryRows(job: Execution, approval: StatementApproval, d: Driver, sql: string, maxRows: number, maxBytes: number,
    scope: EditorQueryScope | undefined, tablePreview?: TablePreview, onFetch?: () => void, verifyDocument?: () => void): Promise<Result> {
    const { profile: cfg, database } = approval;
    const verifyInputs = () => {
      verifyDocument?.();
      if (tablePreview && tablePreview.rowLimit !== maxRows) throw new Error('The result limit changed. Run the query again to use the new limit.');
    };
    verifyInputs();
    const relation = !tablePreview?.view && (tablePreview?.relation ?? editableRelation(sql, cfg.engine));
    const mysqlRelation = mysqlProductionAccess(cfg) !== 'read' && d.pinResultTable && readsOnly(sql, cfg.engine) && relation;
    const schema = mysqlRelation && (mysqlRelation.schema ?? (scope ? sessionSchema(cfg, scope) : conns.defaults.get(cfg.id) ?? cfg.database));
    const table = mysqlRelation && schema ? { schema, table: mysqlRelation.table } : undefined;
    const capturePostgres = d.postgresTableSnapshot && relation
      ? () => withRunningDriver(job, cfg, d, () => d.postgresTableSnapshot!(relation, hasPostgresSessionAffinity(conns.currentProfile(cfg)))) : undefined;
    let guard: Driver | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let guardAlive = true;
    let physical: Awaited<ReturnType<NonNullable<Driver['pinResultTable']>>>;
    let pinned: Promise<boolean> | undefined;
    try {
      if (table && d.pinResultTable && canIdentifyMySqlTable(table)) {
        try {
          guard = await conns.fresh(cfg, () => { guardAlive = false; }, job.stop.signal);
          // A queued DDL can block the SELECT behind this lock. Release the pin promptly and keep the result read-only.
          timer = setTimeout(() => {
            guardAlive = false;
            guard?.abort();
          }, 2_000);
          physical = await withRunningDriver(job, cfg, guard, () => d.pinResultTable!(guard!, table, prepare => conns.runInSession(cfg, d, scope, async () => {
            if (!guardAlive || job.stopped) throw new Error('Stopped before verifying table metadata.');
            verifyInputs();
            try { await withRunningDriver(job, cfg, d, prepare); }
            catch (error) {
              const notice = recordStatementRollback(d, error);
              if (notice) {
                const timeout = error as { code?: string; errno?: number };
                throw new UserTransactionRolledBackError(error, timeout.code === 'ER_LOCK_WAIT_TIMEOUT' || timeout.errno === 1205);
              }
              throw error;
            }
          })), true);
        } catch (error) {
          if (error instanceof UserTransactionRolledBackError) throw error;
          physical = undefined;
        }
        if (!physical) {
          clearTimeout(timer);
          await guard?.close().catch(() => {});
          guard = undefined;
        }
        await conns.assertCurrentSession(cfg, d, scope);
      }
      const pin = physical && guard;
      // The SELECT holds its own metadata lock from opening the table until it ends, so the guard need only reach that point.
      const releaseGuard = pin ? () => {
        // The guard might have lost its server transaction before the driver receives an error.
        pinned ??= queryCommand(pin, 'DO 0').then(r => guardAlive && r.serverStatus !== undefined && !!(r.serverStatus & 1), () => false)
          .finally(() => { clearTimeout(timer); return pin.close().catch(() => {}); });
      } : undefined;
      const result = await conns.runInSession(cfg, d, scope, async () => {
        job.stop.signal.throwIfAborted();
        const current = checkExecutionProfile(cfg);
        requirePostgresUserStatement(current, sql);
        const affinity = checkBoundAffinity(job, current, d, scope, sql);
        if (affinity) await affinity;
        const before = await capturePostgres?.().catch(() => undefined);
        if (d.verifySessionCharset && /[^\x00-\x7f]/.test(sql)) {
          await withMetadata(job, cfg, metadata => d.verifySessionCharset!(metadata));
          await conns.assertCurrentSession(cfg, d, scope);
        }
        if (approval.verify) await approval.verify();
        if (affinity || approval.verify || capturePostgres) await conns.assertCurrentSession(cfg, d, scope);
        if (job.stopped || scope?.document.isClosed) throw new Error('Stopped before running the statement.');
        verifyInputs();
        const latest = checkExecutionProfile(cfg);
        requirePostgresUserStatement(latest, sql);
        requireMySqlUserStatement(latest, sql);
        if (cfg.engine !== 'postgres' && requiresProductionConfirmation(sql, cfg.engine) && !mysqlRecoveryStatement(sql, cfg.engine)) requirePartialWriteReviewed(latest);
        // Read before dispatch: an ERR packet leaves these status flags as they were.
        const routine = partialEffectsStatement(sql) && d.inTransaction;
        const result = await withRunningDriver(job, cfg, d, async () => {
          // Only time dispatched user SQL. Never consume this budget in a confirmation or let
          // a late timer cancel the next statement on a shared connection.
          const deadline = d.mysqlQueryTimeoutMs && setTimeout(() => {
            if (execution !== job || job.stopped || job.operation?.driver !== d) return;
            void vscode.window.showWarningMessage('The production statement timed out. Requesting Stop. Check the outcome before retrying.');
            void stop()?.catch(() => {});
          }, d.mysqlQueryTimeoutMs);
          try {
            return await d.query(sql, undefined, onFetch, maxRows || undefined, true, maxBytes, releaseGuard, () => conns.fresh(cfg, undefined, job.stop.signal));
          } finally {
            clearTimeout(deadline);
            columnCache = new Map();
          }
        })
          .catch(error => {
            if (error instanceof PostgresEncodingError) {
              throw new StatementDispatchError(errText(error), error, { encoding: error.statementCompleted ? 'result-discarded' : 'not-sent' });
            }
            const notice = recordStatementRollback(d, error) ?? (routine ? recordRoutineRollback(d, error) : undefined);
            const timeout = error as { code?: string; errno?: number } | undefined;
            const lockWaitTimeout = cfg.engine !== 'postgres' && (timeout?.code === 'ER_LOCK_WAIT_TIMEOUT' || timeout?.errno === 1205);
            const rollbackNotice = notice ?? (lockWaitTimeout ? 'The lock wait timed out. Earlier uncommitted work may still be pending. Check the transaction before proceeding.' : undefined);
            const outcomeUnknown = statementCompletionUnknown(error) || !rollbackNotice && !serverError(error);
            const partialEffectsPossible = partialEffectsStatement(sql) ? 'routine'
              : mayWriteNontransactionally(sql, cfg.engine) ? 'dml' : undefined;
            const notices: HistoryNotices = { implicitCommit: approval.implicitCommit, rollbackNotice, partialEffectsPossible, outcomeUnknown };
            const details: string[] = [];
            if (approval.implicitCommit) details.push(implicitCommitHistory);
            if (rollbackNotice) details.push(rollbackNotice);
            // The same error ends a metadata-lock wait, which SQL Workbench caps, and a row-lock wait.
            // shortcut: quotes the current setting, not the value this session opened with or a later SET SESSION, record it per session if those diverge in practice.
            if (lockWaitTimeout && lockWaitSeconds()) details.push(`SQL Workbench limits metadata-lock waits (DDL, LOCK TABLES) to at most ${lockWaitSeconds()} seconds; ` +
              'row-lock waits follow innodb_lock_wait_timeout. To wait longer, run SET SESSION lock_wait_timeout first or change dbClient.lockWaitTimeout.');
            if (partialEffectsPossible) details.push(partialEffectsHistory(partialEffectsPossible));
            if (outcomeUnknown) {
              const message = `The SQL statement outcome is unknown on ${targetLabel(cfg, undefined, 'database', database)}. Check what committed before running it again.`;
              conns.recordUnknownOutcome(cfg, message, scope);
              details.push(message);
            }
            // Routines and compound blocks keep their earlier statements' effects too. PostgreSQL has no review (pendingPartialWrite).
            if (partialEffectsPossible && cfg.engine !== 'postgres' && (approval.productionAtStart || privateHistory(cfg))) {
              const key = endpointTarget(cfg);
              const current = { ...partialWrites.get(key), target: targetLabel({ ...cfg, production: true }, sessionSchema(cfg, scope), 'statement', undefined, d.mysqlAccount ?? {}) };
              partialWrites.set(key, current);
              try { partialWriteStore.record(cfg); }
              catch {
                current.unsaved = true;
                notices.partialEffectsNotSaved = true;
                details.push(partialEffectsStorageFailure);
              }
            }
            if (details.length) throw new StatementDispatchError([...details, errText(error)].join(' · '), error, notices);
            throw error;
          });
        if (routine) recordRoutineRollback(d);
        if (cfg.engine !== 'postgres' && mysqlProductionAccess(cfg) !== 'read' && relation && readsOnly(sql, cfg.engine) &&
            !result.warnings && mysqlTimestampProjected(result.raw)) {
          // Read the offset before releasing this SQL session so the editable rows and their comparison use the same offset.
          result.mysqlTimestampOffset = await withRunningDriver(job, cfg, d, () => readMySqlTimestampOffset(d)).catch(() => undefined);
        }
        if (before && (!database || database === before.database) && !job.stopped && !scope?.document.isClosed && result.raw.length &&
          result.raw.every(field => (field as { tableID?: number }).tableID === before.oid)) {
          const after = await capturePostgres?.().catch(() => undefined);
          if (after && before.oid === after.oid && before.version === after.version && before.database === after.database && before.backend === after.backend) {
            result.postgresTable = before;
          }
        }
        return result;
      });
      if (table && physical && await pinned && !job.stopped) result.mysqlTable = { ...table, ...physical };
      return result;
    } finally {
      clearTimeout(timer);
      await guard?.close().catch(() => {});
    }
  }

  async function runStatement(job: Execution, approval: StatementApproval, d: Driver, sql: string, title: string, scope: EditorQueryScope | undefined,
    rowLimit: number, maxBytes: number, tablePreview?: TablePreview, verifyDocument?: () => void, historySensitive?: boolean) {
    const t0 = performance.now();
    let firstRowAt: number | undefined;
    let finishedAt: number | undefined;
    let set: Live | undefined;
    let message: string;
    let notices: HistoryNotices | undefined;
    let ok = true;
    let completed = false;
    let rolledBackAtCommit = false;
    const { profile: cfg, database } = approval;
    try {
      const r = await queryRows(job, approval, d, sql, rowLimit, maxBytes, scope, tablePreview, () => { firstRowAt = performance.now(); }, verifyDocument);
      completed = true;
      finishedAt = performance.now();
      if (r.fields.length) {
        const reason = r.byteLimitReached ? `batch data limit ${resultBudgetLabel}`
          : r.wireLimitReached ? 'a row exceeded the 16 MiB wire limit; select large columns with a length cap, such as LEFT(column, 1000000)'
          : `row limit ${rowLimit}`;
        message = `${r.rows.length} row(s) returned${r.truncated ? `; later rows were discarded (${reason})` : ''}`;
        if (r.drained) message += ' · The server still sent every row. Add LIMIT to stop the read on the server.';
        if (r.command && r.command !== 'SELECT') message = `${r.command} · ${message}`;
        try { set = await toLive(job, cfg, d, sql, r, title, scope, tablePreview, database ?? r.postgresTable?.database); }
        catch (e) { message += ` · Could not display the result grid: ${errText(e)}`; }
      } else if (r.byteLimitReached) {
        message = `Result discarded (batch data limit ${resultBudgetLabel})`;
      } else {
        message = commandMessage(r);
        // With CLIENT_FOUND_ROWS an unchanged duplicate counts 1, the same as an inserted row.
        if (cfg.engine !== 'postgres' && /\bon\s+duplicate\s+key\s+update\b/i.test(sql)) message += ' (1 per inserted or unchanged row, 2 per updated row)';
        rolledBackAtCommit = r.command === 'ROLLBACK' && commitsTransaction(sql, cfg.engine);
      }
      if (r.warnings) {
        notices = { warningCount: r.warnings };
        message += r.warning ? ` · Warning: ${r.warning}${r.warnings > 1 ? ` (and ${r.warnings - 1} more)` : ''}`
          : ` · ${r.warnings} ${r.warnings === 1 ? 'warning' : 'warnings'} · Run SHOW WARNINGS in the same SQL session for details.`;
      }
      if (r.affected !== undefined && !readsOnly(sql, cfg.engine) && !isTransactionControl(sql, cfg.engine)) {
        notices = { ...notices, affected: r.affected, changed: r.changed };
      }
    } catch (e) {
      ok = false;
      message = `Error: ${errText(e)}`;
      if (e instanceof StatementDispatchError) {
        notices = e.notices;
        completed = notices.encoding === 'result-discarded';
        if (notices.encoding) message = errText(e);
      } else if (e instanceof PostgresEncodingError) {
        message = encodingPreflightFailure;
        notices = { encoding: 'not-sent' };
      } else if (e instanceof ConnectionActionError) {
        message = `Not run: ${errText(e)}`;
        notices = { notRunGuidance: message };
      }
    }
    finishedAt ??= performance.now();
    const sets = ok && setsSession(sql, cfg.engine);
    if (!job.stopped && ok && cfg.engine === 'postgres' && !d.postgresNeedsUtf8 && (sets || !readsOnly(sql, cfg.engine)) &&
        await withRunningDriver(job, cfg, d, () => searchPathChanged(d)) && !sets) {
      try { await rememberSchema(cfg, scope, (await readTransactionStatus(job, cfg, d)) === 'idle' ? await effectiveSchema(job, cfg, d) : undefined, false); }
      catch { /* The retained profile may have been replaced. */ }
    }
    if (sets && !job.stopped && !d.postgresNeedsUtf8) {
      let durable = cfg.engine !== 'postgres';
      try {
        await conns.assertCurrentSession(cfg, d, scope);
        // Do not establish a snapshot immediately after SET in an open PostgreSQL transaction.
        durable ||= (await readTransactionStatus(job, cfg, d)) === 'idle';
        await rememberSchema(cfg, scope, durable && !postgresAffinityRequired(conns.currentProfile(cfg)) ? await effectiveSchema(job, cfg, d) : undefined, durable);
      } catch {
        try { await rememberSchema(cfg, scope, undefined, durable); } catch { /* The retained profile may have been replaced. */ }
      }
    }
    const durationMs = (firstRowAt ?? finishedAt) - t0;
    const fetchMs = firstRowAt === undefined ? undefined : finishedAt - firstRowAt;
    const production = approval.productionAtStart || privateHistory(cfg);
    if (set) {
      set.historySensitive = historySensitive;
      set.privateGrid = production;
    }
    if (rolledBackAtCommit) notices = { ...notices, rolledBack: true };
    results.addOutput(sql, message, durationMs, ok && !rolledBackAtCommit, fetchMs, historySensitive, notices, production);
    return { ok: ok && !rolledBackAtCommit, set, completed };
  }

  async function runText(currentOnly: boolean, doc: vscode.TextDocument, selection: QueryText) {
    const verifyVersion = () => {
      if (doc.isClosed || doc.version !== selection.version) throw new Error('The SQL document changed. Run the statement again from the current editor.');
    };
    const selected = !currentOnly && selection.start !== selection.end;
    const text = selected ? selection.text.slice(selection.start, selection.end) : selection.text;
    if (!text.trim()) return void vscode.window.showInformationMessage('Enter SQL to run a query.');

    // Pin the target before waiting for the results panel to finish reporting pending edits.
    const requested = queryTarget(doc).cfg;
    const start = requested && { ...requested };
    await withExecution(async job => {
      verifyVersion();
      const key = doc.uri.toString();
      const savedBinding = queryBindings.get(key);
      const openScope = queryScopes.get(doc);
      const { markers } = markerScan(doc, openScope?.cfg.engine ?? bindingProfile(savedBinding)?.engine);
      const markerToken = markers.length === 1 ? markers[0].token : undefined;
      if (pendingQuerySaves.has(doc) || (markerToken && [...pendingQuerySaves.values()].includes(markerToken))) {
        throw new Error('Wait for Save Query As to finish before running this query.');
      }
      const closedToken = closedQuerySessions.get(key);
      const closed = !!closedToken && (markerToken === undefined || closedToken === markerToken) &&
        (savedBinding === undefined || closedToken === savedBinding.token);
      if (closed) closedQuerySessions.delete(key);
      // A binding identifies one file's session. Token-level loss remains for marker-only copies,
      // which have no persisted binding to carry the warning across a rename or reload.
      const ended = closed || (!savedBinding && !!markerToken &&
        (endedSessions.delete(markerToken) || usedStore?.hasUnreadableSession('tokens', markerToken)));
      if (ended) {
        const endedToken = markerToken ?? closedToken!;
        await forgetUsedToken(endedToken).catch(() => {});
        usedStore?.acknowledgeToken(endedToken);
      }
      if (savedBinding && bindingLoss(key, savedBinding)) {
        const { sessionLost, ...acknowledged } = savedBinding;
        await forgetUsedToken(savedBinding.token).catch(() => {});
        let cleared = !sessionLost;
        if (sessionLost) {
          try {
            const next = writeBinding(key, savedBinding, acknowledged);
            if (openScope?.binding === savedBinding) openScope.binding = next;
            cleared = true;
          } catch { /* Keep requiring acknowledgement until the saved gate can be cleared. */ }
        }
        if (cleared) {
          usedStore?.acknowledgeToken(savedBinding.token, key);
          usedStore?.acknowledgeBinding(savedBinding.token, key);
        }
        throw new Error(sessionLost === 'saveAs'
          ? 'The previous SQL session did not carry over to this tab after Save Query As. Check the original session and what was committed before running again.'
          : 'The SQL session for this query ended when it was renamed or closed, or VS Code reloaded. Its transaction and session settings were lost. Check what was committed before running again.');
      }
      if (ended) throw new Error('The SQL session for this query ended when its tab closed, it was saved under a new name, or VS Code reloaded. Its transaction and session settings were lost. Check what was committed before running again.');
      const target = queryTarget(doc);
      if (queryBindings.get(key) !== savedBinding) throw new Error('The saved query target changed. Run the statement again to review it.');
      const { bound, schema, token } = target;
      let { cfg, scope } = target;
      if (start) {
        if (!cfg || cfg.id !== start.id || !sameRetainedTarget(start, cfg)) {
          throw new ConnectionActionError('The query target changed. Run the statement again from the current editor.');
        }
        checkExecutionProfile(start, cfg);
      }
      if (bound && (!cfg || (!scope && !schema))) {
        if (await chooseQueryTarget(job, doc, verifyVersion)) {
          void vscode.window.showInformationMessage(sqlStorage ? 'Query target saved. Run the statement again in the updated document.' :
            browserTargetNotice);
        }
        return;
      } else if (bound && cfg && token && !scope) {
        scope = { cfg, schema, document: doc, token, bindingUri: doc.uri.toString(), binding: target.binding };
        queryScopes.set(doc, scope);
        // A restored generated query saves to its own path, which openQuery recorded before the reload.
        if (doc.isUntitled && doc.uri.path.toLowerCase().endsWith('.sql') && !querySaveTargets.has(doc)) {
          querySaveTargets.set(doc, doc.uri.with({ scheme: vscode.workspace.workspaceFolders?.[0]?.uri.scheme ?? 'file' }));
        }
      } else if (!bound && !sqlStorage) {
        const reviewed = browserTargets.get(doc);
        if (!reviewed || !cfg || reviewed.id !== cfg.id || !sameRetainedTarget(reviewed, cfg)) {
          const chosen = await pickConnection();
          if (chosen) {
            verifyVersion();
            browserTargets.set(doc, chosen);
            void vscode.window.showInformationMessage(browserTargetNotice);
          }
          return;
        }
      } else if (!bound && !cfg) {
        cfg = await pickConnection();
      }
      if (!cfg) return;
      cfg = { ...cfg };
      const origin = cfg;
      if (selected && !isCompleteStatementSelection(selection.text, cfg.engine, selection.start, selection.end)) {
        throw new Error('Bracket identifier quoting can change where this statement ends. Select one complete statement and run the selection.');
      }
      const { statements: all, ambiguousAt } = splitForExecution(text, cfg.engine);
      // A whole-line selection ends at the start of the next line, so a selection is read from its first character, and
      // one that reaches into a second statement is refused.
      const ranged = selection.start < selection.end;
      const cursor = currentOnly && ranged
        ? selection.start + /^\s*/.exec(text.slice(selection.start, selection.end))![0].length : selection.cursor;
      const at = currentOnly ? statementAt(all, cursor, text, cfg.engine) : undefined;
      if (ambiguousAt !== undefined) {
        const boundary = all[ambiguousAt]?.codeStart ?? all[ambiguousAt - 1]?.next ?? 0;
        const uncertain = currentOnly ? (at ? all.indexOf(at) >= ambiguousAt : selection.cursor >= boundary) ||
          (ranged && selection.end > boundary) : !selected;
        if (uncertain) throw new Error('SQL string-escape settings or identifier quoting can change where this statement ends. Select one complete statement and run the selection.');
      }
      if (at && ranged && all.some(s => s !== at && s.codeStart < selection.end && selection.start < s.end)) {
        throw new Error('The selection covers more than one statement. Use Run Selection, or put the cursor in one statement.');
      }
      // Run All must decide the entire batch before opening a session. If the
      // splitter produced a piece after a compound program, dispatching the
      // first piece would partially run a script before refusing the fragment.
      // Only Run All and Run Selection read this. uncertainSplit holds for some statement exactly when it holds for one
      // whose predecessor is the block opener, so checking adjacent pairs lexes each statement once, not once per later one.
      const compoundUncertain = !currentOnly && all.some((_, index) => uncertainSplit(all.slice(index, index + 2), 1, cfg.engine));
      if (!currentOnly && !selected && compoundUncertain) {
        throw new Error(`Run All cannot tell where a stored program or compound block ends. Select the complete program and run the selection${cfg.engine === 'postgres' ? '' : ', or wrap the program in DELIMITER'}.`);
      }
      // Block keywords are counted, not parsed: a misjudged body could hand Run Statement a statement from inside it.
      if (at && uncertainSplit(all, all.indexOf(at), cfg.engine)) {
        throw new Error(`Run Statement cannot tell where this statement ends after a stored program or block earlier in the file. Select the statement and run the selection${cfg.engine === 'postgres' ? '' : ', or wrap the program in DELIMITER'}.`);
      }
      const stmts = currentOnly ? (at ? [at] : []) : (selected && (ambiguousAt !== undefined || compoundUncertain)) || ambiguousAt !== undefined ? [{ text }] : all;
      if (!stmts.length) return void vscode.window.showInformationMessage(currentOnly && all.length
        ? 'Put the cursor in a statement to run it, or select the SQL and use Run Selection or All.' : 'Enter SQL to run a query.');
      const historySensitive = containsCredentialSql(currentOnly ? stmts[0].text : text);
      if (dirty && !(await confirm('Discard the edits in the result grid that were not applied?', 'Discard'))) return;
      const verifyDocument = () => {
        verifyVersion();
        const current = queryTarget(doc);
        if (current.cfg?.id === origin.id && current.cfg.production !== origin.production) checkExecutionProfile(origin, current.cfg);
        if (bound !== current.bound || scope !== current.scope || current.cfg?.id !== origin.id || !sameRetainedTarget(current.cfg, origin)) {
          throw new Error('The query target changed. Run the statement again from the current editor.');
        }
        checkExecutionProfile(origin, current.cfg);
      };
      verifyDocument();

      let d: Driver;
      try {
        if (!scope && usedStore?.hasUnreadableSession('profiles', cfg.id)) conns.markLost(cfg.id);
        await checkSessionLoss(cfg, scope);
        closedQuerySessions.delete(key);
        if (!await reviewSessionRecovery(cfg, scope) || job.stopped) return;
        verifyDocument();
        if (conns.reconnect(cfg.id)) navView.refresh();
        d = await databaseAction(cfg, scope
          ? conns.queryDriver(scope, cfg.engine === 'postgres' && canRollbackPostgresSession(stmts[0].text), job.stop.signal,
            driver => readTransactionStatus(job, origin, driver))
          : conns.driver(cfg, job.stop.signal), connectionFailure, job.stop.signal, true);
        if (cfg.engine === 'postgres' && !searchPaths.has(d)) await withRunningDriver(job, cfg, d, () => searchPathChanged(d));
        if (job.stopped) return;
        if (scope) await recordUsed(usedTokens, scope.token, true);
        else await recordUsed(usedProfiles, cfg.id, true);
        if (!await reviewSessionRecovery(cfg, scope) || job.stopped) return;
      } catch (e) { if (e !== job.stop.signal.reason) fail(e, `${cfg.name}: `); return; }
      // A profile saved before Stop was a required choice closes its session. Say so before anyone relies on Stop.
      if (cfg.engine !== 'postgres' && !hasMySqlCancellationChoice(cfg) && !stopNotices.has(cfg.id)) {
        stopNotices.add(cfg.id);
        void vscode.window.showInformationMessage(`Stop closes the SQL session of ${displayName(cfg.name)}: the server may still finish, and commit, a running statement. Choose Query cancellation in Edit Connection.`);
      }
      await limitUpdate;
      if (doc.isClosed) return;
      const sets: Live[] = [];
      let remaining = resultBudgetBytes;
      let ran = false, finished = 0;
      for (const s of stmts) {
        const preview = scope?.tablePreview?.statement === s.text.replace(/\r\n/g, '\n') ? scope.tablePreview : undefined;
        const rowLimit = limit(doc);
        const sql = preview ? previewSql(preview, rowLimit) : s.text;
        if (job.stopped || doc.isClosed) break;
        let approved: StatementApproval | undefined;
        try {
          verifyDocument();
          approved = await approveStatement(job, cfg, d, scope, sql, false, doc, historySensitive);
          conns.touch(d);
        } catch (e) {
          // Earlier statements already ran: show their results, and record why this one did not.
          if (!ran) throw e;
          const message = `Not run: ${errText(e)}`;
          results.addOutput(sql, message, 0, false, undefined, historySensitive, e instanceof PostgresEncodingError ? { encoding: 'not-sent' }
            : e instanceof ConnectionActionError ? { notRunGuidance: message } : undefined, privateHistory(cfg));
          break;
        }
        if (!approved || job.stopped || doc.isClosed) break;
        const { ok, set, completed } = await runStatement(job, approved, d, sql, `Result ${sets.length + 1}`, scope, rowLimit, remaining, preview, verifyDocument, historySensitive);
        recordSharedTransaction(d, cfg.engine, sql, doc, scope, ok, completed);
        transactionSessions.set(scope ?? cfg.id, { cfg, driver: d, uri: doc.uri.toString() });
        if (ok) recordTableLock(d, sql, cfg.engine);
        recordSessionState(d, sql, cfg.engine);
        ran = true;
        if (sets.length && (setsSession(sql, cfg.engine) || !readsOnly(sql, cfg.engine))) {
          for (const previous of sets) {
            if (!previous.target) continue;
            previous.target = undefined;
            previous.grid.readOnly = 'The session changed after this result. Run its SELECT again before editing.';
          }
        }
        if (set) {
          sets.push(set);
          remaining -= set.retainedBytes;
        }
        if (!ok) break;
        finished++;
      }
      if (!ran) return;
      if (finished < stmts.length) {
        // PostgreSQL reports its status only after the error. Wait for it, unless Stop ended the run.
        if (cfg.engine === 'postgres' && d.transactionState === 'unknown' && !job.stopped) await readTransactionStatus(job, cfg, d).catch(() => {});
        const left = pendingTransactions().get(scope ?? cfg.id);
        if (left) void vscode.window.showWarningMessage(`${displayName(cfg.name)}: the run ended early and its ` +
          `${left.state === 'locked' ? 'table locks are' : `transaction ${left.state === 'open' ? 'is' : 'may be'}`} still ${left.state === 'locked' ? 'held' : 'open'}. ${pendingAdvice(left.state)}`);
      }
      for (const set of sets) ensureOwnedResult(set);
      live = sets.filter(canRetainResult);
      dirty = false;
      await results.show(live.map(s => s.grid));
    });
  }

  function availableResultBytes(index: number) {
    return resultBudgetBytes - live.reduce((bytes, set, i) => bytes + (i === index ? 0 : set.retainedBytes), 0);
  }

  async function refreshResult(index: number, hasEdits: boolean) {
    const original = live[index];
    try {
      await withExecution(async job => {
        if (!original || !live.includes(original)) return;
        const { cfg, driver, scope, tablePreview, grid } = original;
        if (idleClosed.has(driver)) throw new GridReviewError(`${idleClosedReason}.`);
        checkExecutionProfile(cfg);
        if (hasEdits && !(await confirm('Discard the unapplied edits in this result?', 'Discard'))) return;
        await checkSessionLoss(cfg, scope);
        await conns.assertCurrentSession(cfg, driver, scope);
        const profile = checkExecutionProfile(cfg);
        if (postgresAffinityRequired(profile) && requiresProductionConfirmation(original.sql, cfg.engine) && !canRollbackPostgresSession(original.sql)) {
          throw new GridReviewError(postgresIsolationRequired);
        }
        await checkBoundAffinity(job, profile, driver, scope);
        // A schema probe would fix a repeatable-read snapshot before the confirmation, which shows the transaction instead.
        const probe = !postgresAffinityRequired(profile) && (cfg.engine !== 'postgres' || await readTransactionStatus(job, cfg, driver) !== 'active' ||
          await withRunningDriver(job, cfg, driver, () => currentCatalogSnapshot(driver)));
        const developmentRerun = profile.production === false && !readsOnly(original.sql, cfg.engine);
        if (!tablePreview && probe && original.sessionSchema !== await effectiveSchema(job, cfg, driver, undefined, developmentRerun)) {
          throw new GridReviewError('The query session changed schemas. Run the query from its editor to choose the target again.');
        }
        await limitUpdate;
        const rowLimit = limit(scope?.document);
        const sql = tablePreview ? previewSql(tablePreview, rowLimit) : original.sql;
        const approved = await approveStatement(job, cfg, driver, scope, sql, true, undefined, original.historySensitive);
        if (!approved || job.stopped || !live.includes(original)) return;
        if (setsSession(sql, cfg.engine) || !readsOnly(sql, cfg.engine)) {
          for (let i = 0; i < live.length; i++) {
            if (live[i] !== original && live[i].driver === driver && live[i].target) {
              finishGrid(i, live[i], 'The session may have changed. Run this query again before editing.');
            }
          }
        }
        const { set } = await runStatement(job, approved, driver, sql, grid.title, scope, rowLimit, availableResultBytes(live.indexOf(original)), tablePreview,
          undefined, original.historySensitive);
        if (set) replaceResult(original, set);
      });
    } catch (error) {
      failGrid(original, error);
    } finally {
      results.refreshDone();
    }
  }

  async function nativeQueryEditor(source?: QueryCommandSource) {
    const active = vscode.window.activeTextEditor;
    const fromTitle = source instanceof vscode.Uri;
    const uri = fromTitle ? source : source?.queryDocument?.uri;
    if (!uri) return active?.document.languageId === 'sql' ? active : undefined;
    const editors = vscode.window.visibleTextEditors.filter(editor =>
      editor.document.languageId === 'sql' && editor.document.uri.toString() === uri.toString());
    if (editors.length === 1) return editors[0];
    if (editors.length > 1) {
      if (fromTitle && active && editors.includes(active)) return active;
      // CodeLens is shared across splits of the same document, which can have different selections.
      return (await vscode.window.showQuickPick(editors.map(editor => ({
        label: `Editor group ${editor.viewColumn}`,
        description: `Cursor at line ${editor.selection.active.line + 1}`,
        editor,
      })), { placeHolder: 'Choose the SQL editor whose selection or cursor to use' }))?.editor;
    }
  }

  function targetsCustomEditor(source?: QueryCommandSource) {
    const custom = queryEditor.activeDocument;
    return custom && (!source || (source instanceof vscode.Uri && source.toString() === custom.uri.toString()));
  }

  async function runFromCommand(currentOnly: boolean, source?: QueryCommandSource) {
    if (targetsCustomEditor(source)) return queryEditor.runActive(currentOnly);
    // Keep the execution/busy state synchronous for the usual active SQL editor. Awaiting
    // nativeQueryEditor here leaves the results view unlocked for one microtask.
    if (!source) {
      const active = vscode.window.activeTextEditor;
      if (active?.document.languageId === 'sql') return run(currentOnly, active);
    }
    const editor = await nativeQueryEditor(source);
    if (editor) await run(currentOnly, editor);
  }

  async function buildSelectText(doc: vscode.TextDocument) {
    const target = queryTarget(doc);
    if (target.bound && (!target.cfg || !target.schema)) throw new Error('Choose the target for this query before using Build SELECT.');
    const cfg = target.cfg ?? await pickConnection();
    if (!cfg) return;
    const schema = target.bound ? target.schema : await chooseSchema(cfg);
    if (schema === undefined) return;

    const title = 'Build SELECT';
    const tableItems = catalogRequest(cfg, d => tables(d, schema)).then(items => items.map(item => ({
      label: displayLabel(item.name), name: item.name, description: item.view ? 'View' : 'Table',
    })));
    const table = await vscode.window.showQuickPick(tableItems, { title, placeHolder: `Choose a table or view in ${schema}` });
    if (!table) return;
    const columnItems = catalogRequest(cfg, d => columns(d, schema, table.name)).then(items => items.map(column => ({
      label: displayLabel(column.name), name: column.name, description: displayLabel(column.type),
    })));
    const picked = await vscode.window.showQuickPick(columnItems, {
      title, canPickMany: true, placeHolder: 'Choose columns, or press Enter for all columns',
    });
    if (picked) return catalogRequest(cfg, async d => selectFrom(schema, table.name, picked.map(column => column.name), d.quoteId.bind(d)));
  }

  async function buildSelect(source?: QueryCommandSource) {
    if (targetsCustomEditor(source)) return queryEditor.buildActive();
    const editor = await nativeQueryEditor(source);
    if (!editor) return;
    const sql = await buildSelectText(editor.document);
    if (!sql || editor.document.isClosed) return;
    const active = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preview: false });
    const snippet = new vscode.SnippetString().appendText(sql).appendTabstop(0).appendText(';');
    if (!await active.insertSnippet(snippet, active.selection)) throw new Error('Could not insert the SELECT statement.');
  }

  function finishGrid(index: number, s: Live, reason: string, preserveDrafts = false) {
    if (live[index] !== s) return;
    // Apply can finish between a profile publication in another window and our next poll.
    if (!canRetainResult(s)) {
      removeResults(set => set.cfg.id === s.cfg.id && set.production && sameRetainedTarget(set.cfg, s.cfg));
      return;
    }
    const grid = { ...s.grid, id: ++gridIds, readOnly: reason, frozen: preserveDrafts };
    live[index] = { ...s, target: undefined, grid };
    if (preserveDrafts) results.freeze(index, grid);
    else results.replace(index, grid);
    return live[index];
  }

  function replaceResult(original: Live, set: Live) {
    // A connection edit can retire the original while a refresh or Apply is in flight.
    discardStaleResults();
    const index = live.indexOf(original);
    if (index < 0 || !canRetainResult(set)) return;
    ensureOwnedResult(set);
    live[index] = set;
    results.replace(index, set.grid);
  }

  function ensureOwnedResult(set: Live) {
    const { cfg, driver, scope } = set;
    if (set.target && !ownsResultSession(cfg, driver, scope)) {
      set.target = undefined;
      set.grid.readOnly = resultSessionEnded;
    }
  }

  function ownsResultSession(cfg: ConnConfig, driver: Driver, scope?: EditorQueryScope) {
    return (!scope || queryScopes.get(scope.document) === scope) && conns.isCurrentSession(cfg, driver, scope);
  }

  function retireBinding(uri: string, binding: QueryBinding) {
    writeBinding(uri, binding, undefined);
    const scope = [...queryScopes.values()].find(scope => scope.bindingUri === uri);
    if (scope) void closeQueryDocument(scope).catch(fail);
    closedQuerySessions.delete(uri);
    usedStore?.forgetBinding(binding.token, uri);
  }

  async function retireMissingFiles() {
    if (!usedStore) return;
    for (const [key, binding] of queryBindings.entries()) {
      if (activeUsedSessionStore !== usedStore) return;
      const file = vscode.Uri.parse(key);
      const folder = vscode.workspace.getWorkspaceFolder(file);
      const workspaceFile = folder && (file.scheme === 'file' || file.scheme === 'vscode-remote');
      if (!workspaceFile && (file.scheme !== 'file' || file.authority)) continue;
      // Check reachability first so an absent file is the last observation before retiring its binding.
      const root = folder?.uri ?? vscode.Uri.joinPath(file, '..');
      const accessible = await vscode.workspace.fs.stat(root).then(stat => !!(stat.type & vscode.FileType.Directory), () => false);
      if (!accessible) continue;
      try { await vscode.workspace.fs.stat(file); }
      catch (error) {
        if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') continue;
        if (activeUsedSessionStore !== usedStore || vscode.workspace.textDocuments.some(doc => doc.uri.toString() === key)) continue;
        if (queryBindings.get(key) === binding) retireBinding(key, binding);
      }
    }
  }

  async function apply(job: Execution, index: number, changes: Parameters<typeof buildEdits>[2]) {
    const s = live[index];
    if (!s?.target) return;
    const { driver, cfg, scope, target } = s;
    let historySensitive = !!s.historySensitive || target.columns.some(containsCredentialSql);
    privateGrid(s);
    try {
      checkExecutionProfile(cfg);
      await checkSessionLoss(cfg, scope);
      await conns.assertCurrentSession(cfg, driver, scope);
      const edits = buildEdits(target, s.rows, changes, driver.quoteId.bind(driver), driver.ph.bind(driver));
      if (!edits.length) return;
      historySensitive ||= edits.some(edit =>
        containsCredentialSql(edit.sql) || edit.params.some(value => typeof value === 'string' && containsCredentialSql(value)));
      if (!await approveAfterRollback(driver) || job.stopped) return;
      await conns.assertCurrentSession(cfg, driver, scope);
      const profile = checkExecutionProfile(cfg);
      if (mysqlProductionAccess(profile) === 'read') throw new GridReviewError(mysqlReadOnlyMessage);
      if (!await reviewPartialWrite(profile) || job.stopped) return;
      privateGrid(s, profile);
      if (postgresAffinityRequired(profile)) throw new GridReviewError(postgresIsolationRequired);
      if (profile.production && edits.length > productionGridLimit) {
        throw new GridReviewError(`Production grid Apply can review at most ${productionGridLimit} changes. Reduce this batch before applying it.`);
      }
      const verifyMySql = profile.production && cfg.engine !== 'postgres';
      const mysqlSchema = verifyMySql ? await effectiveSchema(job, cfg, driver) : undefined;
      const { status, postgresTarget } = await withRunningDriver(job, cfg, driver, () => inspectGridApply(driver, async bounded => {
        const status = await bounded.transactionStatus();
        if (status === 'failed') throw new GridReviewError('The SQL transaction has failed. Roll it back before applying grid edits.');
        if (cfg.engine !== 'postgres') return { status, postgresTarget: undefined };
        if (status === 'active' && !await currentCatalogSnapshot(bounded)) throw new GridReviewError('Grid edits cannot verify the current PostgreSQL table inheritance in this transaction snapshot. Use the SQL editor or apply the changes in a read-committed transaction.');
        return { status, postgresTarget: await observedPostgresSession(profile, driver, bounded) };
      }));
      const database = postgresTarget?.database;
      if (s.database && database !== s.database) throw new GridReviewError('The PostgreSQL database changed since this result was read. Run the query again before editing.');
      const label = targetLabel(profile, target.schema, 'result', database, postgresTarget ?? driver.mysqlAccount ?? {});
      const table = displayName(`${driver.quoteId(target.schema)}.${driver.quoteId(target.table)}`);
      const preview = edits.slice(0, productionGridLimit).map(e =>
        `${e.sql}\n   ${JSON.stringify(e.params.map(value => profile.production && Buffer.isBuffer(value) ? '0x' + value.toString('hex') : show(value)))}`).join('\n');
      const more = edits.length > productionGridLimit ? `\n… and ${edits.length - productionGridLimit} more` : '';
      const disposition = status === 'active' ? 'Changes will remain pending until you commit this transaction.' : 'Apply will commit these changes.';
      const owner = status === 'active' && !scope ? `\n${transactionOwnerText(driver)}` : '';
      const detail = disposition + owner + '\n\n' +
        (profile.production ? 'The count covers direct edits. Database rules and foreign-key actions can affect other rows.\n\n' : '') +
        displaySql(preview + more);
      checkExecutionProfile(cfg);
      if (!(await confirm(`Apply ${edits.length} change(s) to ${table}?\n${label}`, 'Apply', detail)) || job.stopped) return;
      await conns.assertCurrentSession(cfg, driver, scope);
      const approved = checkExecutionProfile(cfg);
      privateGrid(s, approved);
      if (postgresAffinityRequired(approved)) throw new GridReviewError(postgresIsolationRequired);
      if (label !== targetLabel(approved, target.schema, 'result', database, postgresTarget ?? driver.mysqlAccount ?? {})) throw new GridReviewError('The saved connection changed. Review the grid target and apply again.');
      const t0 = performance.now();
      try {
        const state = await conns.runInSession(cfg, driver, scope, async () => {
          const verify = () => {
            const current = checkExecutionProfile(cfg);
            privateGrid(s, current);
            if (mysqlProductionAccess(current) === 'read') throw new GridReviewError(mysqlReadOnlyMessage);
            if (postgresAffinityRequired(current)) throw new GridReviewError(postgresIsolationRequired);
            requirePartialWriteReviewed(current);
          };
          if (verifyMySql && mysqlSchema !== await effectiveSchema(job, cfg, driver)) {
            throw new GridReviewError('The MySQL database target changed during confirmation. Review the grid target and apply again.');
          }
          verify();
          return withRunningDriver(job, cfg, driver, () => applyEdits(driver, edits, () => !!job.stopped, target, mysqlGridProofRequired(approved), verify, async (bounded, initialStatus) => {
            if (initialStatus !== status) throw new GridReviewError('The SQL transaction changed during confirmation. Review whether the grid edits will commit or remain pending, then apply again.');
            if (postgresTarget) {
              const current = await observedPostgresSession(approved, driver, bounded);
              if (current.database !== database || current.role !== postgresTarget.role ||
                  ((status === 'active' || hasPostgresSessionAffinity(approved)) && current.backend !== postgresTarget.backend)) {
                throw new GridReviewError('The PostgreSQL database target changed during confirmation. Review the grid target and apply again.');
              }
            }
          }).finally(() => { columnCache = new Map(); }));
        });
        const message = state === 'pending' ? 'applied in the open transaction' : 'committed';
        results.addOutput(edits.map(e => e.sql).join(';\n'), `${edits.length} change(s) ${message}`, performance.now() - t0, true, undefined,
          historySensitive, { gridState: state, affected: edits.length }, privateGrid(s, approved));
      } catch (e) {
        if (e instanceof UserTransactionRolledBackError) {
          finishGrid(index, s, e.possible ? 'The server may have rolled back the open transaction. Check the transaction and refresh the result.'
            : 'The server rolled back the open transaction. Refresh the result before editing it again.');
        } else if (e instanceof CommitOutcomeUnknownError) {
          conns.recordUnknownOutcome(cfg, `The grid edit outcome is unknown on ${targetLabel(approved, target.schema, 'result', database)}. Check what committed before running it again.`, scope);
          finishGrid(index, s, 'The outcome is unknown. Check the database in a new query before entering further edits.', true);
        }
        results.addOutput(`Apply ${edits.length} change(s) to ${table}`, `Error: ${errText(e)}`, performance.now() - t0, false, undefined, historySensitive,
          { outcomeUnknown: e instanceof CommitOutcomeUnknownError }, privateGrid(s, approved));
        throw e;
      }
      const finished = finishGrid(index, s, 'Changes applied. Refresh to edit this result again.');
      // Only Select Rows generates a trusted, fully qualified table query that can be replayed automatically.
      if (finished && s.tablePreview && savedTarget(cfg) && !job.stopped && !scope?.document.isClosed) {
        await conns.assertCurrentSession(cfg, driver, scope);
        if (job.stopped) return;
        const current = checkExecutionProfile(cfg);
        const rowLimit = limit(scope?.document);
        const replay = previewSql(s.tablePreview, rowLimit);
        if (current.production && requiresProductionConfirmation(replay, cfg.engine)) return;
        const { set } = await runStatement(job, { profile: current }, driver, replay, s.grid.title, scope,
          rowLimit, availableResultBytes(index), s.tablePreview, undefined, s.historySensitive);
        if (set) replaceResult(finished, set);
      }
    } catch (e) {
      failGrid(s, e, historySensitive);
    }
  }

  function exportDetails(id: number) {
    discardStaleResults();
    const set = live.find(s => s.grid.id === id);
    if (set) return { count: `${set.rows.length} ${set.rows.length === 1 ? 'row' : 'rows'}`, truncation: set.grid.truncation };
  }
  async function exportCsv(id: number) {
    // Do not retain a reference to rows, query text or drafts across a modal dialog.
    const details = exportDetails(id);
    if (!details) return;
    const { count, truncation } = details;
    if (truncation && !(await confirm(`Export only the ${count} in this result?`, 'Export',
      `${truncation}. The file will contain only the ${count} in this result, not every row the query returned. ` +
      'To export more rows, run the query again with a higher Result limit, or export the rows in parts with SQL LIMIT and OFFSET.'))) return;
    if (truncation && !exportDetails(id)) return;
    const uri = await vscode.window.showSaveDialog({ filters: { CSV: ['csv'] }, saveLabel: 'Export' });
    discardStaleResults();
    const set = live.find(s => s.grid.id === id);
    if (uri && set) await vscode.workspace.fs.writeFile(uri, Buffer.from(toCsv([set.grid.fields, ...set.rows])));
  }

  const clearResults = () => withExecution(async job => {
    if (dirty && !await confirm('Discard all unapplied grid edits and clear the results?', 'Clear Results')) return;
    if (job.stopped) return;
    live = [];
    dirty = false;
    await results.show([]);
  });

  results.onMessage = m => {
    // By id, not position: a click that raced a new run finds nothing (-1) instead of another result's rows.
    const index = () => live.findIndex(s => s.grid.id === m?.id);
    if (m?.type === 'dirty') dirty = live.length > 0 && !!m.value;
    else if (m?.type === 'clearResults') return clearResults().catch(fail);
    else if (m?.type === 'apply') return withExecution(job => apply(job, index(), m.changes)).catch(fail);
    else if (m?.type === 'refresh') return refreshResult(index(), m.dirty === true).catch(fail);
    else if (m?.type === 'export') return exportCsv(m.id).catch(fail);
  };

  const objectTitles = { indexes: 'Index', foreignKeys: 'Foreign Key', triggers: 'Trigger' };
  const infoTitle = (kind: string, name: string) => `${kind}: ${displayLabel(name)}`;
  let infoRequest: AbortController | undefined;
  ctx.subscriptions.push({ dispose: () => infoRequest?.abort() });
  ctx.subscriptions.push(navView.onDidChangeSelection(async n => {
    infoRequest?.abort();
    const request = infoRequest = new AbortController();
    if (n?.kind === 'column') {
      const { name, type, collation } = n.column;
      const rows = collation ? [{ label: 'Collation', value: collation }] : [];
      rows.push({ label: 'Definition', value: type });
      infoView.title = infoTitle('Column', name);
      infoView.message = undefined;
      info.set(rows);
      return;
    }
    if (n?.kind !== 'table' && n?.kind !== 'tableObject') {
      infoView.title = 'Information';
      infoView.message = undefined;
      info.set([]);
      return;
    }
    infoView.title = n.kind === 'table'
      ? infoTitle(n.view ? 'View' : 'Table', n.table)
      : infoTitle(objectTitles[n.group], n.name);
    infoView.message = 'Loading details…';
    info.set([]);
    try {
      const rows = await catalogRequest<(Column | ObjectDetail)[]>(n.cfg,
        d => n.kind === 'table' ? columns(d, n.schema, n.table) : d.tableObjectDetails(n.schema, n.table, n.group, n.name), request.signal);
      if (request.signal.aborted) return;
      infoView.message = rows.length ? undefined : 'No details available.';
      info.set(rows);
    } catch (err) {
      if (request.signal.aborted) return;
      infoView.message = 'Could not load details.';
      fail(err);
    }
  }));

  const commands: Record<string, (n: any) => unknown> = {
    addConnection: () => addOrEdit(),
    editConnection: async (n?: Node) => {
      const list = conns.list();
      if (!list.length) return void vscode.window.showInformationMessage('No database connections yet.');
      const cfg = n?.kind === 'connection'
        ? list.find(c => c.id === n.cfg.id)
        : list.length === 1 ? list[0] : await chooseConnection(list, 'Connection to edit');
      if (cfg) await addOrEdit(cfg);
    },
    deleteConnection: async (n?: Node) => {
      const list = conns.list();
      const cfg = n?.kind === 'connection' ? list.find(c => c.id === n.cfg.id) : list.length === 1 ? list[0] : undefined;
      const detail = 'This removes the profile and all its known saved passwords from this extension’s SecretStorage. Deleted passwords cannot be recovered even if the profile is restored. ' +
        'It closes this connection’s SQL sessions across all open query tabs and VS Code windows. Uncommitted work is rolled back. Unapplied grid edits and production results are discarded.';
      if (cfg && await confirm(`Delete the connection "${displayName(cfg.name)}"?`, 'Delete', detail)) {
        await conns.remove(cfg);
        navView.forgetConnection(cfg.id);
        retireResults(cfg.id, 'The connection was deleted. Run the query again before editing.');
        await recordUsed(usedProfiles, cfg.id, false);
      }
    },
    disconnect: (n?: Node) => withExecution(async job => {
      const list = conns.disconnectableProfiles();
      const cfg = n?.kind === 'connection' ? list.find(c => c.id === n.cfg.id) ?? n.cfg
        : list.length <= 1 ? list[0] : await chooseConnection(list, 'Connection to disconnect');
      if (!cfg) return;
      const hasGridEdits = dirty && live.some(set => set.cfg.id === cfg.id && (set.target || set.grid.frozen));
      const confirmClose = conns.hasSqlSessions(cfg.id) || hasGridEdits;
      if (confirmClose &&
          !(await confirm(`Disconnect "${displayName(cfg.name)}"?`, 'Disconnect',
            'This closes its SQL sessions across all query tabs in this window and rolls back uncommitted work. Unapplied grid edits for this connection are discarded and production results are cleared.'))) return;
      if (job.stopped) return;
      navView.forgetConnection(cfg.id);
      await conns.disconnectExplicitly(cfg.id);
      retireResults(cfg.id, 'The SQL session was disconnected. Run the query again before editing.');
      if (confirmClose) await recordUsed(usedProfiles, cfg.id, false);
    }),
    refresh: () => { columnCache = new Map(); navView.refresh(); },
    switchConnection: () => pickConnection(),
    chooseQueryTarget: () => withExecution(async job => {
      const doc = queryEditor.activeDocument ?? vscode.window.activeTextEditor?.document;
      if (doc && (doc.languageId === 'sql' || doc === queryEditor.activeDocument)) await chooseQueryTarget(job, doc);
    }),
    setDefaultSchema: (n: Node & { kind: 'schema' }) => withExecution(async job => {
      requireBoundPostgresSchema(conns.currentProfile(n.cfg));
      if (!await reviewSessionRecovery(n.cfg, undefined, n.schema) || job.stopped) return;
      const d = await databaseAction(n.cfg, conns.driver(n.cfg, job.stop.signal), connectionFailure, job.stop.signal, true);
      await recordUsed(usedProfiles, n.cfg.id, true); // a reload drops the schema it sets
      if (!await reviewSessionRecovery(n.cfg, undefined, n.schema) || job.stopped) return;
      try {
        const changed = await conns.runInSession(n.cfg, d, undefined, async () => {
          requireBoundPostgresSchema(conns.currentProfile(n.cfg));
          const status = await readTransactionStatus(job, n.cfg, d);
          // ROLLBACK would undo a search_path set in a transaction, and checking it could fix a repeatable-read snapshot.
          if (n.cfg.engine === 'postgres' && status !== 'idle') {
            throw new Error('Finish the open transaction before setting a default schema.');
          }
          if (status === 'active') {
            if (!await confirm(`Set ${displayName(n.schema)} as the default schema during an open transaction?`, 'Set Default Schema',
              `${transactionOwnerText(d)}\nThe new default schema applies to subsequent statements in this shared SQL session.`)) return false;
            await conns.assertCurrentSession(n.cfg, d);
          }
          await databaseAction(n.cfg, withRunningDriver(job, n.cfg, d, () => d.setSchema(n.schema)),
            'Could not select schema. Check that it exists and the login can access it.', job.stop.signal);
          changedSessions.add(d);
          return true;
        });
        if (!changed) return;
      }
      catch (error) {
        if (!job.stopped) await withRunningDriver(job, n.cfg, d, () => conns.syncSchema(n.cfg));
        throw error;
      }
      await conns.assertCurrentSession(n.cfg, d);
      await conns.setActive(n.cfg);
      conns.recordSchema(n.cfg, n.schema);
    }),
    newQuery: async (n?: Node) => {
      if (n?.kind === 'schema') return openQuery(n.cfg, n.schema);
      const list = conns.list();
      const cfg = list.length > 1 ? await chooseConnection(list, 'Connection for the new query') : list[0] ?? await pickConnection();
      if (!cfg) return;
      requireBoundPostgresSchema(conns.currentProfile(cfg));
      const schema = await chooseSchema(cfg);
      if (schema !== undefined) await openQuery(cfg, schema);
    },
    selectRows: async (n: Node & { kind: 'table' }) => {
      // The query tab has its own session, so the active connection that plain SQL files run on stays as it was.
      const start = { ...conns.currentProfile(n.cfg) };
      const sql = await catalogRequest(n.cfg, async d => selectFrom(n.schema, n.table, [], d.quoteId.bind(d)));
      const doc = await openQuery(n.cfg, n.schema, { statement: sql, relation: { schema: n.schema, table: n.table }, view: n.view });
      const text = doc.getText();
      const initial = doc.eol === vscode.EndOfLine.CRLF ? sql.replace(/\n/g, '\r\n') : sql;
      checkExecutionProfile(start);
      if (text.startsWith(initial + ';')) await runText(false, doc, { text, version: doc.version, start: 0, end: initial.length, cursor: 0 });
    },
    copyName: (n: Node & { kind: 'schema' | 'table' }) => {
      const name = n.kind === 'table' ? n.table : n.schema;
      // A line break or escape sequence in a server-supplied name could run or rewrite a command pasted into a terminal.
      if (hasHiddenNameChars(name)) return void vscode.window.showErrorMessage('This name contains control characters or invisible formatting.');
      return vscode.env.clipboard.writeText(name);
    },
    buildSelect,
    execute: source => runFromCommand(false, source),
    executeCurrent: source => runFromCommand(true, source),
    saveQueryAs: async () => {
      if (queryEditor.activeDocument) return queryEditor.saveAsActive();
      const doc = vscode.window.activeTextEditor?.document;
      if (doc?.languageId !== 'sql') return;
      const { finish } = beginQuerySave(doc);
      let uri: vscode.Uri | undefined;
      try { uri = await vscode.workspace.saveAs(doc.uri); }
      finally { await finish(uri); }
    },
    stop,
    setRowLimit: async () => {
      const doc = queryEditor.activeDocument ?? vscode.window.activeTextEditor?.document;
      const current = limit(doc);
      const items = [...new Set([current, ...rowLimits])].map(rows => ({
        label: rowLimitLabel(rows), description: rows === current ? 'Current' : undefined, rows,
      }));
      const placeHolder = doc && queryScopes.get(doc)?.tablePreview ? 'Limit for this query tab' : 'Default limit for SELECT statements';
      const pick = await vscode.window.showQuickPick(items, { title: 'Result Row Limit', placeHolder });
      if (pick) await setLimit(pick.rows, doc);
    },
    clearOutput: () => results.clearOutput(),
    clearResults,
  };
  for (const [id, fn] of Object.entries(commands)) {
    ctx.subscriptions.push(vscode.commands.registerCommand(`dbClient.${id}`, async (n: unknown) => {
      if (n && typeof n === 'object' && 'webview' in n && n.webview === schemasViewId) {
        n = 'dbClientNodeId' in n ? navView.visibleNode(n.dbClientNodeId) : undefined;
        if (!n) return;
      }
      try { await fn(n); } catch (e) { fail(e); }
    }));
  }

  const updateResultsVisibility = () => {
    const visible = vscode.window.visibleTextEditors.some(editor => editor.document.languageId === 'sql') ||
      vscode.window.tabGroups.all.some(group => {
        const input = group.activeTab?.input;
        return input instanceof vscode.TabInputCustom && input.viewType === queryEditorId;
      });
    void results.setQueryEditorVisible(visible).catch(fail);
  };

  ctx.subscriptions.push(
    navView, infoView, status,
    vscode.window.registerCustomEditorProvider(queryEditorId, queryEditor, {
      webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true,
    }),
    vscode.languages.registerCodeLensProvider('sql', {
      provideCodeLenses(queryDocument) {
        const range = new vscode.Range(0, 0, 0, 0);
        const args = [{ queryDocument }];
        return [
          new vscode.CodeLens(range, {
            command: 'dbClient.executeCurrent', title: '$(play) Run Statement',
            tooltip: 'Execute the SQL statement at the cursor', arguments: args,
          }),
          new vscode.CodeLens(range, {
            command: 'dbClient.execute', title: '$(run-all) Run Selection or All',
            tooltip: 'Execute the selection or the entire query', arguments: args,
          }),
        ];
      },
    }),
    vscode.window.onDidChangeActiveTextEditor(paint),
    // Re-sync roots for profiles another window added or renamed, without reloading expanded nodes from the database.
    vscode.window.onDidChangeWindowState(() => { targetChanged(); navigator.refresh(); }),
    vscode.window.onDidChangeVisibleTextEditors(updateResultsVisibility),
    vscode.window.tabGroups.onDidChangeTabs(updateResultsVisibility),
    vscode.window.tabGroups.onDidChangeTabGroups(updateResultsVisibility),
    vscode.workspace.onDidOpenTextDocument(updateResultsVisibility),
    vscode.workspace.onDidRenameFiles(({ files }) => {
      try {
        for (const { oldUri, newUri } of files) {
          const source = oldUri.toString(), target = newUri.toString();
          for (const [key, binding] of [...queryBindings.entries()]) {
            if (key !== source && !key.startsWith(source + '/')) continue;
            const destination = target + key.slice(source.length);
            if (destination === key) continue;
            const scope = [...queryScopes.values()].find(scope => scope.bindingUri === key);
            if (scope) void closeQueryDocument(scope).catch(fail);
            const destinationScope = [...queryScopes.values()].find(scope => scope.bindingUri === destination);
            const destinationLost = destinationScope && conns.hasQuerySession(destinationScope);
            if (destinationScope) void closeQueryDocument(destinationScope).catch(fail);
            // VS Code may close the old document before announcing the rename.
            const priorDestination = queryBindings.get(destination);
            const sessionLost = bindingLoss(key, binding) ?? bindingLoss(destination, priorDestination) ??
              (closedQuerySessions.get(key) === binding.token || destinationLost ||
                (priorDestination && closedQuerySessions.get(destination) === priorDestination.token) ? true : undefined);
            writeBinding(destination, priorDestination, sessionLost ? { ...binding, sessionLost } : binding);
            writeBinding(key, binding, undefined);
            closedQuerySessions.delete(key);
            closedQuerySessions.delete(destination);
            usedStore?.forgetBinding(binding.token, key);
            if (priorDestination && priorDestination.token !== binding.token) usedStore?.forgetBinding(priorDestination.token, destination);
          }
        }
        targetChanged();
      } catch (error) { fail(error); }
    }),
    vscode.workspace.onDidDeleteFiles(({ files }) => {
      const deleted = files.map(uri => uri.toString());
      try {
        for (const [uri, binding] of queryBindings.entries()) {
          if (!deleted.some(path => uri === path || uri.startsWith(path.endsWith('/') ? path : path + '/'))) continue;
          try {
            retireBinding(uri, binding);
          } catch (error) { fail(error); }
        }
        targetChanged();
      } catch (error) { fail(error); }
    }),
    vscode.workspace.onWillSaveTextDocument(event => {
      const { document } = event;
      const scope = queryScopes.get(document);
      const markers = scope && markerScan(document, scope.cfg.engine, true);
      if (!markers || markers.ambiguous || markers.markers.length) return;
      const insertion = markerInsertion(document.getText().length, scope.token, markers.canAppend);
      event.waitUntil(Promise.resolve([vscode.TextEdit.insert(document.positionAt(insertion.offset), insertion.text)]));
    }),
    vscode.workspace.onDidCloseTextDocument(doc => {
      // VS Code also reports a language change as a close, of a document that stays open with its SQL session.
      if (vscode.workspace.textDocuments.includes(doc)) return;
      const saving = pendingQuerySaves.has(doc);
      querySaveTargets.delete(doc);
      const scope = queryScopes.get(doc);
      if (scope && !saving) void closeQueryDocument(scope).catch(fail);
    }),
    vscode.window.registerWebviewViewProvider(schemasViewId, navView),
    vscode.window.registerWebviewViewProvider('dbClient.results', results, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('dbClient.rowLimit')) queryEditor.syncRowLimit();
      if (e.affectsConfiguration('workbench.reduceMotion') || e.affectsConfiguration('workbench.tree.expandMode') ||
          e.affectsConfiguration('workbench.tree.renderIndentGuides') || e.affectsConfiguration('workbench.experimental.modernUI')) {
        navigator.refresh();
      }
    }),
  );

  updateResultsVisibility();
  void retireMissingFiles().catch(fail);
}
