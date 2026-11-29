'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { trustStorage } = require('./trusted-storage.cjs');
const { ProfileStore } = require('../src/profile-store.ts');
const { SecretCleanupStore } = require('../src/secret-cleanup-store.ts');

function storage(t) {
  const path = mkdtempSync(join(tmpdir(), 'db-client-profiles-'));
  trustStorage(path);
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

async function assertCompacted(store, id, path) {
  const expected = { id };
  const payload = () => JSON.parse(readFileSync(path, 'utf8'));
  if (process.platform === 'win32') {
    for (let retry = 0; retry < 20 && payload().cfg; retry++) {
      await delay(25);
      store.read(id);
    }
  }
  assert.deepEqual(payload(), expected);
}

test('profile compaction removes superseded settings but retains revision fences', async t => {
  const path = storage(t);
  const store = new ProfileStore(path);
  for (let revision = 1; revision <= 12; revision++) {
    store.publish('profile', revision, { id: 'profile', profileRevision: revision, passwordKey: `secret-${revision}` });
  }

  const key = createHash('sha256').update('profile').digest('hex');
  const directory = join(path, 'connection-profiles', key);
  assert.equal(store.read('profile').revision, 12);
  await assertCompacted(store, 'profile', join(directory, '1.json'));
  // Revision slots remain as CAS fences; only their sensitive JSON payloads are compacted.
  assert.equal(readdirSync(directory).filter(name => /^\d+\.json$/.test(name)).length, 12);
  assert.throws(() => store.publish('profile', 1, { id: 'profile', profileRevision: 1 }), /saved connection changed/);
});

test('legacy cleanup never redacts a revision newer than its observed successor', t => {
  const path = storage(t);
  const store = new ProfileStore(path);
  store.publish('profile', 1, { id: 'profile', profileRevision: 1, schema: 'old' });
  store.publish('profile', 2, { id: 'profile', profileRevision: 2, schema: 'current' });
  const key = createHash('sha256').update('profile').digest('hex');
  const directory = join(path, 'connection-profiles', key);
  writeFileSync(join(directory, '3.json'), JSON.stringify({ id: 'profile', cfg: { id: 'profile', profileRevision: 3, schema: 'future' } }));
  store.compactLegacy(directory, 'profile', 2);
  assert.match(readFileSync(join(directory, '3.json'), 'utf8'), /future/);
});

test('a single profile replacement drops the old schema payload or reports pending cleanup', async t => {
  const path = storage(t);
  const store = new ProfileStore(path);
  store.publish('profile', 1, { id: 'profile', profileRevision: 1, schema: 'old_schema' });
  const publication = store.publish('profile', 2, { id: 'profile', profileRevision: 2, schema: 'new_schema' });
  const key = createHash('sha256').update('profile').digest('hex');
  const previous = join(path, 'connection-profiles', key, '1.json');
  if (publication === 'compaction-pending') assert.equal(process.platform, 'win32');
  else assert.equal(publication, 'durable');
  await assertCompacted(store, 'profile', previous);
});

test('an uncertain profile publication preserves the last durable revision across readers', async t => {
  const path = storage(t);
  const store = new ProfileStore(path);
  const separateReader = new ProfileStore(path);
  const before = { id: 'profile', profileRevision: 1, production: true, passwordKey: 'old' };
  const next = { ...before, profileRevision: 2, production: false, passwordKey: 'new' };
  const dir = join(path, 'connection-profiles', createHash('sha256').update(before.id).digest('hex'));
  assert.equal(store.publish(before.id, 1, before), 'durable');
  const open = fs.openSync;
  const fault = t.mock.method(fs, 'openSync', (filename, flags, ...args) => {
    if (filename === dir && flags === 'r') throw Object.assign(new Error('test directory flush failed'), { code: 'EIO' });
    return open(filename, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(store.publish(before.id, 2, next), 'uncertain');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '1.json'), 'utf8')).cfg, before);
    assert.throws(() => separateReader.read(before.id), /could not be confirmed on disk/i);
    assert.deepEqual(separateReader.list([before]), []);
    assert.equal(separateReader.legacyWasMigrated(before.id), false);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(separateReader.read(before.id).cfg, next);
  await assertCompacted(separateReader, before.id, join(dir, '1.json'));
});

test('compaction failure leaves the new profile confirmed and readable', t => {
  const path = storage(t);
  const store = new ProfileStore(path);
  const before = { id: 'profile', profileRevision: 1 };
  const next = { ...before, profileRevision: 2, production: true };
  store.publish(before.id, 1, before);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (source, target) => {
    if (target.endsWith('/1.json') || target.endsWith('\\1.json')) throw Object.assign(new Error('test compaction failed'), { code: 'EIO' });
    return rename(source, target);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(store.publish(before.id, 2, next), 'compaction-pending');
    assert.deepEqual(new ProfileStore(path).read(before.id).cfg, next);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
});

test('unsupported directory sync leaves an old witness and a visible replacement unconfirmed', t => {
  const path = storage(t);
  const before = { id: 'profile', profileRevision: 1, production: false, passwordKey: 'old' };
  const next = { ...before, profileRevision: 2, production: true, passwordKey: 'new' };
  assert.equal(new ProfileStore(path).publish(before.id, 1, before), 'durable');
  const dir = join(path, 'connection-profiles', createHash('sha256').update(before.id).digest('hex'));
  writeFileSync(join(dir, '.durable'), '1');
  trustStorage(path, false);

  const open = fs.openSync;
  const fault = t.mock.method(fs, 'openSync', (filename, flags, ...args) => {
    if (filename === dir && flags === 'r') throw Object.assign(new Error('test directory sync unsupported'), { code: 'EINVAL' });
    return open(filename, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    const store = new ProfileStore(path);
    assert.equal(store.read(before.id).confirmed, false);
    assert.equal(store.publish(before.id, 2, next), 'visible-only');
    assert.equal(store.legacyWasMigrated(before.id), false);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '1.json'), 'utf8')).cfg, before);

    // A new activation can only see the previous generation after the unconfirmed hard link is lost.
    rmSync(join(dir, '2.json'));
    const restarted = new ProfileStore(path);
    assert.equal(restarted.read(before.id).cfg.production, false);
    assert.equal(restarted.list([])[0].production, true);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
});

test('explicit review of a visible non-Production save applies only to its exact revision in this host', t => {
  const path = storage(t);
  const before = { id: 'profile', profileRevision: 1, production: false, passwordKey: 'old' };
  const writer = new ProfileStore(path, true);
  assert.equal(writer.publish(before.id, 1, before), 'visible-only');
  assert.equal(writer.list([])[0].production, true);
  writer.reviewVisible(before);
  assert.equal(writer.list([])[0].production, false);

  const other = new ProfileStore(path, true);
  assert.equal(other.list([])[0].production, true);
  const next = { ...before, profileRevision: 2, production: false, passwordKey: 'new' };
  assert.equal(other.publish(before.id, 2, next), 'visible-only');
  assert.equal(writer.list([])[0].production, true);
  const dir = join(path, 'connection-profiles', createHash('sha256').update(before.id).digest('hex'));
  rmSync(join(dir, '2.json'));
  assert.equal(writer.list([])[0].production, true);
});

test('a fresh reader withholds saved routing attestations until the exact Production profile is reviewed', t => {
  const path = storage(t);
  const publisher = new ProfileStore(path, true);
  const before = { id: 'profile', profileRevision: 1, production: true, postgresSessionAffinity: 'isolated' };
  const next = { ...before, profileRevision: 2, postgresSessionAffinity: undefined, mysqlCancellationRoute: 'pinned' };
  assert.equal(publisher.publish(before.id, 1, before), 'visible-only');
  publisher.reviewVisible(before);
  assert.equal(publisher.list([])[0].postgresSessionAffinity, 'isolated');

  const reader = new ProfileStore(path, true);
  assert.equal(reader.read(before.id).cfg.postgresSessionAffinity, 'isolated');
  assert.equal(reader.list([])[0].postgresSessionAffinity, undefined);
  assert.equal(reader.publish(next.id, 2, next), 'visible-only');
  assert.equal(reader.list([])[0].mysqlCancellationRoute, undefined);
  reader.reviewVisible(next);
  assert.equal(reader.list([])[0].mysqlCancellationRoute, 'pinned');
  assert.equal(publisher.list([])[0].mysqlCancellationRoute, undefined);
});

test('cleanup keeps both credential generations with an unconfirmed successor or cleanup namespace', async t => {
  const path = storage(t);
  const profiles = new ProfileStore(path, true);
  const cleanup = new SecretCleanupStore(path);
  const oldKey = 'dbClient.credential.profile.old';
  const newKey = 'dbClient.credential.profile.new';
  const keys = new Set([oldKey, newKey]);
  const secrets = { delete: async key => keys.delete(key) };
  cleanup.enqueue('profile', oldKey, 2, 'old');
  const staged = cleanup.begin('profile', newKey, 'new');
  assert.equal(profiles.publish('profile', 2, { id: 'profile', profileRevision: 2, production: true, passwordKey: 'new' }), 'visible-only');
  cleanup.markPending(staged);
  await cleanup.retry(id => {
    const { revision, cfg, confirmed } = profiles.read(id);
    return { revision, confirmed, keys: [`dbClient.credential.profile.${cfg.passwordKey}`] };
  }, secrets);
  assert.deepEqual([...keys], [oldKey, newKey]);
  const weakLedger = new SecretCleanupStore(path, true);
  await weakLedger.retry(() => ({ revision: 2, confirmed: true, keys: [newKey] }), secrets);
  assert.deepEqual([...keys], [oldKey, newKey]);
});

test('the desktop vscode-userdata scheme uses the native backing-volume checks', () => {
  const { unverifiedStorageUri } = require('../src/private-file.ts');
  assert.equal(unverifiedStorageUri({ scheme: 'vscode-userdata' }, true), false);
  assert.equal(unverifiedStorageUri({ scheme: 'file' }, true), false);
  assert.equal(unverifiedStorageUri({ scheme: 'vscode-userdata' }, false), true);
  assert.equal(unverifiedStorageUri({ scheme: 'vscode-userdata', authority: 'other-host' }, true), true);
  assert.equal(unverifiedStorageUri({ scheme: 'file', authority: 'file-server' }, true), true);
  assert.equal(unverifiedStorageUri({ scheme: 'vscode-remote' }, true), true);
});
