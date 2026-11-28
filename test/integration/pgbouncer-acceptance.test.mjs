/*
 * Real PgBouncer regression for PostgreSQL session and transaction pools.
 *
 * The test is intentionally opt-in: the release runner supplies PGBOUNCER_BIN
 * on Linux. The existing integration fixture owns PostgreSQL; PgBouncer only
 * gets a private Unix socket and disposable credentials for this run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { open } from '../../src/drivers.ts';
import { postgresIsolationApproval, requirePostgresUserStatement } from '../../src/operation-target.ts';

const env = process.env;
const pgbouncerBin = env.PGBOUNCER_BIN;
const fixtureReady = Boolean(env.DBCLIENT_TEST_POSTGRES_PORT && env.DBCLIENT_TEST_MARKER_USER &&
  env.DBCLIENT_TEST_MARKER_PASSWORD && env.DBCLIENT_TEST_POSTGRES_CA);

test('PostgreSQL session and transaction pools honor the approval boundary', {
  timeout: 60_000,
  skip: !pgbouncerBin && 'Set PGBOUNCER_BIN to enable the standalone pool acceptance test.',
}, async () => {
  assert.ok(fixtureReady, 'the disposable PostgreSQL fixture must be running');
  // Keep the PostgreSQL Unix-socket pathname within the OS limit even when the UI fixture uses a long TMPDIR.
  const root = await mkdtemp('/tmp/dbclient-pgbouncer-');
  const authFile = join(root, 'userlist.txt');
  const user = env.DBCLIENT_TEST_MARKER_USER;
  const password = env.DBCLIENT_TEST_MARKER_PASSWORD;
  const postgresPort = Number(env.DBCLIENT_TEST_POSTGRES_PORT);
  const caFile = env.DBCLIENT_TEST_POSTGRES_CA;
  assert.match(user, /^dbm_[a-f0-9]{24}$/);
  assert.match(password, /^[a-f0-9]{64}$/);
  assert.ok(Number.isInteger(postgresPort) && postgresPort > 0 && postgresPort < 65536);
  assert.ok(existsSync(caFile), `PostgreSQL CA file does not exist: ${caFile}`);
  await writeFile(authFile, `"${user}" "${password}"\n`, { mode: 0o600 });

  try {
    for (const mode of ['session', 'transaction']) {
      const instance = await startPgBouncer(root, authFile, mode, postgresPort, caFile, pgbouncerBin);
      try {
        await exercisePool(instance.socketDir, mode, user);
      } finally {
        await instance.stop();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

async function startPgBouncer(root, authFile, mode, postgresPort, caFile, bin) {
  const instanceRoot = join(root, mode);
  const socketDir = join(instanceRoot, 'socket');
  const config = join(instanceRoot, 'pgbouncer.ini');
  const log = join(instanceRoot, 'pgbouncer.log');
  const pidfile = join(instanceRoot, 'pgbouncer.pid');
  const socket = join(socketDir, '.s.PGSQL.6432');
  const database = `shop = host=127.0.0.1 port=${postgresPort} dbname=shop`;
  await mkdir(socketDir, { recursive: true, mode: 0o700 });
  await writeFile(config, `[databases]\n${database}\n\n[pgbouncer]\n` +
    // Omitting listen_addr keeps the pooler on its private Unix socket only.
    `listen_port = 6432\nunix_socket_dir = ${socketDir}\nunix_socket_mode = 0700\n` +
    // The owner-only socket admits a passwordless client for the listed fixture user.
    // PgBouncer uses the marker password from auth_file for its verified TLS backend connection.
    `auth_type = trust\nauth_file = ${authFile}\npool_mode = ${mode}\n` +
    `default_pool_size = 1\nmax_client_conn = 8\nserver_reset_query = DISCARD ALL\nserver_reset_query_always = 1\n` +
    // The fixture's PostgreSQL endpoint already has TLS enabled; require it on
    // the disposable local pool-to-server hop without trusting a new endpoint.
    `server_tls_sslmode = verify-full\nserver_tls_ca_file = ${caFile}\n` +
    `logfile = ${log}\npidfile = ${pidfile}\n`, { mode: 0o600 });

  const child = spawn(bin, [config], { stdio: 'ignore' });
  let spawnError;
  child.once('error', error => { spawnError = error; });
  const stopped = new Promise(resolve => child.once('close', resolve));
  const stop = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try { await stopped; } finally { clearTimeout(force); }
  };
  try {
    await waitFor(() => {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode) throw new Error(`PgBouncer (${mode}) exited before creating its socket.`);
      return existsSync(socket);
    }, `PgBouncer ${mode} socket`);
    return { socketDir, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function exercisePool(socket, mode, user) {
  const cfg = {
    id: `pgbouncer-${mode}`,
    name: `PgBouncer ${mode}`,
    engine: 'postgres',
    host: socket,
    port: 6432,
    user,
    database: 'shop',
    ssl: false,
    production: true,
  };
  const d = await open(cfg, '');
  let sessionBackend;
  try {
    assert.equal((await d.query('SELECT current_database()')).rows[0][0], 'shop');
    assert.equal(await d.transactionStatus(), 'idle');
    if (mode === 'session') sessionBackend = await exerciseSessionPool(d, cfg);
    else await exerciseTransactionPool(d, cfg);
  } finally {
    await d.close();
  }
  if (mode === 'session') await assertBackendReset(cfg, sessionBackend);
}

async function exerciseSessionPool(d, cfg) {
  const verified = { ...cfg, postgresSessionAffinity: postgresIsolationApproval(cfg) };
  const marker = 'dbclient-session-pool-probe';
  const sql = "SELECT pg_catalog.set_config('application_name', $1, false)";
  requirePostgresUserStatement(verified, sql);
  await d.query(sql, [marker]);
  assert.equal((await d.query('SHOW application_name')).rows[0][0], marker);
  const pid = String((await d.query('SELECT pg_backend_pid()')).rows[0][0]);
  assert.equal(String((await d.query('SELECT pg_backend_pid()')).rows[0][0]), pid);

  const previousLockTimeout = (await d.query('SHOW lock_timeout')).rows[0][0];
  await d.query('BEGIN READ ONLY');
  await d.configureMetadata?.(true);
  assert.equal((await d.query('SHOW lock_timeout')).rows[0][0], '5s');
  await d.query('ROLLBACK');
  assert.equal((await d.query('SHOW lock_timeout')).rows[0][0], previousLockTimeout);
  return pid;
}

async function exerciseTransactionPool(d, cfg) {
  // The driver exercises Workbench's internal read-only catalog transaction.
  // User statements have a separate production admission check.
  const marker = 'dbclient-transaction-pool-probe';
  await d.query('BEGIN READ ONLY');
  const pid = String((await d.query('SELECT pg_backend_pid()')).rows[0][0]);
  await d.configureMetadata?.(true);
  assert.equal((await d.query('SHOW lock_timeout')).rows[0][0], '5s');
  await d.query(`SET LOCAL application_name = '${marker}'`);
  assert.equal((await d.query('SHOW application_name')).rows[0][0], marker);
  assert.equal(String((await d.query('SELECT pg_backend_pid()')).rows[0][0]), pid);
  requirePostgresUserStatement(cfg, 'SELECT 1');
  for (const sql of ["SELECT pg_catalog.set_config('application_name', 'fixture', false)",
    'SELECT * FROM information_schema.tables', 'PREPARE dbclient_fixture_plan AS SELECT 1', 'LISTEN dbclient_fixture_events']) {
    assert.throws(() => requirePostgresUserStatement(cfg, sql), /verified endpoint session/i, sql);
  }
  // A second client must receive a clean backend even if another client of this
  // fixture used a persistent setting. Workbench rejected the opaque SQL above.
  await d.query("SET lock_timeout = '700ms'");
  await d.query('COMMIT');
  await assertBackendReset(cfg, pid);
}

async function assertBackendReset(cfg, pid) {
  const next = await open(cfg, '');
  try {
    await next.query('BEGIN READ ONLY');
    assert.equal(String((await next.query('SELECT pg_backend_pid()')).rows[0][0]), pid);
    assert.equal((await next.query('SHOW lock_timeout')).rows[0][0], '0');
    assert.doesNotMatch((await next.query('SHOW application_name')).rows[0][0], /^dbclient-(?:session|transaction)-pool-probe$/);
    assert.equal((await next.query('SHOW default_transaction_read_only')).rows[0][0], 'off');
    await next.query('ROLLBACK');
  } finally { await next.close(); }
}

async function waitFor(check, label, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
