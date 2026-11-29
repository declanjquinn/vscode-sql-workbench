'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { QueryBindingStore } = require('../src/query-binding-store.ts');

function workspace(t) {
  const path = mkdtempSync(join(tmpdir(), 'db-client-query-bindings-'));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

const one = (token = 'token-1') => ({ profileId: 'profile-1', target: 'localhost:5432/db', token });

test('an unreadable legacy target cannot become an unbound query on the active connection', t => {
  assert.throws(() => new QueryBindingStore(workspace(t), { 'file:///old.sql': { token: 'old' } }),
    /could not be verified/);
});

test('two instances observe fresh revisions and serialize same-document updates', t => {
  const path = workspace(t);
  const first = new QueryBindingStore(path, {});
  const second = new QueryBindingStore(path, {});
  const uri = 'file:///same.sql';

  const committed = first.compareAndSet(uri, undefined, one());
  assert.equal(first.get(uri), committed);
  assert.equal(first.get(uri), committed);
  const observed = second.get(uri);
  assert.deepEqual(observed, committed);
  assert.notEqual(observed, committed);
  assert.throws(() => second.compareAndSet(uri, undefined, one('stale')), /Choose the query target again/);

  const next = second.compareAndSet(uri, observed, one('token-2'));
  assert.equal(first.get(uri).token, 'token-2');
  assert.equal(second.get(uri), next);
  assert.throws(() => first.compareAndSet(uri, committed, one('stale-2')), /Choose the query target again/);
});

test('different documents have independent revision chains', t => {
  const path = workspace(t);
  const store = new QueryBindingStore(path, {});
  const first = 'file:///first.sql';
  const second = 'file:///second.sql';
  store.compareAndSet(first, undefined, one('first'));
  store.compareAndSet(second, undefined, one('second'));
  assert.deepEqual([...store.entries()].map(([uri, value]) => [uri, value.token]).sort(), [
    [first, 'first'], [second, 'second'],
  ]);
});

test('delete and recreate rejects an old expected binding (ABA)', t => {
  const path = workspace(t);
  const first = new QueryBindingStore(path, {});
  const second = new QueryBindingStore(path, {});
  const uri = 'file:///aba.sql';
  first.compareAndSet(uri, undefined, one());
  const old = second.get(uri);
  const deleted = first.compareAndSet(uri, first.get(uri), undefined);
  assert.equal(deleted, undefined);
  first.compareAndSet(uri, undefined, one());
  assert.throws(() => second.compareAndSet(uri, old, one('must-not-win')), /Choose the query target again/);
});

test('competing acknowledgements have one winner and reused input cannot alias revisions', t => {
  const path = workspace(t);
  const first = new QueryBindingStore(path, {});
  const second = new QueryBindingStore(path, {});
  const uri = 'file:///ack.sql';
  const source = first.compareAndSet(uri, undefined, { ...one(), sessionLost: true });
  const firstView = first.get(uri);
  const secondView = second.get(uri);
  const acknowledged = { profileId: source.profileId, target: source.target, token: source.token };
  const committed = first.compareAndSet(uri, firstView, acknowledged);
  assert.equal(committed.sessionLost, undefined);
  assert.throws(() => second.compareAndSet(uri, secondView, acknowledged), /Choose the query target again/);

  const destination = first.compareAndSet('file:///copy.sql', undefined, source);
  assert.notEqual(destination, source);
  assert.doesNotThrow(() => first.compareAndSet(uri, committed, { ...committed, token: 'after-copy' }));
});

test('legacy migration is immutable and never resurrects a deletion', t => {
  const path = workspace(t);
  const uri = 'file:///legacy.sql';
  const legacy = { [uri]: one('legacy') };
  const first = new QueryBindingStore(path, legacy);
  legacy[uri].token = 'mutated-after-migration';
  assert.equal(first.get(uri).token, 'legacy');

  const replacement = first.compareAndSet(uri, first.get(uri), one('replacement'));
  assert.equal(new QueryBindingStore(path, legacy).get(uri).token, 'replacement');
  first.compareAndSet(uri, replacement, undefined);
  assert.equal(new QueryBindingStore(path, legacy).get(uri), undefined);
  assert.deepEqual([...new QueryBindingStore(path, legacy).entries()], []);
});

test('compaction strips old binding payloads without deleting CAS fences', t => {
  const path = workspace(t);
  const store = new QueryBindingStore(path, {});
  const uri = 'file:///compact.sql';
  const stale = store.compareAndSet(uri, undefined, one('first'));
  let current = stale;
  for (let i = 0; i < 40; i++) current = store.compareAndSet(uri, current, one(`token-${i}`));

  const directory = join(path, 'query-bindings', readdirSync(join(path, 'query-bindings'))[0]);
  const links = readdirSync(directory).filter(name => name.startsWith('next-'));
  assert.equal(links.length, 41);
  assert.doesNotMatch(readFileSync(join(directory, 'next-root'), 'utf8'), /"binding"/);
  assert.equal(store.get(uri).token, 'token-39');
  assert.throws(() => store.compareAndSet(uri, stale, one('stale')), /Choose the query target again/);
});

test('deleting a binding retires its old target payload', t => {
  const path = workspace(t);
  const store = new QueryBindingStore(path, {});
  const uri = 'file:///deleted.sql';
  const binding = store.compareAndSet(uri, undefined, { ...one('deleted'), schema: 'sensitive_schema' });
  store.compareAndSet(uri, binding, undefined);
  const directory = join(path, 'query-bindings', readdirSync(join(path, 'query-bindings'))[0]);
  for (const name of readdirSync(directory).filter(name => name.startsWith('next-'))) {
    assert.doesNotMatch(readFileSync(join(directory, name), 'utf8'), /sensitive_schema|profile-1|deleted\.sql/);
  }
  assert.equal(new QueryBindingStore(path, {}).get(uri), undefined);
});

test('binding and recovery records are never published if the file cannot be synced', t => {
  const fs = require('node:fs');
  const { syncBuiltinESMExports } = require('node:module');
  const { UsedSessionStore } = require('../src/used-session-store.ts');
  const path = workspace(t);
  const store = new QueryBindingStore(path, {});
  const owner = new UsedSessionStore(path, {});
  const fsync = fs.fsyncSync;
  const failure = new Error('fixture file fsync failed');
  try {
    fs.fsyncSync = fd => {
      if (fs.fstatSync(fd).isFile()) throw failure;
      fsync(fd);
    };
    syncBuiltinESMExports();
    assert.throws(() => store.compareAndSet('file:///unpublished.sql', undefined, one()), error => error === failure);
    assert.throws(() => owner.record('tokens', 'unpublished', true), error => error === failure);
  } finally {
    fs.fsyncSync = fsync;
    syncBuiltinESMExports();
  }
  assert.equal(store.get('file:///unpublished.sql'), undefined);
  assert.deepEqual(new UsedSessionStore(path, {}).previous.tokens, []);
});

test('an observer with a stale cached revision still loses CAS after payload compaction', t => {
  const path = workspace(t);
  const writer = new QueryBindingStore(path, {});
  const observer = new QueryBindingStore(path, {});
  const uri = 'file:///stale-after-compaction.sql';
  const old = writer.compareAndSet(uri, undefined, one('old'));
  const stale = observer.get(uri);
  assert.equal(stale.token, 'old');
  let current = old;
  for (let i = 0; i < 40; i++) current = writer.compareAndSet(uri, current, one(`new-${i}`));
  assert.throws(() => observer.compareAndSet(uri, stale, one('must-not-win')), /Choose the query target again/);
});
