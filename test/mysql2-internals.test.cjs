'use strict';

// mysql2 is pinned exactly in package.json because src/mysql-packet-limit.ts and src/drivers.ts patch its private
// members to enforce the wire, field-metadata and warning checks. These tests fail when an upgrade moves them.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { test, after } = require('node:test');
const mysql = require('mysql2');

const dir = mkdtempSync(join(tmpdir(), 'dbclient-mysql2-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let servers = 0;

function result(conn, names, rows, warnings) {
  conn.writeColumns(names.map(name => ({
    catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: name,
    characterSet: 224, columnLength: 255, columnType: 253, flags: 0, decimals: 0,
  })));
  for (const row of rows) conn.writeTextRow(row);
  conn.writeEof(warnings);
}

// mysql2's own protocol server stands in for MySQL, so the real client parser and command states run unmodified.
async function server(hostname = 'fixture') {
  const path = join(dir, `${++servers}.sock`);
  const respond = (conn, sql) => {
    if (sql.startsWith('SELECT @@hostname')) return result(conn, ['h', 'p', 's'], [[hostname, '3306', '1']]);
    if (sql.startsWith('SHOW GLOBAL VARIABLES')) return result(conn, ['Variable_name', 'Value'], []);
    if (sql === "SELECT 'é'") return result(conn, ['v'], [['é']], 1);
    // Each definition is 1 MiB, so three exceed the 2 MiB field-metadata budget but not the 16 MiB wire limit.
    if (sql === 'SELECT wide') return result(conn, ['a', 'b', 'c'].map(name => name.repeat(1024 * 1024)), []);
    if (sql === 'SELECT declared') {
      conn.stream.write(Buffer.from([3, 0, 0, 1, 0xfc, 0x11, 0x27])); // 10,001 columns
      conn.sequenceId = 2;
      return conn.writeError({ message: 'The declared field count reached mysql2.', code: 1105 }); // ends the query if the check is bypassed
    }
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
