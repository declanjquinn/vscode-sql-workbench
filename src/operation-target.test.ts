import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandMessage, connectionTarget, credentialTarget, displayName, displaySql, effectiveSsl, endpointTarget, hasPostgresSessionAffinity, matchesQueryBinding, mysqlGridProofRequired,
  hasMySqlCancellationRoute, mysqlCancellationApproval, mysqlProductionAccess, mysqlWriteApproval, requireMySqlUserStatement, sameRetainedTarget, postgresIsolationApproval, requirePostgresUserStatement,
  requireApprovedTransport, requireTrustedSocket, socketOwnerApproval, targetLabel, trustedSocketOwner } from './operation-target.ts';
import type { ConnConfig } from './drivers.ts';

const profile: ConnConfig = {
  id: 'local', name: 'Warehouse', engine: 'mysql', host: '127.0.0.1', port: 3306,
  user: 'reader', database: 'starting_database', production: true,
};

test('confirmation SQL keeps its layout but shows hidden and text-direction characters', () => {
  assert.equal(displaySql('SELECT 1\r\n\tFROM t'), 'SELECT 1\r\n\tFROM t');
  assert.equal(displaySql('SELECT\r1'), 'SELECT\\u{d}1');
  assert.equal(displaySql('DELETE FROM orders /*‮⁦ WHERE id = 42⁩*/\u0000 '),
    'DELETE FROM orders /*\\u{202e}\\u{2066} WHERE id = 42\\u{2069}*/\\u{0}\\u{2028}');
});

test('a literal Unicode escape remains distinguishable from a hidden character in production prompts', () => {
  for (const display of [displayName, displaySql]) {
    assert.equal(display('tenant\u200b'), 'tenant\\u{200b}');
    assert.equal(display('tenant\\u{200b}'), 'tenant\\u{5c}u{200b}');
    assert.notEqual(display('[tenant](west)'), display('[tenant] (west)'));
    assert.equal(display('literal\\path'), 'literal\\path');
  }
});

test('target labels use the confirmed database and visibly distinguish production profiles', () => {
  assert.equal(targetLabel(profile, 'selected_database'), 'Production · Warehouse · 127.0.0.1:3306 · Read-only · Database selected_database');
  assert.equal(targetLabel({ ...profile, production: false }, 'selected_database'),
    'Connection · Warehouse · 127.0.0.1:3306 · Database selected_database');
  assert.equal(targetLabel(profile), 'Production · Warehouse · 127.0.0.1:3306 · Read-only · Database (none)');
  assert.match(targetLabel(profile, 'selected_database', 'statement', undefined, { role: 'owner@localhost' }),
    /Configured login reader · Effective account owner@localhost/);
});

for (const engine of ['mysql', 'mariadb'] as const) test(`production ${engine} defaults to reporting and binds write approval to one endpoint`, () => {
  const read = { ...profile, engine, ssl: true };
  const write = { ...read, mysqlWriteApproval: mysqlWriteApproval(read) };
  assert.equal(mysqlProductionAccess(read), 'read');
  assert.equal(mysqlProductionAccess(write), 'write');
  assert.equal(sameRetainedTarget(read, write), false);
  assert.equal(sameRetainedTarget(read, { ...read, production: false }), false);
  assert.equal(matchesQueryBinding(write, connectionTarget(read)), true);
  for (const change of [{ host: 'db.example' }, { port: 3307 }, { user: 'report' }, { database: 'other' },
    { caFingerprint: 'another' }, { tlsServerName: 'db.example' }]) {
    assert.equal(mysqlProductionAccess({ ...write, ...change }), 'read');
  }
  for (const sql of ['SELECT COUNT(*) FROM t', 'WITH items AS (SELECT id FROM t) SELECT * FROM items', 'SHOW TABLES', 'USE shop', 'ROLLBACK']) {
    requireMySqlUserStatement(read, sql);
  }
  for (const sql of ['UPDATE t SET a=1', 'START TRANSACTION READ WRITE', 'CALL report()', 'SET ROLE ALL', 'COMMIT',
    'DELETE FROM t', 'CREATE TABLE a (id INT)', 'SELECT * FROM t FOR UPDATE', 'SELECT 1 INTO @a',
    'SELECT 1; SELECT 2', 'SELECT /*+ MAX_EXECUTION_TIME(600000) */ 1', 'WITH q AS (SELECT 1) DELETE FROM t',
    'SET STATEMENT tx_read_only=0 FOR DELETE FROM t', 'ANALYZE DELETE FROM t']) {
    assert.throws(() => requireMySqlUserStatement(read, sql), /read-only/);
    requireMySqlUserStatement(write, sql);
  }
});

test('PostgreSQL labels distinguish the login database, selected schema and transaction controls', () => {
  const cfg = { ...profile, engine: 'postgres' as const, host: '::1', port: 5432, database: undefined };
  assert.equal(targetLabel(cfg, 'analytics'), 'Production · Warehouse · [::1]:5432 · Database reader · Schema analytics');
  assert.match(targetLabel({ ...cfg, database: 'inventory' }, undefined, 'transaction'), /Configured database inventory · Current transaction$/);
  assert.match(targetLabel(cfg, 'analytics', 'statement'), /Schema analytics \(session default\)$/);
  assert.equal(targetLabel({ ...cfg, database: 'warehouse_alias' }, 'analytics', 'statement', 'inventory'),
    'Production · Warehouse · [::1]:5432 · Database inventory · Configured database warehouse_alias · Schema analytics (session default)');
  assert.match(targetLabel({ ...cfg, database: 'inventory' }, undefined, 'transaction', 'inventory'), /Database inventory · Current transaction$/);
});

test('query history preserves the server transaction outcome and affected-row count', () => {
  const empty = { rows: [], fields: [], raw: [] };
  assert.equal(commandMessage({ ...empty, command: 'ROLLBACK' }), 'ROLLBACK');
  assert.equal(commandMessage({ ...empty, command: 'COMMIT' }), 'COMMIT');
  assert.equal(commandMessage({ ...empty, affected: 3, changed: 0 }), '3 row(s) matched, 0 changed');
  assert.equal(commandMessage({ ...empty, command: 'UPDATE', affected: 0 }), 'UPDATE · 0 row(s) affected');
});

test('saved remote connections default to verified TLS and keep their legacy query bindings', () => {
  const remote = { ...profile, host: 'db.example' };
  const plaintext = { ...remote, ssl: false };
  assert.equal(effectiveSsl(remote), true);
  assert.equal(effectiveSsl(plaintext), false);
  assert.equal(credentialTarget(remote), credentialTarget({ ...remote, ssl: true }));
  assert.notEqual(credentialTarget(remote), credentialTarget(plaintext));
  assert.equal(matchesQueryBinding(remote, connectionTarget(plaintext)), true);
  assert.equal(matchesQueryBinding({ ...remote, ssl: true }, connectionTarget(plaintext)), false);
  for (const host of ['localhost', '127.0.0.2', '::1', '/var/run/postgresql']) {
    assert.equal(effectiveSsl({ host }), false);
    assert.equal(effectiveSsl({ host, ssl: true }), true);
  }
  // `localhost.` skips the hosts file and is resolved through DNS, so it is not known to be this machine.
  assert.equal(effectiveSsl({ host: 'localhost.' }), true);
  assert.equal(effectiveSsl({ host: '//fileserver/pipe/db' }), true);
});

test('remote MySQL and MariaDB grids require table proof even on an unmarked profile', () => {
  for (const engine of ['mysql', 'mariadb'] as const) {
    assert.ok(mysqlGridProofRequired({ engine, host: 'db.example', production: false }));
    assert.ok(mysqlGridProofRequired({ engine, host: 'localhost', production: true }));
    assert.equal(mysqlGridProofRequired({ engine, host: '127.0.0.1' }), false);
  }
});

test('every endpoint needs a Production choice and remote endpoints require verified TLS', () => {
  const host = 'db.example';
  for (const ssl of [false, true, undefined]) {
    assert.throws(() => requireApprovedTransport({ host, ssl }), /no saved Production setting/i);
  }
  for (const production of [false, true]) {
    assert.throws(() => requireApprovedTransport({ host, ssl: false, production }), /verified TLS/i);
    requireApprovedTransport({ host, ssl: true, production });
    requireApprovedTransport({ host, production });
  }
  for (const host of ['localhost', '127.0.0.1', '::1', '/var/run/postgresql']) {
    for (const ssl of [false, true, undefined]) {
      assert.throws(() => requireApprovedTransport({ host, ssl }), /no saved Production setting/i);
    }
    requireApprovedTransport({ host, ssl: false, production: false });
    if (host.startsWith('/')) {
      assert.throws(() => requireApprovedTransport({ host, production: true }), /saved SSL choice/i);
      requireApprovedTransport({ host, ssl: false, production: true }, '');
      assert.throws(() => requireApprovedTransport({ host, ssl: false, production: true }, 'fixture'), /requires verified TLS to use a password/i);
      assert.throws(() => requireApprovedTransport({ host, ssl: true, production: true }), /TLS certificate hostname/i);
      requireApprovedTransport({ host, ssl: true, production: true, tlsServerName: 'db.example' }, 'fixture');
      continue;
    } else assert.throws(() => requireApprovedTransport({ host, ssl: false, production: true }), /production TCP.*verified TLS/i);
    requireApprovedTransport({ host, ssl: true, production: true });
  }
});

test('forwarded TLS certificate names are part of the credential target', () => {
  const forwarded = { ...profile, host: '127.0.0.1', ssl: true, tlsServerName: 'db.example' };
  assert.notEqual(credentialTarget(forwarded), credentialTarget({ ...forwarded, tlsServerName: 'other.example' }));
  assert.notEqual(credentialTarget(forwarded), credentialTarget({ ...forwarded, tlsServerName: undefined }));
  assert.match(targetLabel(forwarded), /TLS certificate db\.example/);
});

test('MySQL cancellation routing is explicit and retires old sessions without moving saved query bindings', () => {
  for (const engine of ['mysql', 'mariadb'] as const) {
    const cfg = { ...profile, engine, ssl: true };
    const verified = { ...cfg, mysqlCancellationRoute: mysqlCancellationApproval(cfg) };
    assert.equal(hasMySqlCancellationRoute(cfg), false);
    assert.equal(hasMySqlCancellationRoute({ ...cfg, mysqlCancellationRoute: endpointTarget(cfg) }), false);
    assert.equal(hasMySqlCancellationRoute(verified), true);
    assert.equal(hasMySqlCancellationRoute({ ...verified, name: 'Renamed' }), true);
    assert.equal(sameRetainedTarget(cfg, verified), false);
    assert.equal(matchesQueryBinding(verified, connectionTarget(cfg)), true);
    for (const change of [{ engine: 'postgres' as const }, { host: 'new-proxy.example' }, { port: 3307 },
      { user: 'different-login' }, { database: 'other' }, { caFingerprint: 'new-issuer' }]) {
      assert.equal(hasMySqlCancellationRoute({ ...verified, ...change }), false);
    }
  }
});

test('PostgreSQL session affinity is an explicit claim bound to the approved endpoint', () => {
  const pg = { ...profile, engine: 'postgres' as const, ssl: true, ca: '/ca.pem', caFingerprint: 'first' };
  assert.equal(hasPostgresSessionAffinity(pg), false);
  assert.equal(hasPostgresSessionAffinity({ ...pg, postgresSessionAffinity: endpointTarget(pg) }), false);
  const verified = { ...pg, postgresSessionAffinity: postgresIsolationApproval(pg) };
  assert.equal(hasPostgresSessionAffinity(verified), true);
  assert.equal(hasPostgresSessionAffinity({ ...verified, name: 'Renamed' }), true);
  for (const change of [{ host: 'other.example' }, { port: 6432 }, { database: 'other' }, { caFingerprint: 'second' }]) {
    assert.equal(hasPostgresSessionAffinity({ ...verified, ...change }), false);
  }
  assert.notEqual(credentialTarget(verified), credentialTarget({ ...verified, caFingerprint: 'second' }));
});

test('unverified production PostgreSQL permits simple probes and whole-transaction recovery', () => {
  const pg = { ...profile, engine: 'postgres' as const, production: true };
  for (const sql of ['SELECT 1', 'SHOW search_path', 'ROLLBACK WORK AND NO CHAIN']) requirePostgresUserStatement(pg, sql);
  for (const sql of ['SELECT value FROM inventory', 'SELECT public.read_summary()', 'BEGIN', 'COMMIT', 'ROLLBACK TO SAVEPOINT probe']) {
    assert.throws(() => requirePostgresUserStatement(pg, sql), /requires a verified endpoint session/i);
    requirePostgresUserStatement({ ...pg, production: false }, sql);
  }
});

test('a passwordless production socket must be a socket in a directory others cannot change', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'socket-owner-'));
  const server = createServer();
  try {
    const sock = join(dir, 'mysqld.sock');
    await new Promise<void>(resolve => server.listen(sock, resolve));
    const cfg: ConnConfig = { ...profile, host: sock, ssl: false };
    requireTrustedSocket(cfg);
    requireTrustedSocket({ ...cfg, production: false, host: join(dir, 'missing') });
    symlinkSync(sock, join(dir, 'link.sock'));
    assert.throws(() => requireTrustedSocket({ ...cfg, host: join(dir, 'link.sock') }), /not a socket/);
    writeFileSync(join(dir, 'file.sock'), '');
    assert.throws(() => requireTrustedSocket({ ...cfg, host: join(dir, 'file.sock') }), /not a socket/);
    chmodSync(dir, 0o777);
    assert.throws(() => requireTrustedSocket(cfg), /Another account can replace/);
    chmodSync(dir, 0o1777);
    requireTrustedSocket(cfg);
    // The approval names the uid and endpoint it was given for.
    assert.equal(trustedSocketOwner(cfg, 70), false);
    assert.equal(trustedSocketOwner({ ...cfg, socketOwner: socketOwnerApproval(cfg, 70) }, 70), true);
    assert.notEqual(socketOwnerApproval(cfg, 70), socketOwnerApproval({ ...cfg, port: 3307 }, 70));
    assert.notEqual(socketOwnerApproval(cfg, 70), socketOwnerApproval(cfg, 71));
  } finally {
    server.close();
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
