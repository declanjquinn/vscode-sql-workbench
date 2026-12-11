'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { registerHooks } = require('node:module');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');

const connectionConfig = engine => ({ id: 'fixture', engine, name: 'Fixture', host: 'localhost', port: 1, user: 'fixture', ssl: false, production: false });

test('a timed-out MySQL stop cannot run a late identity check or kill', async () => {
  const { cancelMySqlQuery } = await import('../src/drivers.ts');
  let release;
  let verified = 0;
  let killed = 0;
  let aborted = 0;
  let helperAborted = 0;
  const helper = new Promise(resolve => { release = resolve; });
  const stopping = cancelMySqlQuery(
    () => helper,
    () => true,
    async () => { verified++; },
    async () => { killed++; },
    () => { aborted++; },
    5,
  );
  assert.equal(await stopping, 'disconnected');
  release({ abort() { helperAborted++; }, async close() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ verified, killed, aborted, helperAborted }, { verified: 0, killed: 0, aborted: 1, helperAborted: 1 });
});

test('a completed MySQL operation cannot be killed by a helper that arrives later', async () => {
  const { cancelMySqlQuery } = await import('../src/drivers.ts');
  let release;
  let active = true;
  let verified = 0;
  let killed = 0;
  let aborted = 0;
  const helper = new Promise(resolve => { release = resolve; });
  const stopping = cancelMySqlQuery(
    () => helper,
    () => active,
    async () => { verified++; },
    async () => { killed++; },
    () => { aborted++; },
  );
  active = false;
  release({ abort() {}, async close() {} });
  assert.equal(await stopping, undefined);
  assert.deepEqual({ verified, killed, aborted }, { verified: 0, killed: 0, aborted: 0 });
});

test('a MySQL stop rechecks the victim after identity verification', async () => {
  const { cancelMySqlQuery } = await import('../src/drivers.ts');
  let active = true;
  let killed = 0;
  const stopping = cancelMySqlQuery(
    async () => ({ abort() {}, async close() {} }),
    () => active,
    async () => { active = false; },
    async () => { killed++; },
    () => { throw new Error('must not abort a completed operation'); },
  );
  assert.equal(await stopping, undefined);
  assert.equal(killed, 0);
});

test('a stalled MySQL bootstrap check rejects when its deadline expires', async () => {
  const { mysqlBootstrapQuery } = await import('../src/drivers.ts');
  await assert.rejects(
    mysqlBootstrapQuery(() => new Promise(() => {}), 5),
    /bootstrap timed out/i,
  );
});

test('MySQL bootstrap streams one result set and rejects extra rows before completion', async () => {
  const { mysqlBootstrapRows } = await import('../src/drivers.ts');
  const core = new EventEmitter();
  let result = new EventEmitter();
  core.query = (options, callback) => {
    assert.equal(callback, undefined, 'no mysql2 buffering callback');
    assert.equal(typeof options.sql, 'string');
    return result;
  };
  const identity = mysqlBootstrapRows(core, 'SELECT @@hostname, @@port, @@server_id', 3);
  result.emit('fields', [{}, {}, {}]);
  result.emit('result', ['fixture', 3306, 1]);
  result.emit('end');
  assert.deepEqual(await identity, [['fixture', 3306, 1]]);
  assert.equal(core.listenerCount('error'), 0);

  result = new EventEmitter();
  const policy = mysqlBootstrapRows(core, "SHOW GLOBAL VARIABLES LIKE 'innodb_rollback_on_timeout'", 2);
  result.emit('fields', [{}, {}]);
  result.emit('result', ['innodb_rollback_on_timeout', 'ON']);
  result.emit('result', ['innodb_rollback_on_timeout', 'OFF']);
  await assert.rejects(policy, /unexpected MySQL bootstrap response/i);
  assert.equal(core.listenerCount('error'), 0);
  result.emit('end');
});

test('internal commands apply zero row and field retention to fallback drivers', async () => {
  const { queryCommand } = await import('../src/drivers.ts');
  const ack = { fields: [], raw: [], rows: [], affected: 1, warnings: 2, command: 'UPDATE', serverStatus: 3 };
  const driver = {
    async query(sql, params, _onFetch, maxRows, _single, maxBytes) {
      assert.deepEqual([sql, params, maxRows, maxBytes], ['COMMIT', [], 0, 0]);
      return ack;
    },
    async queryBound(sql, params, maxRows, maxBytes) {
      assert.deepEqual([sql, params, maxRows, maxBytes], ['UPDATE items SET id = ?', [1], 0, 0]);
      return ack;
    },
  };
  assert.equal(await queryCommand(driver, 'COMMIT'), ack);
  assert.equal(await queryCommand(driver, 'UPDATE items SET id = ?', [1]), ack);
  for (const result of [
    { fields: ['id'], rows: [] }, { raw: [{}], rows: [] }, { rows: [[1]] },
    { truncated: true }, { byteLimitReached: true }, { multipleResults: true },
  ]) {
    await assert.rejects(queryCommand({ query: async () => result }, 'COMMIT'), /unexpected response to an internal SQL command/i);
  }
});

test('PostgreSQL commands preserve acknowledgement metadata and close on unexpected rows', async context => {
  const { default: pg } = await import('pg');
  const { open, queryCommand } = await import('../src/drivers.ts');
  let wire;
  let lost = 0;
  context.mock.method(pg.Client.prototype, 'connect', async function () {
    wire = this.connection;
    wire._send = () => true;
    this._attachListeners(wire);
    this.readyForQuery = true;
  });
  const driver = await open(connectionConfig('postgres'), '', () => { lost++; });
  const ready = status => wire.emit('readyForQuery', { status });
  try {
    const commit = queryCommand(driver, 'COMMIT');
    await nextTurn();
    wire.emit('notice', { severity: 'WARNING', message: 'fixture warning' });
    wire.emit('commandComplete', { text: 'ROLLBACK' });
    ready('I');
    assert.deepEqual(await commit, {
      fields: [], raw: [], rows: [], affected: undefined, command: 'ROLLBACK', multipleResults: false,
      warnings: 1, warning: 'fixture warning',
    });

    const failure = Object.assign(new Error('duplicate value'), { severity: 'ERROR', code: '23505' });
    const write = queryCommand(driver, 'INSERT INTO items VALUES ($1)', [1]);
    await nextTurn();
    wire.emit('errorMessage', failure);
    await assert.rejects(write, error => error === failure);
    const status = driver.transactionStatus();
    await nextTurn();
    ready('I');
    wire.emit('emptyQuery');
    ready('I');
    assert.equal(await status, 'idle');
    assert.equal(lost, 0);
    assert.equal(wire.stream.destroyed, false);

    const read = driver.query('SELECT 1');
    await nextTurn();
    const fields = [{ name: 'value', dataTypeID: 23, format: 'text' }];
    wire.emit('rowDescription', { fields });
    wire.emit('dataRow', { fields: ['1'] });
    wire.emit('commandComplete', { text: 'SELECT 1' });
    ready('I');
    assert.deepEqual((await read).rows, [['1']]);

    const returning = driver.query('UPDATE items SET value = 1 RETURNING value', [], undefined, 1);
    await nextTurn();
    wire.emit('rowDescription', { fields });
    wire.emit('dataRow', { fields: ['1'] });
    wire.emit('dataRow', { fields: ['1'] });
    wire.emit('commandComplete', { text: 'UPDATE 2' });
    ready('I');
    const returned = await returning;
    assert.equal(returned.rows.length, 1);
    assert.equal(returned.affected, 2, 'the write count must be independent of the display cap');

    const unexpected = queryCommand(driver, 'BEGIN');
    await nextTurn();
    wire.emit('rowDescription', { fields });
    await assert.rejects(unexpected, /unexpected response to an internal SQL command/i);
    assert.equal(wire.stream.destroyed, true);
  } finally {
    driver.abort();
  }
});

test('an established PostgreSQL connection-level error retires the socket once', async context => {
  const { default: pg } = await import('pg');
  const { open } = await import('../src/drivers.ts');
  let wire;
  let lost = 0;
  context.mock.method(pg.Client.prototype, 'connect', async function () {
    wire = this.connection;
    this._attachListeners(wire);
    this.readyForQuery = true;
  });
  const driver = await open(connectionConfig('postgres'), '', () => { lost++; });
  const destroy = context.mock.method(wire.stream, 'destroy');
  wire.emit('error', new Error('connection-level failure'));
  wire.emit('error', new Error('duplicate connection-level notification'));
  assert.equal(lost, 1);
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(wire.stream.destroyed, true);
  await assert.rejects(driver.query('SELECT 1'), /session was closed/i);
});

test('MySQL keeps normal acknowledgement status and retires unexpected result sets before fields', async () => {
  const drivers = pathToFileURL(require.resolve('../src/drivers.ts'));
  drivers.searchParams.set('fixture', 'mysql');
  const mysql = 'data:text/javascript,export const createConnection = () => globalThis.__dbClientMysqlFixture()';
  let core, command;
  const acknowledge = header => {
    command.emit('fields', undefined);
    command.emit('result', header);
    command.emit('end');
  };
  const createCore = () => {
    core = Object.assign(new EventEmitter(), {
      config: { charsetNumber: 45 },
      stream: { destroyed: false, destroy() { this.destroyed = true; } },
      packetParser: { execute() {} },
      _command: null,
      handlePacket() {},
      unprepare() {},
      bound: [],
      execute({ sql, values }) {
        this.bound.push([sql, values]);
        return this.query({ sql });
      },
      query({ sql }) {
        const result = command = new EventEmitter();
        result.resultsetHeader = () => {};
        result.next = result.resultsetHeader;
        result.execute = () => true;
        const row = sql.startsWith('SELECT @@hostname') ? ['fixture', 3306, 1]
          : sql.startsWith('SHOW GLOBAL') ? ['innodb_rollback_on_timeout', 'OFF'] : undefined;
        if (row) queueMicrotask(() => {
          result.emit('fields', row.map(() => ({})));
          result.emit('result', row);
          result.emit('end');
        });
        return result;
      },
    });
    const wrapper = Object.assign(new EventEmitter(), { connection: core, destroy() {} });
    core.promise = () => wrapper;
    queueMicrotask(() => core.emit('connect'));
    return core;
  };
  globalThis.__dbClientMysqlFixture = createCore;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === drivers.href && specifier === 'mysql2') return { url: mysql, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    const { open, queryCommand } = await import(drivers.href);
    let lost = 0;
    const driver = await open(connectionConfig('mysql'), '', () => { lost++; });
    const ack = queryCommand(driver, 'DO 0');
    assert.equal(command.execute({ peekByte: () => 0 }), true);
    acknowledge({ serverStatus: 3, warningStatus: 2, affectedRows: 0 });
    assert.deepEqual(await ack, { fields: [], raw: [], rows: [], serverStatus: 3, warnings: 2, affected: 0 });

    const update = queryCommand(driver, 'UPDATE items SET id = ?', [2]);
    assert.deepEqual(core.bound, [['UPDATE items SET id = ?', [2]]]);
    acknowledge({ affectedRows: 1, serverStatus: 3 });
    assert.equal((await update).affected, 1);

    const unexpected = queryCommand(driver, 'BEGIN');
    assert.equal(command.execute({ peekByte: () => 1 }), false, 'stop at the one-column result header');
    await assert.rejects(unexpected, /unexpected response to an internal SQL command/i);
    assert.equal(lost, 1);
    assert.equal(core.stream.destroyed, true);

    const unverified = await open(connectionConfig('mysql'), '', () => { lost++; });
    let helpers = 0;
    const helper = async () => { helpers++; throw new Error('unexpected helper'); };
    const read = unverified.query('SELECT 1', undefined, undefined, 1, true, 4096, undefined, helper);
    command.emit('fields', [{ name: 'value' }]);
    command.emit('result', [1]);
    command.emit('result', [2]);
    command.emit('end');
    const result = await read;
    assert.deepEqual(result.rows, [[1]]);
    assert.equal(result.truncated, true);
    assert.equal(core.stream.destroyed, false);
    assert.equal(lost, 1);
    const transaction = unverified.transactionStatus();
    acknowledge({ serverStatus: 3 });
    assert.equal(await transaction, 'active');

    const running = unverified.query('SELECT 1');
    const rejected = assert.rejects(running, /server may still finish/i);
    assert.equal(await unverified.cancel(helper), 'disconnected');
    await rejected;
    assert.equal(helpers, 0);
    assert.equal(lost, 2);
    assert.equal(core.stream.destroyed, true);
  } finally {
    delete globalThis.__dbClientMysqlFixture;
    hook.deregister();
  }
});

test('grid Apply caps only looser MySQL waits and restores the session settings', async () => {
  const { prepareMySqlGridWait } = await import('../src/drivers.ts');
  for (const engine of ['mysql', 'mariadb']) {
    const queries = [];
    const d = {
      engine,
      async query(sql) {
        queries.push(sql);
        if (sql.startsWith('SHOW SESSION VARIABLES')) {
          return { rows: [['innodb_lock_wait_timeout', '50'], ['lock_wait_timeout', '2']] };
        }
        return { rows: [] };
      },
    };
    const restore = await prepareMySqlGridWait(d);
    assert.deepEqual(queries, [
      "SHOW SESSION VARIABLES WHERE Variable_name IN ('innodb_lock_wait_timeout', 'lock_wait_timeout')",
      'SET SESSION innodb_lock_wait_timeout = 5',
    ]);
    await restore();
    await restore();
    assert.deepEqual(queries, [
      "SHOW SESSION VARIABLES WHERE Variable_name IN ('innodb_lock_wait_timeout', 'lock_wait_timeout')",
      'SET SESSION innodb_lock_wait_timeout = 5',
      'SET SESSION innodb_lock_wait_timeout = 50',
    ]);
  }
});

test('grid Apply does not change already-stricter MySQL waits', async () => {
  const { prepareMySqlGridWait } = await import('../src/drivers.ts');
  const queries = [];
  const d = {
    engine: 'mysql',
    async query(sql) {
      queries.push(sql);
      if (sql.startsWith('SHOW SESSION VARIABLES')) {
        return { rows: [['innodb_lock_wait_timeout', '0'], ['lock_wait_timeout', '5']] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const restore = await prepareMySqlGridWait(d);
  await restore();
  assert.deepEqual(queries, [
    "SHOW SESSION VARIABLES WHERE Variable_name IN ('innodb_lock_wait_timeout', 'lock_wait_timeout')",
  ]);
});

test('MySQL grid preflight caps aggregate settings data and rejects incomplete checks', async () => {
  const { prepareMySqlGridWait } = await import('../src/drivers.ts');
  const rows = [['innodb_lock_wait_timeout', '50'], ['lock_wait_timeout', '2']];
  for (const reply of [
    { rows, truncated: true },
    { rows, byteLimitReached: true },
    { rows, multipleResults: true },
    { rows: [rows[0], rows[0]] },
    { rows: [rows[0]] },
    { rows: [rows[0], [...rows[1], 'extra']] },
  ]) {
    let reads = 0;
    const d = {
      engine: 'mysql',
      async query(sql, _params, _first, maxRows, _single, maxBytes) {
        reads++;
        assert.match(sql, /^SHOW SESSION VARIABLES/);
        assert.equal(maxRows, 2);
        assert.equal(maxBytes, 16 * 1024);
        return reply;
      },
    };
    await assert.rejects(prepareMySqlGridWait(d), /unexpected response|could not verify/i);
    assert.equal(reads, 1);
  }
});

const mysqlApplyTarget = { schema: 'fixture', table: 'items', columns: ['id', 'value'], pk: ['id'] };
const stalled = () => new Promise(() => {});
const mysqlApplyFixture = stall => {
  const queries = [];
  const integrity = { foreign_key_checks: 'ON', unique_checks: 'ON' };
  let aborted = 0;
  const d = {
    engine: 'mysql',
    quoteId(name) { return '`' + name.replaceAll('`', '``') + '`'; },
    ph() { return '?'; },
    async transactionStatus() { return 'idle'; },
    abort() { aborted++; },
    async prepareOnly() {},
    async query(sql) {
      queries.push(sql);
      if (sql.startsWith('SHOW SESSION VARIABLES')) {
        if (sql.includes('innodb_lock_wait_timeout')) return { rows: [['innodb_lock_wait_timeout', '5'], ['lock_wait_timeout', '5']] };
        return { rows: [
          ['character_set_client', 'utf8mb4'], ['character_set_connection', 'utf8mb4'], ['character_set_results', 'utf8mb4'],
          ['time_zone', 'UTC'], ['tx_read_only', 'OFF'], ...Object.entries(integrity).filter(([name]) => sql.includes(`'${name}'`)),
        ] };
      }
      if (sql.startsWith('SHOW CREATE TABLE')) return { fields: ['Table', 'Create Table'], rows: [['items', 'CREATE TABLE items (id INT PRIMARY KEY, value INT)']] };
      if (sql.startsWith('SELECT 1 FROM')) return { rows: [] };
      if (sql.startsWith('SELECT t.ENGINE')) return { rows: [['InnoDB', 'YES']] };
      if (sql.startsWith('SELECT COLUMN_NAME')) return { rows: [] };
      if (sql.startsWith('SELECT trigger_name')) return { rows: [] };
      if (sql.startsWith('SHOW INDEX')) return { fields: ['Key_name', 'Seq_in_index', 'Column_name'], rows: [['PRIMARY', 1, 'id']] };
      if (sql === 'BEGIN' || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK')) return stall === sql ? stalled() : { rows: [] };
      return { rows: [] };
    },
    async queryBound(sql) {
      queries.push(sql);
      if (stall === sql) return stalled();
      if (sql.startsWith('SELECT t.ENGINE')) return { rows: [['InnoDB', 'YES']] };
      if (sql.startsWith('SELECT COLUMN_NAME') || sql.startsWith('SELECT trigger_name')) return { rows: [] };
      return { affected: 1, rows: [] };
    },
  };
  return { d, queries, integrity, get aborted() { return aborted; } };
};

test('grid Apply requires positive session evidence of each MySQL/MariaDB integrity setting before writing', async () => {
  const { applyEdits } = await import('../src/drivers.ts');
  const { ConnectionActionError } = await import('../src/connection-error.ts');
  const edit = { sql: 'INSERT INTO items (id, value) VALUES (?, ?)', params: [1, 2] };
  for (const engine of ['mysql', 'mariadb']) {
    for (const name of ['foreign_key_checks', 'unique_checks', 'check_constraint_checks']) {
      for (const value of ['OFF', '0', 'unknown', undefined]) {
        if (engine === 'mysql' && name === 'check_constraint_checks' && value === undefined) continue;
        const { d, queries, integrity } = mysqlApplyFixture();
        d.engine = engine;
        if (engine === 'mariadb') integrity.check_constraint_checks = '1';
        if (value === undefined) delete integrity[name];
        else integrity[name] = value;
        await assert.rejects(applyEdits(d, [edit], undefined, mysqlApplyTarget),
          error => error instanceof ConnectionActionError && error.message.includes(name));
        assert.ok(queries.some(sql => sql.startsWith('ROLLBACK')));
        assert.ok(!queries.some(sql => /^(?:INSERT|COMMIT|SET)\b/.test(sql)));
      }
    }
    const { d, integrity } = mysqlApplyFixture();
    d.engine = engine;
    integrity.foreign_key_checks = '1';
    if (engine === 'mariadb') integrity.check_constraint_checks = 'ON';
    assert.equal(await applyEdits(d, [edit], undefined, mysqlApplyTarget), 'committed');
  }
});

test('MySQL and MariaDB refuse spatial columns both in the original grid and when locking a row', async () => {
  const { editTarget, applyEdits } = await import('../src/drivers.ts');
  for (const engine of ['mysql', 'mariadb']) {
    const { d, queries, integrity } = mysqlApplyFixture();
    d.engine = engine;
    if (engine === 'mariadb') integrity.check_constraint_checks = 'ON';
    d.source = async () => mysqlApplyTarget;
    const raw = [{ columnType: 3 }, { columnType: 0xff }];
    const check = { sql: 'SELECT id, value FROM items WHERE id = ? LIMIT 2 FOR UPDATE', params: [1], row: [1, null] };
    const original = d.queryBound;
    d.queryBound = async function (sql, ...args) {
      if (sql.startsWith('SELECT k.column_name')) return { rows: [['id']] };
      if (sql === check.sql) return { raw, rows: [check.row] };
      return original.call(this, sql, ...args);
    };
    assert.match(await editTarget(d, raw), /read only.*GEOMETRY/i);
    const edit = { sql: 'UPDATE items SET value = ? WHERE id = ?', params: ['changed', 1], check };
    await assert.rejects(applyEdits(d, [edit], undefined, mysqlApplyTarget), /GEOMETRY/);
    assert.ok(queries.some(sql => sql.startsWith('ROLLBACK')));
    assert.ok(!queries.includes(edit.sql));
  }
});

test('MySQL grid read-only reasons omit catalog errors and unverified catalog values', async () => {
  const { editTarget } = await import('../src/drivers.ts');
  const marker = 'fixture catalog diagnostic';
  const diagnostic = new Error(marker);
  const check = (prefix, reply) => editTarget({
    engine: 'mysql', ph: () => '?', quoteId: name => '`' + name + '`',
    source: async () => ({ schema: 'fixture', table: 'items', columns: ['id'] }),
    async query(sql) {
      if (sql.startsWith(prefix)) {
        if (reply instanceof Error) throw reply;
        return reply;
      }
      if (sql.startsWith('SELECT k.column_name')) return { rows: [['id']] };
      if (sql.startsWith('SHOW CREATE TABLE')) return { fields: ['Table', 'Create Table'], rows: [['items', 'CREATE TABLE items (id INT PRIMARY KEY)']] };
      if (sql.startsWith('SELECT t.ENGINE')) return { rows: [['InnoDB', 'YES']] };
      if (sql.startsWith('SELECT COLUMN_NAME')) return { rows: [] };
      assert.fail(`unexpected query: ${sql}`);
    },
  }, [{ columnType: 3 }]);

  for (const [prefix, reply, reason] of [
    ['SHOW CREATE TABLE', diagnostic, /selected table could not be verified/],
    ['SELECT t.ENGINE', diagnostic, /storage engine could not be verified/],
    ['SELECT trigger_name', diagnostic, /triggers could not be verified/],
    ['SELECT t.ENGINE', { rows: [[marker, 'NO']] }, /verified transactional storage engine/],
    ['SELECT COLUMN_NAME', { rows: [['id', marker]] }, /character set/],
    ['SELECT k.column_name', { rows: [[marker]] }, /does not include the primary key/],
  ]) {
    const refusal = await check(prefix, reply);
    assert.match(refusal, reason);
    assert.ok(!refusal.includes(marker));
  }
  await assert.rejects(check('SELECT COLUMN_NAME', diagnostic), error => error === diagnostic);
});

test('Apply rejects a truncated grid row check before sending an update', async () => {
  const { applyEdits } = await import('../src/drivers.ts');
  const { d, queries } = mysqlApplyFixture();
  const sql = 'UPDATE items SET value = ? WHERE id = ?';
  const prior = [1, 10];
  const check = { sql: 'SELECT id, value FROM items WHERE id = ? LIMIT 2 FOR UPDATE', params: [1], row: prior };
  const original = d.queryBound;
  d.queryBound = async function (query, params, maxRows, maxBytes) {
    if (query !== check.sql) return original.call(this, query, params, maxRows, maxBytes);
    assert.equal(maxRows, 1);
    assert.equal(maxBytes, 8 * 1024 * 1024);
    return { fields: ['id', 'value'], rows: [prior], truncated: true };
  };
  await assert.rejects(applyEdits(d, [{ sql, params: [20, 1], check }], undefined, mysqlApplyTarget), /unexpected response to an internal SQL check/i);
  assert.ok(queries.some(query => query.startsWith('ROLLBACK')));
  assert.ok(!queries.includes(sql));
});

test('MySQL Apply deadline aborts a stalled preflight without starting a transaction', async () => {
  const { applyEdits, GridApplyDeadlineError } = await import('../src/drivers.ts');
  const fixture = mysqlApplyFixture("SHOW CREATE TABLE `fixture`.`items`");
  // Make the first table check stall after the bounded wait-settings read.
  const original = fixture.d.query;
  fixture.d.query = async function (sql) {
    if (sql.startsWith('SHOW CREATE TABLE')) return stalled();
    return original.call(this, sql);
  };
  await assert.rejects(
    applyEdits(fixture.d, [{ sql: 'UPDATE `fixture`.`items` SET `value` = ?', params: [2] }], undefined, mysqlApplyTarget, false, undefined, undefined, 20),
    error => error instanceof GridApplyDeadlineError && /preflight/i.test(error.message),
  );
  assert.equal(fixture.aborted, 1);
  assert.equal(fixture.queries.includes('BEGIN'), false);
});

test('MySQL Apply deadline records acknowledgement when it closes an outer transaction', async () => {
  const { applyEdits, UserTransactionRolledBackError, acknowledgeRollback, transactionRollbackNotice } = await import('../src/drivers.ts');
  const fixture = mysqlApplyFixture('SHOW CREATE TABLE `fixture`.`items`');
  fixture.d.transactionStatus = async () => 'active';
  const original = fixture.d.query;
  fixture.d.query = async function (sql) {
    if (sql.startsWith('SHOW CREATE TABLE')) return stalled();
    return original.call(this, sql);
  };
  await assert.rejects(
    applyEdits(fixture.d, [{ sql: 'UPDATE `fixture`.`items` SET `value` = ?', params: [2] }], undefined, mysqlApplyTarget, false, undefined, undefined, 20),
    error => error instanceof UserTransactionRolledBackError && error.possible,
  );
  assert.match(transactionRollbackNotice(fixture.d) ?? '', /deadline/i);
  acknowledgeRollback(fixture.d);
  assert.equal(fixture.aborted, 1);
});

test('MySQL Apply deadline aborts a stalled write and never sends COMMIT', async () => {
  const { applyEdits, CommitOutcomeUnknownError } = await import('../src/drivers.ts');
  const fixture = mysqlApplyFixture('UPDATE `fixture`.`items` SET `value` = ?');
  await assert.rejects(
    applyEdits(fixture.d, [{ sql: 'UPDATE `fixture`.`items` SET `value` = ?', params: [2] }], undefined, mysqlApplyTarget, false, undefined, undefined, 20),
    error => error instanceof CommitOutcomeUnknownError,
  );
  assert.equal(fixture.aborted, 1);
  assert.equal(fixture.queries.some(sql => /^COMMIT/.test(sql)), false);
});

test('MySQL Apply deadline aborts a stalled commit with an unknown outcome', async () => {
  const { applyEdits, CommitOutcomeUnknownError } = await import('../src/drivers.ts');
  const fixture = mysqlApplyFixture('COMMIT AND NO CHAIN NO RELEASE');
  await assert.rejects(
    applyEdits(fixture.d, [{ sql: 'UPDATE `fixture`.`items` SET `value` = ?', params: [2] }], undefined, mysqlApplyTarget, false, undefined, undefined, 20),
    error => error instanceof CommitOutcomeUnknownError,
  );
  assert.equal(fixture.aborted, 1);
});

test('an unexpected grid COMMIT response leaves the outcome unknown', async () => {
  const { applyEdits, CommitOutcomeUnknownError } = await import('../src/drivers.ts');
  const fixture = mysqlApplyFixture();
  const original = fixture.d.query;
  fixture.d.query = async function (sql, ...args) {
    if (/^COMMIT/.test(sql)) return { fields: ['unexpected'], rows: [] };
    return original.call(this, sql, ...args);
  };
  await assert.rejects(applyEdits(fixture.d, [{ sql: 'UPDATE items SET value = ?', params: [2] }], undefined, mysqlApplyTarget), error => {
    assert.ok(error instanceof CommitOutcomeUnknownError);
    assert.match(error.cause.message, /unexpected response to an internal SQL command/i);
    return true;
  });
  assert.equal(fixture.queries.filter(sql => /^ROLLBACK/.test(sql)).length, 0);
});

test('MySQL Apply deadline aborts stalled rollback cleanup and prevents later writes', async () => {
  const { applyEdits, CommitOutcomeUnknownError } = await import('../src/drivers.ts');
  const fixture = mysqlApplyFixture('ROLLBACK AND NO CHAIN NO RELEASE');
  const failure = Object.assign(new Error('write rejected'), { code: 'ER_DUP_ENTRY' });
  const original = fixture.d.queryBound;
  fixture.d.queryBound = async function (sql, ...args) {
    if (/^UPDATE/.test(sql)) throw failure;
    return original.call(this, sql, ...args);
  };
  await assert.rejects(
    applyEdits(fixture.d, [{ sql: 'UPDATE `fixture`.`items` SET `value` = ?', params: [2] }], undefined, mysqlApplyTarget, false, undefined, undefined, 20),
    error => error instanceof CommitOutcomeUnknownError,
  );
  assert.equal(fixture.aborted, 1);
  assert.equal(fixture.queries.filter(sql => /^UPDATE/.test(sql)).length, 0);
});

test('catalog requests bound server rows separately from retained rows', async () => {
  const { tables } = await import('../src/drivers.ts');
  const driver = {
    engine: 'postgres',
    ph: index => '$' + index,
    async query(sql, parameters, _fetch, maxRows, _single, maxBytes) {
      assert.match(sql, /LIMIT 10001$/);
      assert.deepEqual(parameters, ['fixture']);
      assert.equal(maxRows, 10_000);
      assert.equal(maxBytes, 2 * 1024 * 1024);
      return { rows: [], truncated: true };
    },
  };
  await assert.rejects(tables(driver, 'fixture'), /metadata result exceeded/i);
});

test('PostgreSQL grid keys require a stable type when displayed and under the Apply table lock', async () => {
  const { editTarget, applyEdits } = await import('../src/drivers.ts');
  const source = { schema: 'fixture', table: 'items', columns: ['label', 'id'], tableOid: 1, columnIds: [2, 1] };
  const settings = {
    transaction_isolation: 'read committed', transaction_read_only: 'off', client_encoding: 'UTF8',
    extra_float_digits: '3', server_version_num: '160000', DateStyle: 'ISO, MDY',
  };
  const fixture = dataTypeID => {
    const key = { tableID: 1, columnID: 1, name: 'id', dataTypeID };
    const label = { tableID: 1, columnID: 2, name: 'label', dataTypeID: 25 };
    const queries = [];
    const driver = {
      engine: 'postgres', ph: index => '$' + index, quoteId: name => '"' + name + '"',
      source: async () => source, transactionStatus: async () => 'idle',
      abort() { assert.fail('an acknowledged rollback keeps the session open'); },
      async query(sql) {
        queries.push(sql);
        if (sql.startsWith('SHOW ')) return { rows: [[settings[sql.split(' ')[1]]]] };
        if (sql.includes('pg_catalog.pg_settings')) return { rows: [['lock_timeout', '100'], ['statement_timeout', '100']] };
        if (sql.includes('pg_catalog.to_regclass') || sql.includes('pg_catalog.pg_has_role')) return { rows: [['1']] };
        if (sql.includes('LIMIT 0')) return { raw: [key, label], rows: [] };
        if (sql.includes('SELECT xmin')) return { rows: [['1']] };
        if (sql.includes('pg_get_indexdef')) return { rows: [['id']] };
        if (sql.includes('SELECT a.attname')) return { rows: [['id'], ['label']] };
        assert.match(sql, /^(BEGIN|LOCK TABLE|ROLLBACK)/);
        return { rows: [] };
      },
    };
    return { driver, queries, raw: [label, key] };
  };
  const unsafeType = /primary key type cannot be matched reliably/;
  for (const dataTypeID of [2205, 2210, 1007, 2249, 9876, 24000, undefined]) {
    const { driver, raw } = fixture(dataTypeID);
    assert.match(await editTarget(driver, raw), unsafeType, String(dataTypeID));
  }
  const float = fixture(701);
  assert.match(await editTarget(float.driver, float.raw), /floating-point primary key/);
  for (const dataTypeID of [23, 26, 1043, 1184, 1700, 2950]) {
    const { driver, raw } = fixture(dataTypeID);
    assert.deepEqual(await editTarget(driver, raw), { ...source, pk: ['id'], canDelete: true });
  }

  const { driver, queries } = fixture(2210);
  const target = { ...source, pk: ['id'], canDelete: true };
  const edit = { sql: 'DELETE FROM "fixture"."items" WHERE "id" = $1', params: ['1'], delete: true };
  await assert.rejects(applyEdits(driver, [edit], undefined, target), unsafeType);
  const locked = queries.findIndex(sql => sql.startsWith('LOCK TABLE'));
  assert.ok(locked >= 0 && queries.indexOf('SELECT * FROM ONLY "fixture"."items" LIMIT 0') > locked);
  assert.ok(!queries.includes(edit.sql));
  assert.equal(queries.at(-1), 'ROLLBACK');
});

test('SQLSTATE 40003 keeps grid mutations and finalization ambiguous after confirmed cleanup', async () => {
  const { applyEdits, CommitOutcomeUnknownError, serverError } = await import('../src/drivers.ts');
  const unknown = Object.assign(new Error('completion unknown'), { severity: 'ERROR', code: '40003' });
  assert.equal(serverError(unknown), false);
  assert.equal(serverError({ sqlState: '40003' }), false);
  assert.equal(serverError({ severity: 'ERROR', code: '40001' }), true);
  for (const [state, failed] of [['idle', 'INSERT'], ['idle', 'COMMIT'], ['active', 'INSERT'], ['active', 'RELEASE']]) {
    const queries = [];
    const settings = {
      transaction_isolation: 'read committed',
      transaction_read_only: 'off',
      client_encoding: 'UTF8',
      extra_float_digits: '3',
      server_version_num: '160000',
      DateStyle: 'ISO, MDY',
    };
    const d = {
      engine: 'postgres', ph: index => '$' + index, quoteId: value => '"' + value + '"',
      transactionStatus: async () => state,
      abort() { assert.fail('an acknowledged cleanup does not close the session'); },
      async query(sql, _params, _fetch, maxRows, _single, maxBytes) {
        queries.push(sql);
        if (sql.startsWith(failed)) throw unknown;
        const setting = settings[sql.split(' ')[1]];
        if (sql.startsWith('SHOW')) return { rows: [[setting]] };
        if (sql.includes('pg_catalog.pg_settings')) return { rows: [['lock_timeout', '100'], ['statement_timeout', '100']] };
        if (sql.includes('LIMIT 0')) return { rows: [], raw: [{ tableID: 1, columnID: 1, name: 'id', dataTypeID: 23 }] };
        if (sql.includes('pg_get_indexdef')) return { rows: [['id']] };
        if (/^(?:BEGIN|SAVEPOINT|SET LOCAL|LOCK TABLE|INSERT|COMMIT|RELEASE|ROLLBACK)\b/.test(sql)) {
          assert.deepEqual([maxRows, maxBytes], [0, 0]);
          return { rows: [], affected: 1 };
        }
        return { rows: [['1']] };
      },
    };
    const target = { schema: 'fixtures', table: 'orders', columns: ['id'], pk: ['id'], tableOid: 1, columnIds: [1] };
    const edit = { sql: 'INSERT INTO orders (id) VALUES ($1)', params: ['1'] };
    await assert.rejects(applyEdits(d, [edit], undefined, target), error => error instanceof CommitOutcomeUnknownError && error.cause === unknown);
    assert.equal(queries.filter(sql => sql.startsWith('INSERT')).length, 1);
    if (state === 'idle') assert.equal(queries.at(-1), 'ROLLBACK');
    else if (failed === 'INSERT') assert.match(queries.at(-1), /^ROLLBACK TO SAVEPOINT db_client_grid_/);
    else assert.match(queries.at(-1), /^RELEASE SAVEPOINT db_client_grid_/);
  }
});

test('the PostgreSQL Apply deadline bounds preflight, writes, COMMIT and rollback', async () => {
  const { applyEdits, GridApplyDeadlineError, CommitOutcomeUnknownError } = await import('../src/drivers.ts');
  const target = { schema: 'fixtures', table: 'orders', columns: ['id'], pk: ['id'], tableOid: 1, columnIds: [1] };
  const edit = { sql: 'INSERT INTO orders (id) VALUES ($1)', params: ['1'] };
  const settings = {
    transaction_isolation: 'read committed', transaction_read_only: 'off', client_encoding: 'UTF8',
    extra_float_digits: '3', server_version_num: '160000', DateStyle: 'ISO, MDY',
  };
  for (const [phase, waitingAt] of [['preflight', 'SHOW transaction_isolation'], ['write', edit.sql], ['commit', 'COMMIT'], ['rollback', 'ROLLBACK']]) {
    const queries = [];
    let aborted = 0;
    const driver = {
      engine: 'postgres', ph: index => '$' + index, quoteId: name => '"' + name + '"',
      transactionStatus: async () => 'idle', abort() { aborted++; },
      async query(sql, _params, _fetch, maxRows, _single, maxBytes) {
        queries.push(sql);
        if (sql === waitingAt) return stalled();
        if (phase === 'rollback' && sql === edit.sql) throw Object.assign(new Error('duplicate'), { severity: 'ERROR', code: '23505' });
        if (sql.startsWith('SHOW')) return { rows: [[settings[sql.split(' ')[1]]]] };
        if (sql.includes('pg_catalog.pg_settings')) return { rows: [['lock_timeout', '10'], ['statement_timeout', '0']] };
        if (sql.includes('LIMIT 0')) return { rows: [], raw: [{ tableID: 1, columnID: 1, name: 'id', dataTypeID: 23 }] };
        if (sql.includes('pg_get_indexdef')) return { rows: [['id']] };
        if (/^(?:BEGIN|SAVEPOINT|SET LOCAL|LOCK TABLE|INSERT|COMMIT|RELEASE|ROLLBACK)\b/.test(sql)) {
          assert.deepEqual([maxRows, maxBytes], [0, 0]);
          return { rows: [], affected: 1 };
        }
        return { rows: [['1']] };
      },
    };
    await assert.rejects(applyEdits(driver, [edit], undefined, target, false, undefined, undefined, 20), error => {
      if (phase === 'commit' || phase === 'rollback') {
        assert.ok(error instanceof CommitOutcomeUnknownError, phase);
        error = error.cause;
      }
      return error instanceof GridApplyDeadlineError && error.phase === phase;
    });
    assert.equal(aborted, 1, phase);
    assert.equal(queries.at(-1), waitingAt, phase);
    if (phase !== 'preflight') {
      assert.ok(queries.includes('SET LOCAL statement_timeout = 20'));
      assert.ok(!queries.some(sql => sql.startsWith('SET LOCAL lock_timeout')), 'preserve the stricter server lock wait');
    }
  }
});

test('non-ASCII SQL requires all MySQL session text encodings to be utf8mb4', async () => {
  const { mysqlSessionUsesUtf8 } = await import('../src/drivers.ts');
  assert.equal(mysqlSessionUsesUtf8([
    ['character_set_client', 'utf8mb4'],
    ['character_set_connection', 'utf8mb4'],
    ['character_set_results', 'utf8mb4'],
  ]), true);
  assert.equal(mysqlSessionUsesUtf8([
    ['character_set_client', 'utf8mb3'],
    ['character_set_connection', 'utf8mb4'],
    ['character_set_results', 'utf8mb4'],
  ]), false);
  assert.equal(mysqlSessionUsesUtf8([['character_set_client', 'utf8mb4']]), false);
});

test('Apply rechecks the Production setting after restoring MySQL wait limits before committing', async () => {
  const { applyEdits } = await import('../src/drivers.ts');
  const { d, queries } = mysqlApplyFixture();
  const query = d.query;
  let changed = false;
  d.query = async (sql, ...args) => {
    if (sql.startsWith('SHOW SESSION VARIABLES') && sql.includes('innodb_lock_wait_timeout')) {
      return { rows: [['innodb_lock_wait_timeout', '50'], ['lock_wait_timeout', '5']] };
    }
    if (sql === 'SET SESSION innodb_lock_wait_timeout = 50') changed = true;
    return query(sql, ...args);
  };
  const edit = { sql: 'INSERT INTO items (id, value) VALUES (?, ?)', params: [1, 2] };
  const verify = () => { if (changed) throw new Error('Production setting changed'); };
  await assert.rejects(applyEdits(d, [edit], undefined, mysqlApplyTarget, false, verify), /Production setting changed/);
  assert.ok(queries.includes(edit.sql));
  assert.ok(queries.some(sql => sql.startsWith('ROLLBACK')));
  assert.ok(!queries.some(sql => sql.startsWith('COMMIT')));
});
