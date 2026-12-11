import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import { open } from '../../src/drivers.ts';
import { readCa } from '../../src/private-ca.ts';
import { MySqlSessionMismatchError, MySqlSessionUnavailableError } from '../../src/connection-error.ts';
import { verifyReportingRoute } from './mysql-staging.mjs';

test('MySQL staging rehearsal accepts a verified direct route with a restricted login', async () => {
  const ca = process.env.DBCLIENT_TEST_MYSQL_CA;
  const { fingerprint } = await readCa(ca);
  await verifyReportingRoute({ host: '127.0.0.1', port: process.env.DBCLIENT_TEST_MYSQL_PORT,
    database: 'shop', user: 'fixture_readonly', password: process.env.DBCLIENT_TEST_READONLY_PASSWORD,
    expectedAccount: 'fixture_readonly@%', expectedRoles: 'NONE', tlsServerName: 'localhost', ca, caFingerprint: fingerprint });
});

// Real TLS to the local proxy, using the disposable reporting account only. First establish
// that the backend is reachable so a broken fixture cannot count as a successful refusal.
test('ProxySQL: production refuses a multiplexed route without the original session identity', async () => {
  const port = Number(process.env.DBCLIENT_TEST_PROXYSQL_PORT);
  const password = process.env.DBCLIENT_TEST_READONLY_PASSWORD;
  const ca = process.env.DBCLIENT_TEST_MYSQL_CA;
  assert.ok(port && password && ca && process.env.DBCLIENT_TEST_MARKER_USER);
  const { fingerprint, contents } = await readCa(ca);
  const cfg = { name: 'ProxySQL', id: 'proxy', engine: 'mysql', host: 'localhost', port, database: 'shop',
    production: true, user: 'fixture_readonly', ssl: true, ca, caFingerprint: fingerprint };
  let baseline;
  for (let i = 0; !baseline; i++) {
    try {
      baseline = await mysql.createConnection({ host: cfg.host, port, user: cfg.user, password,
        ssl: { ca: contents, verifyIdentity: true }, connectTimeout: 3000 });
    } catch (error) {
      if (i >= 20 || error.code !== 'ECONNREFUSED') throw error;
      await sleep(250);
    }
  }
  try {
    const [rows] = await baseline.query('SELECT COUNT(*) AS n FROM shop.customer');
    assert.ok(Number(rows[0].n) >= 0);
  } finally { await baseline.end(); }
  await assert.rejects(async () => {
    const session = await open(cfg, password);
    try {
      const helper = await open(cfg, password);
      try { await session.schemaForConfirmation(helper); }
      finally { await helper.close(); }
    } finally { await session.close(); }
  }, error => error instanceof MySqlSessionMismatchError || error instanceof MySqlSessionUnavailableError);
});
