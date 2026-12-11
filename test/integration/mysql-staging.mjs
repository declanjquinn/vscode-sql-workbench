import assert from 'node:assert/strict';
import { open } from '../../src/drivers.ts';

// Shared by the disposable direct-server test and the opt-in managed staging check.
// No use of the Docker fixture launcher, admin credentials, application tables or DDL.
export async function verifyReportingRoute(settings) {
  const { host, user, password, database, expectedAccount, expectedRoles, tlsServerName, ca, caFingerprint } = settings;
  const port = Number(settings.port ?? 3306);
  assert.ok(host && !host.startsWith('/') && user && password && database && expectedAccount,
    'Provide a staging TCP host, database, reporting login, password and expected account.');
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid staging port.');
  assert.equal(Boolean(ca), Boolean(caFingerprint), 'Supply the private CA path and independently approved SHA-256 together.');
  const cfg = { engine: 'mysql', id: 'staging', name: 'Staging rehearsal', production: true,
    host, port, database, user, ssl: true, tlsServerName, ca, caFingerprint };
  const session = await open(cfg, password);
  try {
    assert.ok(session.mysqlAccount?.role === expectedAccount, 'Unexpected MySQL account.');
    assert.ok(session.mysqlAccount.loginRoles === expectedRoles, 'Unexpected active MySQL roles at login.');
    const helper = await open(cfg, password);
    try {
      const verify = async () => assert.ok(await session.schemaForConfirmation(helper) === database, 'Unexpected staging database.');
      await verify();
      assert.equal(Number((await session.query('SELECT 1')).rows[0]?.[0]), 1);
      await verify();
    } finally { await helper.close(); }
  } finally { await session.close(); }
}
