'use strict';

// mysql2 is pinned exactly in package.json because src/mysql-packet-limit.ts and src/drivers.ts patch its private
// members to enforce the wire, field-metadata and warning checks. These tests fail when an upgrade moves them.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { test, after } = require('node:test');
const mysql = require('mysql2');

const dir = mkdtempSync(join(tmpdir(), 'dbclient-mysql2-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let servers = 0;

function result(conn, names, rows, warnings, statusFlags) {
  conn.writeColumns(names.map(name => ({
    catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: name,
    characterSet: 224, columnLength: 255, columnType: 253, flags: 0, decimals: 0,
  })));
  for (const row of rows) conn.writeTextRow(row);
  conn.writeEof(warnings, statusFlags);
}

// mysql2's own protocol server stands in for MySQL, so the real client parser and command states run unmodified.
async function server(hostname = 'fixture', onBatch) {
  const path = join(dir, `${++servers}.sock`);
  const respond = (conn, sql) => {
    if (sql.startsWith('SELECT @@hostname')) return result(conn, ['h', 'p', 's'], [[hostname, '3306', '1']]);
    if (sql.startsWith('SHOW GLOBAL VARIABLES')) return result(conn, ['Variable_name', 'Value'], []);
    // As a server whose init_connect ran SET NAMES gbk, which mysql2 does not track.
    if (sql === 'SELECT @@character_set_client') return result(conn, ['@@character_set_client'], [['gbk']]);
    if (sql === "SELECT 'é'") return result(conn, ['v'], [['é']], 1);
    if (sql === 'SELECT 1; SELECT 1' && onBatch) return onBatch(conn);
    // Answered as a server with CLIENT_MULTI_STATEMENTS on: two result sets, the first flagged SERVER_MORE_RESULTS_EXISTS.
    if (sql === 'SELECT 1; SELECT 1') return result(conn, ['1'], [['1']], 0, 8), result(conn, ['1'], [['1']]);
    // Each definition is 1 MiB, so three exceed the 2 MiB field-metadata budget but not the 16 MiB wire limit.
    if (sql === 'SELECT wide') return result(conn, ['a', 'b', 'c'].map(name => name.repeat(1024 * 1024)), []);
    if (sql === 'SELECT declared') {
      conn.stream.write(Buffer.from([3, 0, 0, 1, 0xfc, 0x11, 0x27])); // 10,001 columns
      conn.sequenceId = 2;
      return conn.writeError({ message: 'The declared field count reached mysql2.', code: 1105 }); // ends the query if the check is bypassed
    }
    // A MariaDB progress report (0xFF, errno 0xFFFF, no SQLSTATE), as MariaDB 11.4 sends it about 2 ms into a COPY ALTER.
    if (sql === 'ALTER TABLE t FORCE') return conn.stream.write(Buffer.concat([Buffer.from('1b000001ffffff010104c7090011', 'hex'), Buffer.from('copy to tmp table')]));
    conn.writeOk();
  };
  const s = mysql.createServer(conn => {
    conn.on('error', () => {}); // The client closes these sessions mid-response on purpose.
    // mysql2's server never restarts its packet sequence for a new command.
    conn.serverHandshake({ protocolVersion: 10, serverVersion: '8.0.0', connectionId: 1, statusFlags: 2, characterSet: 224, capabilityFlags: 0xffffff,
      authCallback: (_, done) => { done(); conn.sequenceId = 0; } });
    conn.on('query', sql => { respond(conn, sql); conn.sequenceId = 0; });
  });
  await new Promise(resolve => s.listen(path, resolve));
  after(() => s.close());
  return { id: 'fixture', name: 'Fixture', engine: 'mysql', host: path, port: 3306, user: 'fixture', ssl: false, production: false };
}

test('mysql2 commands keep the private state and state names the driver reads', () => {
  const core = mysql.createConnection({ stream: new PassThrough(), connectTimeout: 0 });
  try {
    const query = core.query('SELECT 1');
    const bound = core.execute('SELECT ?', [1]);
    const prepare = core.prepare('SELECT 1');
    for (const command of [query, bound]) {
      assert.equal(typeof command.execute, 'function');
      for (const state of ['resultsetHeader', 'readField', 'row']) assert.equal(command[state]?.name, state);
      for (const field of ['_resultIndex', '_fieldCount', '_currentFields', '_fields', '_rows']) assert.ok(field in command, field);
    }
    assert.ok('_receivedFieldsCount' in query);
    for (const state of ['prepareHeader', 'readParameter', 'readField']) assert.equal(prepare[state]?.name, state);
    for (const field of ['parameterCount', 'parameterDefinitions', 'fieldCount', 'fields']) assert.ok(field in prepare, field);
    for (const member of ['handlePacket', 'unprepare']) assert.equal(typeof core[member], 'function', member);
    assert.equal(typeof core.packetParser.execute, 'function');
    assert.equal(typeof core.packetParser.hasPendingData, 'function');
    assert.ok('_command' in core);
    assert.equal(core.config.compress, false);
    assert.equal(typeof core.config.charsetNumber, 'number');
    assert.equal(core.promise().connection, core);
  } finally {
    core.destroy();
  }
});

test('mysql2 still routes responses through the patched parser, packet handler and commands', async () => {
  const { open, queryCommand } = await import('../src/drivers.ts');
  const cfg = await server();
  const d = await open(cfg, '');
  try {
    // Non-ASCII SQL needs config.charsetNumber; the warning comes from the result set's final EOF packet.
    const r = await d.query("SELECT 'é'");
    assert.deepEqual(r.rows, [['é']]);
    assert.equal(r.warnings, 1);
    await queryCommand(d, 'DO 0');
  } finally {
    await d.close();
  }
  for (const [sql, error] of [['SELECT wide', /field metadata exceeded the 2 MiB limit/], ['SELECT declared', /more than 10000 field definitions/]]) {
    const victim = await open(cfg, '');
    try { await assert.rejects(victim.query(sql), error); }
    finally { await victim.close(); }
  }
  await assert.rejects(open(await server('x'.repeat(20_000)), '').then(c => c.close()), /bootstrap response exceeded its wire limit/);
});

test('a MariaDB progress report closes the session instead of ending the statement', async () => {
  const { open, queryCommand } = await import('../src/drivers.ts');
  let lost = 0;
  const d = await open(await server(), '', () => { lost++; });
  try {
    await assert.rejects(d.query('ALTER TABLE t FORCE'), /does not belong to this statement/);
    assert.equal(lost, 1);
    // The ALTER's later packets would otherwise answer this command.
    await assert.rejects(queryCommand(d, 'DO 0'), /connection was closed/i);
  } finally {
    await d.close();
  }
});

test('the TLS bootstrap check refuses a server that runs two statements sent in one request', async () => {
  const { mysqlRefusesBatches } = await import('../src/drivers.ts');
  const core = mysql.createConnection({ socketPath: (await server()).host, user: 'fixture' });
  try {
    await assert.rejects(mysqlRefusesBatches(core), /Unexpected MySQL bootstrap response/);
  } finally {
    core.destroy();
  }
});

test('mysql2 must receive the parse refusal as the first packet, before even a partial result header', async () => {
  const { mysqlRefusesBatches } = await import('../src/drivers.ts');
  for (const prior of ['none', 'header', 'row']) {
    const cfg = await server('fixture', conn => {
      if (prior === 'header') conn.stream.write(Buffer.from([1, 0, 0, conn.sequenceId++, 1])); // one field to follow
      if (prior === 'row') result(conn, ['1'], [['1']], 0, 8);
      // mysql2's server writeError sends a placeholder SQLSTATE. Encode ERR 1064, #42000 explicitly.
      conn.stream.write(Buffer.from([9, 0, 0, conn.sequenceId, 0xff, 0x28, 0x04, ...Buffer.from('#42000')]));
    });
    const core = mysql.createConnection({ socketPath: cfg.host, user: 'fixture' });
    try {
      if (prior === 'none') await mysqlRefusesBatches(core);
      else await assert.rejects(mysqlRefusesBatches(core), /Unexpected MySQL bootstrap response/);
    } finally { core.destroy(); }
  }
});

test('the TLS bootstrap check requires a parse refusal before any result on the probe query', async () => {
  const { mysqlRefusesBatches } = await import('../src/drivers.ts');
  const probe = async (error, prior, source = 'query') => {
    const core = new EventEmitter();
    const query = new EventEmitter();
    core.query = options => {
      assert.equal(options.sql, 'SELECT 1; SELECT 1');
      return query;
    };
    const checking = mysqlRefusesBatches(core);
    if (prior) query.emit('fields', [{}]);
    if (prior === 'row') query.emit('result', [1]);
    if (error) (source === 'query' ? query : core).emit('error', Object.assign(new Error('fixture'), error));
    query.emit('end');
    assert.equal(core.listenerCount('error'), 0);
    return checking;
  };
  const refusal = { errno: 1064, sqlState: '42000' };
  await probe(refusal);
  for (const error of [
    { errno: 1317, sqlState: '70100' }, { errno: 1205, sqlState: 'HY000' },
    { errno: 1044, sqlState: '42000' }, { errno: 1064, sqlState: 'HY000' },
    { errno: 1064 }, { sqlState: '42000' }, { ...refusal, fatal: true },
  ]) await assert.rejects(probe(error), /fixture/);
  await assert.rejects(probe(refusal, undefined, 'connection'), /fixture/);
  await assert.rejects(probe(refusal, 'fields'), /Unexpected MySQL bootstrap response/);
  await assert.rejects(probe(refusal, 'row'), /Unexpected MySQL bootstrap response/);
  await assert.rejects(probe(undefined), /Unexpected MySQL bootstrap response/);
});

test('a non-ASCII schema is not selected on a session that reads SQL in another charset', async () => {
  const { open } = await import('../src/drivers.ts');
  const d = await open(await server(), '');
  try {
    // MySQL reads USE `生产` on a gbk session as USE `鐢熶骇`.
    await assert.rejects(d.setSchema('生产'), /reads SQL as gbk/);
    await d.setSchema('shop');
  } finally {
    await d.close();
  }
});

test('MySQL session confirmation distinguishes a mismatched backend or session from missing visibility', async () => {
  const { open } = await import('../src/drivers.ts');
  const { MySqlSessionMismatchError, MySqlSessionUnavailableError } = await import('../src/connection-error.ts');
  const cfg = await server();
  const sql = await open(cfg, '');
  const metadata = await open(cfg, '');
  const other = await open(await server('another backend'), '');
  try {
    await assert.rejects(sql.schemaForConfirmation(other), MySqlSessionMismatchError);
    metadata.queryBound = async () => ({ rows: [['app', 'different session']] });
    await assert.rejects(sql.schemaForConfirmation(metadata), MySqlSessionMismatchError);
    metadata.queryBound = async () => ({ rows: [] });
    await assert.rejects(sql.schemaForConfirmation(metadata), MySqlSessionUnavailableError);
    metadata.queryBound = async () => { throw Object.assign(new Error('permission denied'), { errno: 1142 }); };
    await assert.rejects(sql.schemaForConfirmation(metadata), MySqlSessionUnavailableError);
    for (const reply of [
      async () => ({ rows: [['app', 'different session']], truncated: true }),
      async () => { throw Object.assign(new Error('interrupted'), { errno: 1317 }); },
    ]) {
      metadata.queryBound = reply;
      await assert.rejects(sql.schemaForConfirmation(metadata), error => !(error instanceof MySqlSessionUnavailableError));
    }
  } finally {
    await Promise.all([sql.close(), metadata.close(), other.close()]);
  }
});
