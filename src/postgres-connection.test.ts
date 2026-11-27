import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { open } from './drivers.ts';
import type { Driver } from './drivers.ts';
import { cancelPostgres, limitPostgresMessages, postgresOptions, postgresWireConnection, resolvedPostgresTransport } from './postgres-connection.ts';
import { readCa } from './private-ca.ts';

test('postgresOptions keeps raw values and explicit transport settings', async () => {
  const opts = await postgresOptions({ host: 'db.example', port: 5432, user: 'alice', production: true }, '');
  assert.equal(opts.host, 'db.example');
  assert.equal(opts.port, 5432);
  assert.equal(opts.user, 'alice');
  assert.equal(opts.database, 'alice');
  assert.deepEqual(opts.ssl, { rejectUnauthorized: true });
  assert.equal(await (opts.password as () => Promise<string>)(), '');
  assert.equal(opts.connectionTimeoutMillis, 10_000);
  assert.equal(opts.keepAlive, true);
  assert.equal(opts.keepAliveInitialDelayMillis, 10_000);
  assert.equal((opts.types as any).getTypeParser(23, 'text')('123'), '123');
  await assert.rejects(postgresOptions({ host: 'db.example', port: 5432, user: 'alice', ssl: false, production: false }, ''), /remote connections require verified TLS/i);
  assert.equal((await postgresOptions({ host: '127.0.0.2', port: 5432, user: 'alice', production: false }, '')).ssl, false);
  await assert.rejects(postgresOptions({ host: '127.0.0.1', port: 5432, user: 'alice', production: true }, ''), /production TCP.*verified TLS/i);
  await assert.rejects(postgresOptions({ host: '/var/run/postgresql', port: 5432, user: 'alice', production: true }, ''), /saved SSL choice/i);
  assert.equal((await postgresOptions({ host: '/var/run/postgresql', port: 5432, user: 'alice', production: true, ssl: false }, '')).ssl, false);
});

test('a production Unix socket password needs verified TLS and an explicit hostname', async () => {
  const cfg = { host: '/var/run/postgresql', port: 5432, user: 'alice', production: true };
  await assert.rejects(postgresOptions({ ...cfg, ssl: false }, 'fixture'), /requires verified TLS to use a password/i);
  await assert.rejects(postgresOptions({ ...cfg, ssl: true }, 'fixture'), /TLS certificate hostname/i);
  const opts = await postgresOptions({ ...cfg, ssl: true, tlsServerName: 'db.example' }, 'fixture');
  assert.equal(opts.host, 'db.example');
  assert.equal(typeof opts.stream, 'function');
  const identity = (opts.ssl as { checkServerIdentity: (host: string, cert: object) => Error | undefined }).checkServerIdentity;
  assert.ok(identity('db.example', { subjectaltname: 'DNS:other.example' }));
  assert.equal(identity('db.example', { subjectaltname: 'DNS:db.example' }), undefined);
});

test('postgresOptions checks a forwarded certificate against its configured TLS hostname', async () => {
  const opts = await postgresOptions({ host: '127.0.0.1', port: 5432, user: 'alice', production: true, ssl: true,
    tlsServerName: 'db.example' }, '');
  assert.equal(opts.host, 'db.example');
  assert.equal(typeof opts.stream, 'function');
  assert.equal(typeof (opts.ssl as { checkServerIdentity?: unknown }).checkServerIdentity, 'function');
  const identity = (opts.ssl as { checkServerIdentity: (host: string, cert: object) => Error | undefined }).checkServerIdentity;
  assert.ok(identity('db.example', { subjectaltname: 'DNS:other.example' }));
  const transport = resolvedPostgresTransport(new pg.Client(opts), 100, '127.0.0.1');
  assert.equal(transport.host, 'db.example');
  assert.equal(transport.targetHost, '127.0.0.1');
});

test('postgresOptions requires the approved private CA bytes for connection and cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vscode-sql-workbench-pg-'));
  const ca = join(dir, 'ca.pem');
  await writeFile(ca, 'dummy CA');
  try {
    const cfg = { host: 'db.example', port: 5432, user: 'alice', ssl: true, production: true, ca };
    await assert.rejects(postgresOptions(cfg, 'secret'), /no approved fingerprint/i);
    const { contents, fingerprint: caFingerprint } = await readCa(ca);
    const approved = { ...cfg, caFingerprint };
    const opts = await postgresOptions(approved, 'secret');
    await writeFile(ca, 'replacement CA');
    assert.deepEqual(opts.ssl, { rejectUnauthorized: true, ca: contents });
    await assert.rejects(postgresOptions(approved, 'secret'), /private CA file changed/i);
    assert.equal(await (opts.password as () => Promise<string>)(), 'secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function backendMessage(type: string, payload: Buffer) {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeUInt32BE(4 + payload.length, 1);
  return Buffer.concat([header, payload]);
}

function textRow(value: string) {
  const payload = Buffer.alloc(6 + Buffer.byteLength(value));
  payload.writeUInt16BE(1);
  payload.writeUInt32BE(payload.length - 6, 2);
  payload.write(value, 6);
  return backendMessage('D', payload);
}

function guardedPostgresInput() {
  const stream = Object.assign(new EventEmitter(), {
    destroyed: false,
    error: undefined as Error | undefined,
    destroy(error?: Error) { this.destroyed = true; this.error = error; },
  });
  const received: Buffer[] = [];
  const connection = { stream, attachListeners(input: EventEmitter) { input.on('data', chunk => received.push(chunk)); } };
  limitPostgresMessages(connection as any);
  connection.attachListeners(stream);
  return { stream, received };
}

test('PostgreSQL RowDescription declarations are bounded before pg-protocol allocates fields', () => {
  const count = guardedPostgresInput();
  count.stream.emit('data', backendMessage('T', Buffer.from([0x27, 0x11]))); // 10,001 fields
  assert.equal(count.stream.destroyed, true);
  assert.match(count.stream.error!.message, /more than 10000 field definitions/i);
  assert.equal(count.received.length, 0, 'a rejected frame never reaches pg-protocol');

  const size = guardedPostgresInput();
  const header = Buffer.alloc(5);
  header[0] = 'T'.charCodeAt(0);
  header.writeUInt32BE(4 + 2 * 1024 * 1024, 1);
  size.stream.emit('data', header);
  assert.equal(size.stream.destroyed, true);
  assert.match(size.stream.error!.message, /field metadata exceeded the 2 MiB limit/i);
});

test('a normal PostgreSQL RowDescription reaches the parser and resets at ReadyForQuery', () => {
  const input = guardedPostgresInput();
  const description = backendMessage('T', Buffer.from([0, 1]));
  input.stream.emit('data', description);
  assert.equal(input.stream.destroyed, false);
  assert.deepEqual(input.received, [description]);
  input.stream.emit('data', backendMessage('Z', Buffer.from('I')));
  assert.equal(input.stream.destroyed, false);
});

test('PostgreSQL command completions are capped before decoding and reset at ReadyForQuery', () => {
  const input = guardedPostgresInput();
  const command = backendMessage('C', Buffer.from('SET\0'));
  const ready = backendMessage('Z', Buffer.from('I'));
  const atLimit = Buffer.concat(Array<Buffer>(128).fill(command));
  input.stream.emit('data', Buffer.concat([atLimit, ready, atLimit]));
  assert.equal(input.stream.destroyed, false);
  assert.equal(input.received.length, 257);

  input.stream.emit('data', command.subarray(0, 2));
  assert.equal(input.stream.destroyed, false);
  input.stream.emit('data', command.subarray(2, 5));
  assert.match(input.stream.error!.message, /128 command completion limit.*session was closed/i);
  assert.equal(input.received.length, 257, 'the over-limit command was stopped at its header');
});

test('invalid PostgreSQL command tags and ReadyForQuery messages never reach pg-protocol', () => {
  for (const [type, body, error] of [
    ['C', Buffer.from('SET'), /invalid command tag/i],
    ['C', Buffer.from('SET\0extra\0'), /invalid command tag/i],
    ['C', Buffer.alloc(257), /invalid tag length/i],
    ['Z', Buffer.alloc(0), /invalid ReadyForQuery/i],
    ['Z', Buffer.from('IT'), /invalid ReadyForQuery/i],
    ['Z', Buffer.from('?'), /invalid ReadyForQuery/i],
  ] as const) {
    const input = guardedPostgresInput();
    input.stream.emit('data', backendMessage(type, body));
    assert.match(input.stream.error!.message, error);
    assert.deepEqual(input.received, []);
  }
});

test('PostgreSQL accepts grouped and extended results after startup', { timeout: 2_000 }, async () => {
  const socket = new Socket();
  socket.connect = () => { queueMicrotask(() => socket.emit('connect')); return socket; };
  socket.write = () => { socket.emit('write'); return true; };
  const client = new pg.Client({ ssl: false, stream: () => socket });
  limitPostgresMessages(postgresWireConnection(client));
  const ready = backendMessage('Z', Buffer.from('I'));
  const reply = (...frames: Buffer[]) => socket.emit('data', Buffer.concat([...frames, ready]));
  try {
    const startup = once(socket, 'write');
    const connecting = client.connect();
    await startup;
    reply(backendMessage('R', Buffer.alloc(4)));
    await connecting;

    const grouped = client.query('BEGIN; COMMIT');
    reply(backendMessage('C', Buffer.from('BEGIN\0')), backendMessage('C', Buffer.from('COMMIT\0')));
    const results = await grouped;
    assert.ok(Array.isArray(results));
    assert.deepEqual(results.map(result => result.command), ['BEGIN', 'COMMIT']);

    const extended = client.query({ text: 'SELECT $1::text AS value', values: ['ok'], rowMode: 'array' });
    const description = backendMessage('T', Buffer.concat([Buffer.from('\0\x01value\0'), Buffer.from('00000000000000000019ffffffffffff0000', 'hex')]));
    const prepared = [backendMessage('1', Buffer.alloc(0)), backendMessage('2', Buffer.alloc(0)), description];
    reply(...prepared, textRow('ok'), backendMessage('C', Buffer.from('SELECT 1\0')));
    assert.deepEqual((await extended).rows, [['ok']]);

    const portalOptions = { text: "SELECT 'ok' AS value", rows: 1, rowMode: 'array' };
    const portal = new pg.Query(portalOptions);
    const finished = once(portal, 'end');
    client.query(portal);
    socket.emit('data', Buffer.concat([...prepared, textRow('ok'), backendMessage('s', Buffer.alloc(0))]));
    reply(backendMessage('C', Buffer.from('SELECT 0\0')));
    assert.deepEqual((await finished)[0].rows, [['ok']]);

    const empty = client.query('');
    reply(backendMessage('I', Buffer.alloc(0)));
    assert.deepEqual((await empty).rows, []);
  } finally {
    const ending = client.end();
    socket.destroy();
    await ending;
  }
});

test('diagnostics reach pg-protocol as complete frames and an interrupted stream closes independently', async () => {
  const capture = () => {
    const wire = postgresWireConnection(new pg.Client());
    const stream = wire.stream;
    const diagnostics: string[] = [];
    wire.on('notice', message => diagnostics.push(message.message));
    wire.on('errorMessage', message => diagnostics.push(message.message));
    limitPostgresMessages(wire);
    wire.attachListeners(stream);
    return { stream, diagnostics };
  };
  const interrupted = capture();
  const padded = capture();
  const healthy = capture();
  const noticeBody = Buffer.from('SWARNING\0C01000\0Mfixture warning\0\0');
  const notice = backendMessage('N', noticeBody);
  const ordinaryError = backendMessage('E', Buffer.from('SERROR\0C42703\0Mfixture column was not found\0\0'));
  const failure = once(interrupted.stream, 'error');
  interrupted.stream.emit('data', notice.subarray(0, 12));
  interrupted.stream.emit('end');
  assert.equal(interrupted.stream.destroyed, true);
  assert.match((await failure)[0].message, /ended before the message was complete/);
  assert.deepEqual(interrupted.diagnostics, []);
  const rejected = once(padded.stream, 'error');
  padded.stream.emit('data', backendMessage('N', Buffer.concat([noticeBody, Buffer.from([0])])));
  assert.match((await rejected)[0].message, /invalid diagnostic/);
  assert.deepEqual(padded.diagnostics, []);
  healthy.stream.emit('data', notice.subarray(0, 2));
  healthy.stream.emit('data', notice.subarray(2, 12));
  healthy.stream.emit('data', Buffer.concat([notice.subarray(12), ordinaryError, backendMessage('Z', Buffer.from('I'))]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(healthy.diagnostics, ['fixture warning', 'fixture column was not found']);
  assert.equal(healthy.stream.destroyed, false);
  healthy.stream.destroy();
});

test('a synchronous PostgreSQL decoder failure is contained by its session guard', () => {
  const bad = guardedPostgresInput();
  const good = guardedPostgresInput();
  // Simulate the parser rejecting a complete response through the normal data listener.
  bad.received.push = () => { throw new Error('test decoder failure'); };
  const ready = backendMessage('Z', Buffer.from('I'));
  assert.doesNotThrow(() => bad.stream.emit('data', ready));
  assert.match(bad.stream.error!.message, /response could not be decoded.*session was closed/i);
  good.stream.emit('data', ready);
  assert.deepEqual(good.received, [ready]);
});

for (const [message, type, split] of [['DataRow', 'D', 2], ['NoticeResponse', 'N', 0]] as const) {
  test(`PostgreSQL rejects an oversized ${message} header and drops the active transaction`, { timeout: 2_000 }, async () => {
    const socket = new Socket();
    let writes = 0;
    socket.connect = () => { queueMicrotask(() => socket.emit('connect')); return socket; };
    socket.write = () => { writes++; socket.emit('write'); return true; };
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    const Client = pg.Client;
    pg.Client = class extends Client {
      constructor(opts: pg.ClientConfig) { super({ ...opts, stream: () => socket }); }
    };
    let losses = 0;
    let driver: Driver | undefined;
    try {
      const startup = once(socket, 'write');
      const opened = open({ id: 'fixture', name: 'fixture', engine: 'postgres', host: '127.0.0.1', port: 5432, user: 'alice', ssl: false, production: false }, '', () => { losses++; });
      await startup;
      socket.emit('data', Buffer.concat([backendMessage('R', Buffer.alloc(4)), backendMessage('Z', Buffer.from('I'))]));
      driver = await opened;

      const begin = driver.query('BEGIN');
      await once(socket, 'write');
      const inTransaction = backendMessage('Z', Buffer.from('T'));
      socket.emit('data', Buffer.concat([backendMessage('C', Buffer.from('BEGIN\0')), inTransaction]));
      await begin;
      assert.equal(await driver.transactionStatus(), 'active');

      const description = backendMessage('T', Buffer.concat([Buffer.from('\0\x01value\0'), Buffer.from('00000000000000000019ffffffffffff0000', 'hex')]));
      const short = textRow('ok');
      const wide = textRow('x'.repeat(2500));
      const ordinary = driver.query('SELECT value', [], undefined, Infinity, false, 4096);
      await once(socket, 'write');
      socket.emit('data', description.subarray(0, 3));
      socket.emit('data', Buffer.concat([description.subarray(3), short, wide.subarray(0, 7)]));
      socket.emit('data', Buffer.concat([wide.subarray(7), backendMessage('C', Buffer.from('SELECT 2\0')), inTransaction]));
      const result = await ordinary;
      assert.deepEqual(result.rows, [['ok']]);
      assert.equal(result.byteLimitReached, true);

      let fetched = 0;
      const pending = assert.rejects(driver.query('SELECT value', [], () => { fetched++; }), /16 MiB wire limit.*session was closed/);
      const queued = assert.rejects(driver.query('ROLLBACK'), /session was closed/);
      await once(socket, 'write');
      const oversized = backendMessage(type, Buffer.alloc(0));
      oversized.writeUInt32BE(16 * 1024 * 1024, 1);
      socket.emit('data', Buffer.concat([description, short, oversized.subarray(0, split || 5)]));
      if (split) {
        assert.equal(socket.destroyed, false);
        socket.emit('data', oversized.subarray(split));
      }
      assert.equal(socket.destroyed, true);
      assert.equal(fetched, 1);
      await Promise.all([pending, queued, closed]);
      await assert.rejects(driver.transactionStatus(), /session was closed/);
      assert.equal(await driver.cancel(), 'disconnected');
      assert.equal(losses, 1);
      assert.equal(writes, 4);
    } finally {
      pg.Client = Client;
      socket.destroy();
      await driver?.close();
    }
  });
}

test('cancelPostgres sends a real protocol packet and waits for loopback close', { timeout: 2_000 }, async () => {
  const server = createServer(socket => {
    let packet = Buffer.alloc(0);
    socket.on('data', data => {
      packet = Buffer.concat([packet, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
      if (packet.length >= 16) {
        assert.equal(packet.readInt32BE(0), 16);
        assert.equal(packet.readInt32BE(4), 80877102);
        assert.equal(packet.readInt32BE(8), 17);
        assert.equal(packet.readInt32BE(12), 29);
        socket.end();
      }
    });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await cancelPostgres({ host: '127.0.0.1', port: address.port, ssl: false, connectionTimeoutMillis: 1_000 }, 17, 29);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

let fakeMode: 'tls' | 'refused' | 'race' = 'tls';
let fakeSslRequests = 0;
let fakeCancels = 0;

class FakeConnection extends EventEmitter {
  stream = Object.assign(new EventEmitter(), {
    authorized: true as boolean, authorizationError: 'wrong CA', writable: true, writableEnded: false, destroyed: false,
    destroy() { this.destroyed = true; this.writable = false; },
  });

  attachListeners() {}
  connect() {
    this.emit('connect');
    if (fakeMode === 'tls' || fakeMode === 'refused') {
      this.emit('sslconnect');
      queueMicrotask(() => {
        this.stream.authorized = fakeMode !== 'refused';
        this.stream.emit('secureConnect');
      });
    }
  }
  requestSsl() { fakeSslRequests++; }
  cancel() {
    fakeCancels++;
    if (fakeMode === 'race') {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('peer reset'), { code: 'ECONNRESET' })));
      queueMicrotask(() => this.emit('end'));
      queueMicrotask(() => this.emit('error', Object.assign(new Error('late peer reset'), { code: 'ECONNRESET' })));
    } else queueMicrotask(() => this.emit('end'));
  }
}

test('cancelPostgres requests TLS and refuses to cancel before certificate verification', async () => {
  const Original = (pg as any).Connection;
  (pg as any).Connection = FakeConnection;
  try {
    fakeMode = 'tls';
    fakeSslRequests = fakeCancels = 0;
    await cancelPostgres({ host: 'db.example', port: 5432, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 100 }, 17, 29);
    assert.equal(fakeSslRequests, 1);
    assert.equal(fakeCancels, 1);

    fakeMode = 'refused';
    fakeSslRequests = fakeCancels = 0;
    await assert.rejects(
      cancelPostgres({ host: 'db.example', port: 5432, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 100 }, 17, 29),
      /wrong CA/,
    );
    assert.equal(fakeSslRequests, 1);
    assert.equal(fakeCancels, 0);
  } finally {
    (pg as any).Connection = Original;
  }
});

test('cancelPostgres tolerates cancellation close/error races and late errors', async () => {
  const Original = (pg as any).Connection;
  (pg as any).Connection = FakeConnection;
  try {
    fakeMode = 'race';
    fakeCancels = 0;
    await cancelPostgres({ host: 'db.example', port: 5432, ssl: false, connectionTimeoutMillis: 100 }, 17, 29);
    assert.equal(fakeCancels, 1);
  } finally {
    (pg as any).Connection = Original;
  }
});

test('cancelPostgres refuses to send when the cancellation socket is already unwritable', async () => {
  const Original = (pg as any).Connection;
  (pg as any).Connection = class extends FakeConnection {
    connect() { this.stream.writable = false; this.emit('connect'); }
    cancel() { fakeCancels++; }
  };
  try {
    fakeCancels = 0;
    await assert.rejects(
      cancelPostgres({ host: 'db.example', port: 5432, ssl: false, connectionTimeoutMillis: 100 }, 17, 29),
      /closed before the request was sent/i,
    );
    assert.equal(fakeCancels, 0);
  } finally {
    (pg as any).Connection = Original;
  }
});

test('cancellation uses the verified direct TLS negotiation resolved for the original session', async () => {
  const Original = (pg as any).Connection;
  const previous = process.env.PGSSLNEGOTIATION;
  try {
    process.env.PGSSLNEGOTIATION = 'direct';
    const opts = await postgresOptions({ host: 'db.example', port: 5432, user: 'alice', production: true }, '');
    const transport = resolvedPostgresTransport(new pg.Client(opts), 100);
    assert.equal(transport.sslnegotiation, 'direct');
    assert.deepEqual(transport.ssl, { rejectUnauthorized: true });
    process.env.PGSSLNEGOTIATION = 'postgres';
    (pg as any).Connection = FakeConnection;
    fakeMode = 'tls';
    fakeSslRequests = fakeCancels = 0;
    await cancelPostgres(transport, 17, 29);
    assert.equal(fakeSslRequests, 0);
    assert.equal(fakeCancels, 1);
    fakeMode = 'refused';
    await assert.rejects(cancelPostgres(transport, 17, 29), /wrong CA/);
    assert.equal(fakeCancels, 1);
  } finally {
    if (previous === undefined) delete process.env.PGSSLNEGOTIATION;
    else process.env.PGSSLNEGOTIATION = previous;
    (pg as any).Connection = Original;
  }
});
