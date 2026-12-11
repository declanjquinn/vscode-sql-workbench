'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { hostname, tmpdir } = require('node:os');
const { syncBuiltinESMExports } = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { trustStorage } = require('./trusted-storage.cjs');
const { UsedSessionStore } = require('../src/used-session-store.ts');

function workspace(t) {
  const path = mkdtempSync(join(tmpdir(), 'db-client-session-markers-'));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

test('desktop hosts retain independent profile and token markers in the same workspace', t => {
  const path = workspace(t);
  const first = new UsedSessionStore(path, {});
  const second = new UsedSessionStore(path, {});
  first.record('profiles', 'shared', true);
  first.record('tokens', 'shared-token', true);
  second.record('profiles', 'shared', true);
  second.record('profiles', 'second', true);
  second.record('tokens', 'shared-token', true);
  first.close();

  const recovery = new UsedSessionStore(path, {});
  assert.deepEqual(recovery.previous, { profiles: ['shared'], tokens: ['shared-token'] });
  recovery.record('profiles', 'shared', false);
  recovery.record('tokens', 'shared-token', false);
  recovery.acknowledgeSession('profiles', 'shared');
  recovery.acknowledgeSession('tokens', 'shared-token');
  second.close();

  const later = new UsedSessionStore(path, {});
  assert.deepEqual(later.previous.profiles.sort(), ['second', 'shared']);
  assert.deepEqual(later.previous.tokens, ['shared-token']);
  for (const profile of later.previous.profiles) {
    later.record('profiles', profile, false);
    later.acknowledgeSession('profiles', profile);
  }
  later.record('tokens', 'shared-token', false);
  later.acknowledgeSession('tokens', 'shared-token');
  assert.deepEqual(readdirSync(join(path, 'used-sql-sessions')), []);
});

test('a visible session marker must be flushed before a retry may use it', t => {
  const path = workspace(t);
  const writer = new UsedSessionStore(path, {});
  writer.record('profiles', 'first', true);
  const root = join(path, 'used-sql-sessions');
  const ownerDir = join(root, readdirSync(root)[0]);
  const open = fs.openSync;
  const fault = t.mock.method(fs, 'openSync', (filename, flags, ...args) => {
    if (filename === ownerDir && flags === 'r') throw Object.assign(new Error('test owner flush failed'), { code: 'EIO' });
    return open(filename, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writer.record('profiles', 'second', true), /test owner flush failed/);
    assert.throws(() => writer.record('profiles', 'second', true), /test owner flush failed/);
    assert.equal(readdirSync(ownerDir).filter(name => name.startsWith('profiles-')).length, 2);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  writer.record('profiles', 'second', true);
  writer.close();
  assert.deepEqual(new UsedSessionStore(path, {}).previous.profiles.sort(), ['first', 'second']);
});

test('Windows requests conservative recovery even with no visible markers', t => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const store = new UsedSessionStore(workspace(t), {});
    assert.deepEqual(store.previous, { profiles: [], tokens: [] });
    assert.equal(store.conservativeRecovery, true);
  } finally { Object.defineProperty(process, 'platform', original); }
});

test('a lost rename on an unverified backing volume still requires review after restart', { skip: process.platform !== 'linux' }, t => {
  const path = workspace(t);
  const statfs = fs.statfsSync;
  const remote = t.mock.method(fs, 'statfsSync', (filename, ...args) => {
    if (filename === path || filename.startsWith(path + '/')) return { type: 0x6969 }; // NFS
    return statfs(filename, ...args);
  });
  syncBuiltinESMExports();
  try {
    const writer = new UsedSessionStore(path, {});
    assert.equal(writer.conservativeRecovery, true);
    writer.record('profiles', 'profile', true);
    writer.close();

    const root = join(path, 'used-sql-sessions');
    const owner = join(root, readdirSync(root)[0]);
    const file = readdirSync(owner).find(name => name.startsWith('profiles-'));
    rmSync(join(owner, file)); // Model loss of a rename after the filesystem acknowledged sync.
    const restarted = new UsedSessionStore(path, {});
    assert.deepEqual(restarted.previous, { profiles: [], tokens: [] });
    assert.equal(restarted.conservativeRecovery, true);
  } finally { remote.mock.restore(); syncBuiltinESMExports(); }
});

test('unsupported directory sync enables conservative review even on a recognized volume', t => {
  const path = workspace(t);
  trustStorage(path);
  const writer = new UsedSessionStore(path, {});
  assert.equal(writer.conservativeRecovery, false);
  trustStorage(path, false);
  const ownerRoot = join(path, 'used-sql-sessions');
  const open = fs.openSync;
  const fault = t.mock.method(fs, 'openSync', (filename, flags, ...args) => {
    if (typeof filename === 'string' && (filename === path || filename.startsWith(ownerRoot)) && flags === 'r') {
      throw Object.assign(new Error('test directory sync unsupported'), { code: 'EINVAL' });
    }
    return open(filename, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    writer.record('profiles', 'profile', true);
    assert.equal(writer.conservativeRecovery, true);
    writer.close();
    rmSync(ownerRoot, { recursive: true });
    const restarted = new UsedSessionStore(path, {});
    assert.deepEqual(restarted.previous, { tokens: [], profiles: [] });
    assert.equal(restarted.conservativeRecovery, true);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
});

test('legacy migration and each saved copy retain separate loss acknowledgements', t => {
  const path = workspace(t);
  const old = { tokens: ['old-token'], profiles: ['shared'] };
  const recovery = new UsedSessionStore(path, old);
  assert.deepEqual(recovery.previous, old);
  recovery.retainBindingLoss('old-token', 'file:///first.sql');
  recovery.retainBindingLoss('old-token', 'file:///second.sql');
  recovery.record('tokens', 'old-token', false);
  recovery.acknowledgeToken('old-token', 'file:///first.sql');
  recovery.acknowledgeBinding('old-token', 'file:///first.sql');
  recovery.record('profiles', 'shared', false);
  recovery.acknowledgeSession('profiles', 'shared');

  const restart = new UsedSessionStore(path, old);
  assert.deepEqual(restart.previous, { tokens: [], profiles: [] });
  assert.equal(restart.hasBindingLoss('old-token', 'file:///first.sql'), false);
  assert.equal(restart.hasBindingLoss('old-token', 'file:///second.sql'), true);
  restart.acknowledgeBinding('old-token', 'file:///second.sql');
  assert.equal(new UsedSessionStore(path, old).hasBindingLoss('old-token', 'file:///second.sql'), false);
});

test('an unverifiable owner is reported without clearing its recovery markers', t => {
  const path = workspace(t);
  const directory = join(path, 'used-sql-sessions', randomUUID());
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'owner'), JSON.stringify({ host: hostname() + '.other', pid: process.pid }));
  const hash = createHash('sha256').update('profile').digest('hex');
  writeFileSync(join(directory, 'profiles-' + hash), 'profile');

  const recovery = new UsedSessionStore(path, {});
  assert.deepEqual(recovery.previous.profiles, ['profile']);
  recovery.record('profiles', 'profile', false);
  assert.deepEqual(new UsedSessionStore(path, {}).previous.profiles, ['profile']);
});

test('a reused Linux PID cannot suppress an old owner’s warning', { skip: process.platform !== 'linux' }, t => {
  const path = workspace(t);
  const directory = join(path, 'used-sql-sessions', randomUUID());
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'owner'), JSON.stringify({ host: hostname(), pid: process.ppid, instance: 'old-boot:1' }));
  const hash = createHash('sha256').update('profile').digest('hex');
  writeFileSync(join(directory, 'profiles-' + hash), 'profile');

  const recovery = new UsedSessionStore(path, {});
  assert.deepEqual(recovery.previous.profiles, ['profile']);
  recovery.record('profiles', 'profile', false);
  recovery.acknowledgeSession('profiles', 'profile');
  assert.deepEqual(new UsedSessionStore(path, {}).previous.profiles, []);
});

test('acknowledging one retired owner leaves a sibling owner warning', t => {
  const path = workspace(t);
  const first = new UsedSessionStore(path, {});
  const second = new UsedSessionStore(path, {});
  first.record('profiles', 'shared', true);
  first.record('tokens', 'shared-token', true);
  second.record('profiles', 'shared', true);
  second.record('tokens', 'shared-token', true);
  first.close();
  second.close();

  const recovery = new UsedSessionStore(path, {});
  recovery.record('profiles', 'shared', false);
  recovery.record('tokens', 'shared-token', false);
  assert.deepEqual(new UsedSessionStore(path, {}).previous, { profiles: ['shared'], tokens: ['shared-token'] });
  recovery.acknowledgeSession('profiles', 'shared');
  recovery.acknowledgeSession('tokens', 'shared-token');
  const sibling = new UsedSessionStore(path, {});
  assert.deepEqual(sibling.previous, { profiles: ['shared'], tokens: ['shared-token'] });
  sibling.record('profiles', 'shared', false);
  sibling.record('tokens', 'shared-token', false);
  sibling.acknowledgeSession('profiles', 'shared');
  sibling.acknowledgeSession('tokens', 'shared-token');
  assert.deepEqual(new UsedSessionStore(path, {}).previous, { profiles: [], tokens: [] });
});

test('a live loss leaves a sibling owner that retired after this reader started for the next reader', t => {
  const path = workspace(t);
  const reader = new UsedSessionStore(path, {});
  const sibling = new UsedSessionStore(path, {});
  reader.record('profiles', 'shared', true);
  reader.record('tokens', 'shared-token', true);
  sibling.record('profiles', 'shared', true);
  sibling.record('tokens', 'shared-token', true);
  sibling.close();

  reader.record('profiles', 'shared', false);
  reader.acknowledgeSession('profiles', 'shared');
  reader.record('tokens', 'shared-token', false);
  reader.acknowledgeToken('shared-token', 'file:///q.sql');
  assert.deepEqual(new UsedSessionStore(path, {}).previous, { profiles: ['shared'], tokens: ['shared-token'] });
});

test('binding loss lookup sees markers published by a sibling reader', t => {
  const path = workspace(t);
  const owner = new UsedSessionStore(path, {});
  owner.record('tokens', 'shared-token', true);
  owner.close();

  const first = new UsedSessionStore(path, {});
  const sibling = new UsedSessionStore(path, {});
  first.retainBindingLoss('shared-token', 'file:///first.sql');
  first.retainBindingLoss('shared-token', 'file:///second.sql');
  first.record('tokens', 'shared-token', false);
  assert.equal(first.hasBindingLoss('shared-token', 'file:///first.sql'), true);
  first.acknowledgeToken('shared-token', 'file:///first.sql');
  first.acknowledgeBinding('shared-token', 'file:///first.sql');

  assert.equal(first.hasBindingLoss('shared-token', 'file:///first.sql'), false);
  assert.equal(first.hasBindingLoss('shared-token', 'file:///second.sql'), true);
  assert.equal(sibling.hasBindingLoss('shared-token', 'file:///second.sql'), true);
  const fresh = new UsedSessionStore(path, {});
  assert.equal(fresh.hasBindingLoss('shared-token', 'file:///first.sql'), false);
  assert.equal(fresh.hasBindingLoss('shared-token', 'file:///second.sql'), true);

  sibling.acknowledgeBinding('shared-token', 'file:///second.sql');
  assert.equal(new UsedSessionStore(path, {}).hasBindingLoss('shared-token', 'file:///second.sql'), false);
});

test('a restored reader keeps its owner handle across repeated runs', t => {
  const path = workspace(t);
  const first = new UsedSessionStore(path, {});
  const second = new UsedSessionStore(path, {});
  first.record('tokens', 'shared-token', true);
  second.record('tokens', 'shared-token', true);
  first.close();
  second.close();

  const restored = new UsedSessionStore(path, {});
  restored.retainBindingLoss('shared-token', 'file:///query.sql');
  assert.equal(restored.hasBindingLoss('shared-token', 'file:///query.sql'), true);
  restored.record('tokens', 'shared-token', false);
  restored.acknowledgeToken('shared-token', 'file:///query.sql');
  restored.acknowledgeBinding('shared-token', 'file:///query.sql');
  assert.equal(restored.hasBindingLoss('shared-token', 'file:///query.sql'), false);

  const later = new UsedSessionStore(path, {});
  assert.equal(later.hasBindingLoss('shared-token', 'file:///query.sql'), true);
  later.acknowledgeBinding('shared-token', 'file:///query.sql');
  assert.equal(new UsedSessionStore(path, {}).hasBindingLoss('shared-token', 'file:///query.sql'), false);
});

test('binding loss survives an unverified owner becoming retired and a reader restart', t => {
  const path = workspace(t);
  const directory = join(path, 'used-sql-sessions', randomUUID());
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'owner'), JSON.stringify({ host: hostname() + '.other', pid: process.pid }));
  const token = 'unverified-token';
  const tokenHash = createHash('sha256').update(token).digest('hex');
  writeFileSync(join(directory, 'tokens-' + tokenHash), token);

  const first = new UsedSessionStore(path, {});
  first.retainBindingLoss(token, 'file:///copy.sql');
  assert.equal(new UsedSessionStore(path, {}).hasBindingLoss(token, 'file:///copy.sql'), true);

  writeFileSync(join(directory, 'closed'), '');
  const retired = new UsedSessionStore(path, {});
  assert.equal(retired.hasBindingLoss(token, 'file:///copy.sql'), true);
  retired.acknowledgeBinding(token, 'file:///copy.sql');
  assert.equal(new UsedSessionStore(path, {}).hasBindingLoss(token, 'file:///copy.sql'), false);
});

test('legacy snapshots can be imported as independent retired owners', t => {
  const path = workspace(t);
  const legacy = { tokens: ['legacy-token'], profiles: ['legacy-profile'] };
  const first = new UsedSessionStore(path, legacy, true);
  const second = new UsedSessionStore(path, legacy, true);
  first.acknowledgeToken('legacy-token');
  first.acknowledgeSession('profiles', 'legacy-profile');
  assert.deepEqual(new UsedSessionStore(path, {}).previous, { tokens: ['legacy-token'], profiles: ['legacy-profile'] });
  second.acknowledgeToken('legacy-token');
  second.acknowledgeSession('profiles', 'legacy-profile');
  assert.deepEqual(new UsedSessionStore(path, {}).previous, { tokens: [], profiles: [] });
});

test('acknowledging an imported legacy profile leaves the live session marker intact', t => {
  const path = workspace(t);
  const legacy = { tokens: ['legacy-token'], profiles: ['shared-profile'] };
  const current = new UsedSessionStore(path, legacy, true);
  current.record('profiles', 'shared-profile', true);

  const sibling = new UsedSessionStore(path, {});
  assert.deepEqual(sibling.previous, legacy);
  sibling.acknowledgeSession('profiles', 'shared-profile');

  current.close();
  assert.deepEqual(new UsedSessionStore(path, {}).previous, legacy);
});

test('a per-file acknowledgement is not recreated from the token marker after restart', t => {
  const path = workspace(t);
  const owner = new UsedSessionStore(path, {});
  owner.record('tokens', 'token', true);
  owner.close();
  const reader = new UsedSessionStore(path, {});
  reader.retainBindingLoss('token', 'file:///ack.sql');
  reader.acknowledgeBinding('token', 'file:///ack.sql');

  const restarted = new UsedSessionStore(path, {});
  restarted.retainBindingLoss('token', 'file:///ack.sql');
  assert.equal(restarted.hasBindingLoss('token', 'file:///ack.sql'), false);
});

test('a per-file acknowledgement leaves the same binding warning for another owner', t => {
  const path = workspace(t);
  for (let i = 0; i < 2; i++) {
    const owner = new UsedSessionStore(path, {});
    owner.record('tokens', 'token', true);
    owner.close();
  }
  const reader = new UsedSessionStore(path, {});
  reader.retainBindingLoss('token', 'file:///same.sql');
  reader.acknowledgeBinding('token', 'file:///same.sql');
  assert.equal(new UsedSessionStore(path, {}).hasBindingLoss('token', 'file:///same.sql'), true);
});

test('damaged recovery records stay isolated and preserve their identifiable session gates', t => {
  const path = workspace(t);
  const root = join(path, 'used-sql-sessions');
  const healthy = new UsedSessionStore(path, {});
  healthy.record('profiles', 'healthy', true);
  healthy.close();

  const damaged = join(root, randomUUID());
  mkdirSync(damaged, { recursive: true });
  writeFileSync(join(damaged, 'owner'), '{incomplete');
  const digest = value => createHash('sha256').update(value).digest('hex');
  writeFileSync(join(damaged, 'tokens-' + digest('affected-token')), 'affected-token');
  writeFileSync(join(damaged, 'profiles-' + digest('affected-profile')), 'wrong data');
  writeFileSync(join(root, randomUUID()), 'file where an owner directory was expected');

  const reader = new UsedSessionStore(path, {});
  assert.equal(reader.recoveryNeedsReview, true);
  assert.deepEqual(reader.previous, { tokens: ['affected-token'], profiles: ['healthy'] });
  assert.equal(reader.hasUnreadableSession('profiles', 'unaffected'), false);
  assert.equal(reader.hasUnreadableSession('profiles', 'affected-profile'), true);
  reader.acknowledgeSession('profiles', 'affected-profile');
  assert.equal(reader.hasUnreadableSession('profiles', 'affected-profile'), false);
  assert.equal(reader.hasBindingLoss('affected-token', 'file:///affected.sql'), true);
});
