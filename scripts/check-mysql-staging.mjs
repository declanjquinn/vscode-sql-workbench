import test from 'node:test';
import { verifyReportingRoute } from '../test/integration/mysql-staging.mjs';

test('managed MySQL staging endpoint supports a reporting session and its helper', { timeout: 90_000 }, async () => {
  const get = name => process.env['DBCLIENT_STAGING_MYSQL_' + name];
  await verifyReportingRoute({
    host: get('HOST'), port: get('PORT'), database: get('DATABASE'), user: get('USER'), password: get('PASSWORD'),
    expectedAccount: get('ACCOUNT'), expectedRoles: get('ROLES'), tlsServerName: get('TLS_NAME'),
    ca: get('CA'), caFingerprint: get('CA_SHA256'),
  });
});
