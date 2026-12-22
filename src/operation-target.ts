import type { ConnConfig, Result } from './drivers.ts';
import { lstatSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { ConnectionActionError } from './connection-error.ts';
import { endsPostgresTransaction, mysqlReportingStatement, requiresProductionConfirmation } from './sql.ts';

// A doubled leading separator can designate a remote UNC resource on Windows.
export const localEndpoint = (host: string) => /^\/(?![\\/])/.test(host) || /^localhost$/i.test(host) ||
  host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

export const mysqlGridProofRequired = (cfg: Pick<ConnConfig, 'engine' | 'host' | 'production'>) =>
  cfg.engine !== 'postgres' && (!!cfg.production || !localEndpoint(cfg.host));

export const effectiveSsl = ({ host, ssl }: Pick<ConnConfig, 'host' | 'ssl'>) =>
  typeof ssl === 'boolean' ? ssl : !localEndpoint(host);

const unixSocket = (host: string) => host.startsWith('/');

export function requireApprovedTransport(cfg: Pick<ConnConfig, 'host' | 'ssl' | 'production' | 'tlsServerName'>, password?: string) {
  const local = localEndpoint(cfg.host);
  if (typeof cfg.production !== 'boolean') {
    throw new ConnectionActionError('This connection has no saved Production setting. Open Edit Connection and save your Production choice before connecting.');
  }
  if (cfg.tlsServerName !== undefined && (!cfg.tlsServerName.trim() || /[\u0000-\u0020\u007f]/.test(cfg.tlsServerName) || cfg.tlsServerName.length > 253)) {
    throw new ConnectionActionError('The TLS certificate hostname must be a non-empty host name without whitespace. Edit the connection before connecting.');
  }
  if (cfg.production && unixSocket(cfg.host) && cfg.ssl === undefined) {
    throw new ConnectionActionError('This production connection has no saved SSL choice for its local socket. Open Edit Connection and choose Use SSL, or choose No for a passwordless local socket.');
  }
  if (effectiveSsl(cfg)) {
    if (unixSocket(cfg.host) && !cfg.tlsServerName) {
      throw new ConnectionActionError('For a PostgreSQL socket, enter the TLS certificate hostname in Edit Connection. For MySQL or MariaDB, use a TCP host with verified TLS.');
    }
    return;
  }
  // A profile marked non-production can still point at a production server, and plaintext exposes the password either way.
  if (!local) {
    throw new ConnectionActionError('Remote connections require verified TLS. Open Edit Connection and enable Use SSL. For a forwarded connection, enter the database certificate hostname.');
  }
  // Password-bearing production TCP must be authenticated before it leaves the process, including loopback and forwarded ports.
  if (cfg.production && !unixSocket(cfg.host)) {
    throw new ConnectionActionError('Production TCP connections require verified TLS. Open Edit Connection and enable Use SSL (and set the TLS certificate hostname for a forwarded endpoint).');
  }
  if (cfg.production && password) {
    throw new ConnectionActionError('A production local socket requires verified TLS to use a password. Enable Use SSL with the certificate hostname, or use a verified TLS TCP endpoint.');
  }
}

type SocketConfig = Pick<ConnConfig, 'engine' | 'host' | 'port' | 'ssl' | 'production' | 'socketOwner'>;
export const socketOwnerApproval = (cfg: SocketConfig, uid: number) => JSON.stringify(['socket-owner', uid, cfg.engine, cfg.host, cfg.port]);
export const trustedSocketOwner = (cfg: SocketConfig, uid: number) =>
  uid === 0 || uid === process.getuid?.() || cfg.socketOwner === socketOwnerApproval(cfg, uid);

/** A passwordless production socket without TLS is identified only by who can bind its path. Returns that owner's uid. */
export function productionSocketOwner(cfg: SocketConfig): number | undefined {
  if (!cfg.production || !unixSocket(cfg.host) || effectiveSsl(cfg) || process.platform === 'win32') return;
  const path = cfg.engine === 'postgres' ? `${cfg.host}/.s.PGSQL.${cfg.port}` : cfg.host;
  const socket = lstatSync(path);
  if (!socket.isSocket()) throw new ConnectionActionError(`${path} is not a socket. A production socket path must name the server's socket itself, not a link or file.`);
  // shortcut: checks the socket's own directory, not its ancestors; extend if a profile points through a shared directory tree.
  const dir = statSync(dirname(path));
  if ((dir.mode & 0o002 && !(dir.mode & 0o1000)) || ![0, process.getuid?.(), socket.uid].includes(dir.uid)) {
    throw new ConnectionActionError(`Another account can replace the production socket in ${dirname(path)}. Use a socket in a directory that only root, you or the server account can change.`);
  }
  return socket.uid;
}

export function requireTrustedSocket(cfg: SocketConfig) {
  const uid = productionSocketOwner(cfg);
  if (uid !== undefined && !trustedSocketOwner(cfg, uid)) {
    throw new ConnectionActionError(`This production socket belongs to uid ${uid}, which is not approved for this connection. If that account runs the database server, open Edit Connection, choose Production again and approve it.`);
  }
}

export const credentialTarget = (cfg: ConnConfig) =>
  JSON.stringify([cfg.engine, cfg.host, cfg.port, cfg.user, effectiveSsl(cfg), cfg.ca,
    ...(cfg.caFingerprint ? [cfg.caFingerprint] : []),
    ...(effectiveSsl(cfg) && cfg.tlsServerName?.trim() ? [{ tlsServerName: cfg.tlsServerName.trim() }] : [])]);

export const endpointTarget = (cfg: ConnConfig) => JSON.stringify([credentialTarget(cfg), cfg.database]);
// Legacy profiles have no approval. A changed login, TLS identity or database must never inherit it.
export const mysqlWriteApproval = (cfg: ConnConfig) => JSON.stringify(['confirmed-mysql-writes', endpointTarget(cfg)]);
export const mysqlProductionAccess = (cfg: ConnConfig) => cfg.engine !== 'postgres' && cfg.production
  ? cfg.mysqlWriteApproval === mysqlWriteApproval(cfg) ? 'write' : 'read' : undefined;
export const mysqlReadOnlyMessage = 'This production MySQL or MariaDB profile is read-only. Use a reporting query, or explicitly allow confirmed writes in Edit Connection on a verified direct or session-pinned route.';
export function requireMySqlUserStatement(cfg: ConnConfig, sql: string) {
  if (mysqlProductionAccess(cfg) === 'read' && !mysqlReportingStatement(sql, cfg.engine)) {
    throw new ConnectionActionError(mysqlReadOnlyMessage);
  }
}
export const mysqlCancellationApproval = (cfg: ConnConfig) => JSON.stringify(['session-bound-cancellation', endpointTarget(cfg)]);
export const hasMySqlCancellationRoute = (cfg: ConnConfig) =>
  (cfg.engine === 'mysql' || cfg.engine === 'mariadb') && cfg.mysqlCancellationRoute === mysqlCancellationApproval(cfg);
// Closing the session on Stop is also a recorded choice for one endpoint, so no profile reaches it by default.
export const mysqlCloseOnStopChoice = (cfg: ConnConfig) => JSON.stringify(['close-session', endpointTarget(cfg)]);
export const hasMySqlCancellationChoice = (cfg: ConnConfig) =>
  hasMySqlCancellationRoute(cfg) || cfg.mysqlCancellationRoute === mysqlCloseOnStopChoice(cfg);

// The original endpoint fingerprint attested only to pinning, without checking what happens on reuse.
export const postgresIsolationApproval = (cfg: ConnConfig) => JSON.stringify(['isolated-session', endpointTarget(cfg)]);
export const hasPostgresSessionAffinity = (cfg: ConnConfig) =>
  cfg.engine === 'postgres' && cfg.postgresSessionAffinity === postgresIsolationApproval(cfg);
export const postgresAffinityRequired = (cfg: ConnConfig) =>
  cfg.engine === 'postgres' && !!cfg.production && !hasPostgresSessionAffinity(cfg);
export const postgresIsolationRequired = 'This PostgreSQL operation requires a verified endpoint session. Verify a direct endpoint or an isolated session pool in Edit Connection.';
export function canRollbackPostgresSession(sql: string) {
  return endsPostgresTransaction(sql, true);
}

export function requirePostgresUserStatement(cfg: ConnConfig, sql: string) {
  if (postgresAffinityRequired(cfg) && requiresProductionConfirmation(sql, 'postgres') && !canRollbackPostgresSession(sql)) {
    throw new ConnectionActionError(postgresIsolationRequired);
  }
}

export function requireBoundPostgresSchema(cfg: ConnConfig) {
  if (postgresAffinityRequired(cfg)) {
    throw new ConnectionActionError('Verify the endpoint session mode in Edit Connection before setting a default schema or opening a bound query on this production PostgreSQL connection. Use an unbound SQL editor for scalar checks.');
  }
}

/** Saved settings that identify a SQL target, irrespective of its display name or Production flag. */
export const connectionTarget = (cfg: ConnConfig) => hasPostgresSessionAffinity(cfg)
  ? JSON.stringify([credentialTarget(cfg), cfg.database, true]) : endpointTarget(cfg);
// Changing a MySQL cancellation route retires live sessions while preserving saved query bindings.
export const sameTarget = (a: ConnConfig, b: ConnConfig) =>
  connectionTarget(a) === connectionTarget(b) && hasMySqlCancellationRoute(a) === hasMySqlCancellationRoute(b) &&
  mysqlProductionAccess(a) === mysqlProductionAccess(b);
export const sameRetainedTarget = (a: ConnConfig, b: ConnConfig) =>
  sameTarget(a, b) && a.targetRevision === b.targetRevision && a.passwordKey === b.passwordKey;
export const matchesQueryBinding = (cfg: ConnConfig, fingerprint: string) =>
  connectionTarget(cfg) === fingerprint ||
  (cfg.ssl === undefined && effectiveSsl(cfg) && connectionTarget({ ...cfg, ssl: false }) === fingerprint);

const escapeHidden = (c: string) => '\\u{' + c.codePointAt(0)!.toString(16) + '}';
const hiddenNameChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;
const displayNameChars = new RegExp(`${/\\(?=u\{)|\](?=\()/u.source}|${hiddenNameChars.source}`, 'gu');
export const hasHiddenNameChars = (name: string) => hiddenNameChars.test(name);
// Keep a connection or database name on one line in a confirmation. Default-ignorable characters (variation selectors,
// the combining grapheme joiner, Hangul fillers), spaces other than U+0020 and the braille blank draw nothing or look like
// a plain space, so a lookalike name would read the same. Escape a literal \u{ prefix to keep the encoding unambiguous.
export const displayName = (name: string) => name.replace(displayNameChars, escapeHidden);
// SQL keeps its tabs, line breaks and spaces, but hidden and text-direction characters cannot reorder what a confirmation shows.
export const displaySql = (sql: string) => sql.replace(/\\(?=u\{)|\](?=\()|\r(?!\n)|(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu, escapeHidden);
// Status bar and quick-pick text draw $(name) as an icon, which is blank for an unknown name.
export const displayLabel = (name: string) => displayName(name).replaceAll('$(', '\\$(');

export function targetLabel(cfg: ConnConfig, schema?: string, context: 'result' | 'statement' | 'transaction' | 'session' | 'database' = 'result', database?: string,
  approval?: { role?: string; loginRoles?: string }): string {
  const host = cfg.host.includes(':') && !cfg.host.startsWith('/') ? `[${displayName(cfg.host)}]` : displayName(cfg.host);
  const parts = [cfg.production ? 'Production' : 'Connection', displayName(cfg.name), `${host}:${cfg.port}`];
  if (mysqlProductionAccess(cfg) === 'read') parts.push('Read-only');
  if (effectiveSsl(cfg) && cfg.tlsServerName) parts.push(`TLS certificate ${displayName(cfg.tlsServerName)}`);
  if (approval) {
    parts.push(`Configured login ${displayName(cfg.user)}`);
    if (approval.role) parts.push(`${cfg.engine === 'postgres' ? 'Effective role' : 'Effective account'} ${displayName(approval.role)}`);
    else if (cfg.engine !== 'postgres') parts.push('Effective account unverified');
    if (approval.loginRoles) parts.push(`Roles at login ${displayName(approval.loginRoles)}`);
  }
  if (cfg.engine === 'postgres') {
    const configured = cfg.database || cfg.user;
    parts.push(`${!database && (context === 'transaction' || context === 'statement' || context === 'session') ? 'Configured database' : 'Database'} ${displayName(database ?? configured)}`);
    if (database && database !== configured) parts.push(`Configured database ${displayName(configured)}`);
    if (context === 'session') parts.push('Current SQL session');
    else if (context !== 'database') parts.push(context === 'transaction' ? 'Current transaction' : `Schema ${schema ? displayName(schema) : '(none)'}`);
  } else {
    parts.push(context === 'transaction' ? 'Current transaction' : `Database ${schema ? displayName(schema) : '(none)'}`);
  }
  return parts.join(' · ') + (context === 'statement' ? ' (session default)' : '');
}

export function commandMessage(result: Pick<Result, 'affected' | 'changed' | 'command'>): string {
  if (result.affected === undefined) return result.command || 'OK';
  const rows = result.changed === undefined ? 'affected' : `matched, ${result.changed} changed`;
  return `${result.command ? result.command + ' · ' : ''}${result.affected} row(s) ${rows}`;
}
