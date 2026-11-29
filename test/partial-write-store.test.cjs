'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { ConnectionActionError } = require('../src/connection-error.ts');
const { mysqlCancellationApproval } = require('../src/operation-target.ts');
const { PartialWriteStore } = require('../src/partial-write-store.ts');

const cfg = { id: 'fixture', engine: 'mysql', host: 'db.example.invalid', port: 3306, user: 'fixture', database: 'orders', production: true };

function workspace(t) {
  const path = fs.mkdtempSync(join(tmpdir(), 'db-client-write-review-'));
  t.after(() => fs.rmSync(path, { force: true, recursive: true }));
  return path;
}

test('independent hosts share only pending notices for the same endpoint', t => {
  const path = workspace(t);
  const first = new PartialWriteStore(path);
  const second = new PartialWriteStore(path);
  const other = { ...cfg, database: 'reports' };
  const revised = { ...cfg, id: 'alias', passwordKey: 'replacement', targetRevision: 3, mysqlCancellationRoute: mysqlCancellationApproval(cfg) };

  assert.deepEqual(second.pending(cfg), []);
  first.record(cfg);
  const observed = second.pending(revised);
  assert.equal(observed.length, 1);
  assert.deepEqual(second.pending(other), []);

  const root = join(path, 'pending-write-reviews');
  const [filename] = fs.readdirSync(root);
  assert.match(filename, /^[0-9a-f]{64}-[0-9a-f-]{36}$/);
  const file = fs.statSync(join(root, filename));
  assert.equal(file.size, 0);
  if (process.platform !== 'win32') assert.equal(file.mode & 0o077, 0);

  first.record(cfg);
  first.record(other);
  second.acknowledge(revised, observed);
  const newer = first.pending(cfg);
  assert.equal(newer.length, 1);
  assert.notEqual(newer[0], observed[0]);
  assert.equal(first.pending(other).length, 1);
  second.acknowledge(revised, observed);
  assert.deepEqual(first.pending(cfg), newer);

  second.acknowledge(cfg, newer);
  second.acknowledge(other, second.pending(other));
  assert.deepEqual(fs.readdirSync(root), []);
});

test('large snapshots can be drained without discarding an unseen notice', t => {
  const store = new PartialWriteStore(workspace(t));
  for (let n = 0; n < 129; n++) store.record(cfg);
  const snapshot = store.pending(cfg);
  assert.equal(snapshot.length, 128);
  store.acknowledge(cfg, snapshot);
  assert.equal(store.pending(cfg).length, 1);
});

test('an unavailable storage path throws both for checking and saving pending reviews', t => {
  const path = join(workspace(t), 'unavailable');
  fs.writeFileSync(path, 'fixture');
  const store = new PartialWriteStore(path);
  assert.throws(() => store.pending(cfg), { constructor: ConnectionActionError, message: /Could not read pending write reviews/ });
  assert.throws(() => store.record(cfg), { constructor: ConnectionActionError, message: /Could not save the pending write review/ });
});

test('publication failures leave a visible notice and failed acknowledgments leave it pending', t => {
  const path = workspace(t);
  const root = join(path, 'pending-write-reviews');
  const store = new PartialWriteStore(path);
  const otherHost = new PartialWriteStore(path);
  const open = fs.openSync;
  const flushFailure = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file === root && flags === 'r') throw Object.assign(new Error('fixture flush error'), { code: 'EIO' });
    return open(file, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.record(cfg), { constructor: ConnectionActionError, message: /Could not save.*pending write review/ });
  } finally { flushFailure.mock.restore(); syncBuiltinESMExports(); }

  const snapshot = otherHost.pending(cfg);
  assert.equal(snapshot.length, 1);
  const failedAcknowledgment = t.mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(new Error('fixture unlink error'), { code: 'EACCES' });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => otherHost.acknowledge(cfg, snapshot), { constructor: ConnectionActionError, message: /Could not acknowledge pending write reviews/ });
  } finally { failedAcknowledgment.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(store.pending(cfg), snapshot);
  otherHost.acknowledge(cfg, snapshot);
  assert.deepEqual(store.pending(cfg), []);
});
