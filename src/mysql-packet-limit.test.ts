import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitMySqlPackets, wireLimitedResults } from './mysql-packet-limit.ts';

const limit = 16 * 1024 * 1024;

function packet(payloadLength: number, sequenceId = 0) {
  const p = Buffer.alloc(4 + payloadLength);
  p.writeUIntLE(payloadLength, 0, 3);
  p[3] = sequenceId;
  return p;
}

function guarded(compress = false) {
  const fed: Buffer[] = [];
  const conn = {
    config: { compress },
    packetParser: { execute: (chunk: Buffer) => { fed.push(chunk); }, hasPendingData: () => fed.length > 0 },
    stream: { destroyed: false, error: undefined as Error | undefined, destroy(e: Error) { this.destroyed = true; this.error = e; } },
    _command: null as object | null,
    handlePacket() {},
  };
  const responseLimit = limitMySqlPackets(conn);
  const feed = (...chunks: Buffer[]) => chunks.forEach(c => conn.packetParser.execute(c));
  const bytes = () => Buffer.concat(fed).length;
  return { conn, fed, feed, bytes, responseLimit };
}

function guardedCommand(command: object) {
  const conn = {
    config: { compress: false },
    packetParser: { execute() {}, hasPendingData: () => false },
    _command: command,
    handled: 0,
    stream: { destroyed: false, error: undefined as Error | undefined, destroy(e: Error) { this.destroyed = true; this.error = e; } },
    handlePacket(_packet?: unknown) { this.handled++; },
  };
  limitMySqlPackets(conn);
  const packet = (payload: Buffer) => ({ buffer: Buffer.concat([Buffer.alloc(4), payload]), offset: 4, end: 4 + payload.length });
  return { conn, receive: (payload: Buffer) => conn.handlePacket!(packet(payload)) };
}

const wireLimit = /^A MySQL packet exceeds the 16 MiB wire limit\. The SQL session was closed\.$/;

test('mysql2 starts a queued command before receiving its first packet', () => {
  const { conn } = guardedCommand({});
  conn.handlePacket();
  assert.equal(conn.handled, 1);
  assert.equal(conn.stream.destroyed, false);
});

test('normal traffic passes through unchanged, including several packets per chunk and split headers', () => {
  const { conn, fed, feed } = guarded();
  const stream = Buffer.concat([packet(5, 1), packet(0, 2), packet(300, 3), packet(0xffffff - 1, 4)]);
  feed(stream.subarray(0, 2));
  assert.deepEqual(fed, [], 'a split header is held back');
  assert.equal(conn.packetParser.hasPendingData(), true);
  feed(stream.subarray(2, 11), stream.subarray(11, 12), stream.subarray(12));
  assert.equal(conn.stream.destroyed, false);
  assert.deepEqual(Buffer.concat(fed), stream);
  assert.equal(conn.packetParser.hasPendingData(), true);
});

test('a packet one byte over 16 MiB closes the session before the excess reaches the parser', () => {
  const { conn, fed, feed } = guarded();
  // A physical payload tops out at 0xFFFFFF, one byte under 16 MiB, so an oversized packet always has a continuation.
  const ok = packet(3);
  const big = Buffer.alloc(4);
  big.writeUIntLE(0xffffff, 0, 3);
  feed(Buffer.concat([ok, big]));
  assert.equal(conn.stream.destroyed, false, 'a full-size first part is within the limit');
  const next = Buffer.alloc(4);
  next.writeUIntLE(2, 0, 3);
  next[3] = 1;
  feed(Buffer.alloc(0xffffff), next);
  assert.equal(conn.stream.destroyed, true);
  assert.match(conn.stream.error!.message, wireLimit);
  assert.equal(fed.at(-1)!.length, 0xffffff, 'the continuation header is withheld');
  feed(Buffer.alloc(2));
  assert.equal(fed.at(-1)!.length, 0xffffff, 'nothing is parsed after closing');
});

test('an oversized packet built from 0xFFFFFF continuations is refused at the header that crosses the limit', () => {
  const { conn, fed, feed } = guarded();
  const first = packet(0xffffff, 0);
  const second = packet(0xffffff, 1);
  // Each physical payload is below 16 MiB, but together they exceed it.
  feed(Buffer.concat([packet(1, 9), first]), second.subarray(0, 4));
  assert.equal(conn.stream.destroyed, true);
  assert.match(conn.stream.error!.message, wireLimit);
  assert.equal(Buffer.concat(fed).length, 5 + first.length);
});

test('a header split across chunks is still checked', () => {
  for (const split of [1, 2, 3]) {
    const { conn, fed, feed } = guarded();
    const header = packet(0, 0);
    header.writeUIntLE(0xffffff, 0, 3);
    const continuation = packet(0, 1);
    continuation.writeUIntLE(2, 0, 3);
    feed(header, Buffer.alloc(0xffffff), continuation.subarray(0, split));
    assert.equal(conn.stream.destroyed, false);
    feed(continuation.subarray(split));
    assert.equal(conn.stream.destroyed, true);
    assert.equal(Buffer.concat(fed).length, 4 + 0xffffff);
  }
});

function inState(command: object, paused = false) {
  const guard = guarded();
  return { ...guard, conn: Object.assign(guard.conn, { _command: command, _paused: paused, sequenceId: 2 }) };
}

test('a row that needs a continuation packet is skipped unread, keeping later packets and sequence ids in step', () => {
  const command = { next: { name: 'row' }, _resultIndex: 0 };
  const { conn, fed, feed } = inState(command);
  const before = packet(3, 1);
  const after = Buffer.concat([packet(7, 5), packet(5, 6)]); // A later row, then EOF.
  const stream = Buffer.concat([before, packet(0xffffff, 2), packet(0xffffff, 3), packet(2, 4), after]);
  const second = before.length + 4 + 0xffffff, third = second + 4 + 0xffffff, later = third + 6;
  // Split inside every header, including the skipped ones.
  const cuts = [0, before.length + 2, second + 1, third + 3, later + 2, stream.length];
  feed(...cuts.slice(1).map((end, i) => stream.subarray(cuts[i], end)));
  assert.equal(conn.stream.destroyed, false);
  assert.deepEqual(Buffer.concat(fed), Buffer.concat([before, after]));
  assert.equal(conn.sequenceId, 5, 'mysql2 expects the next row to carry sequence id 5');
  assert.ok(wireLimitedResults.has(command));

  // A payload of exactly 0xFFFFFF also needs a continuation, so the largest row kept is 16 MiB - 2 bytes.
  const exact = inState({ next: { name: 'row' }, _resultIndex: 0 });
  exact.feed(packet(0xffffff, 2), packet(0, 3), packet(0xfffffe, 4));
  assert.deepEqual(exact.fed.map(chunk => chunk.length), [4 + 0xfffffe]);
  assert.equal(exact.conn.sequenceId, 4);
});

test('only a row is skipped, and only a row in the first result set truncates the result', () => {
  const later = { next: { name: 'row' }, _resultIndex: 1 };
  const call = inState(later);
  call.feed(packet(0xffffff, 2), packet(2, 3));
  assert.equal(call.conn.stream.destroyed, false);
  assert.equal(wireLimitedResults.has(later), false);
  // Field definitions, a paused connection (its state lags) and no command at all still close the session.
  for (const [command, paused] of [[{ next: { name: 'readField' } }, false], [{ next: { name: 'row' } }, true], [{}, false]] as const) {
    const { conn, fed, feed } = inState(command, paused);
    feed(packet(0xffffff, 2), packet(2, 3));
    assert.match(conn.stream.error!.message, wireLimit);
    assert.equal(Buffer.concat(fed).length, 4 + 0xffffff);
  }
});

test('a logical packet of exactly 16 MiB is allowed and the count resets for the next packet', () => {
  const { conn, bytes, feed } = guarded();
  const atLimit = Buffer.concat([packet(0xffffff, 0), packet(limit - 0xffffff, 1)]);
  feed(atLimit, packet(0xffffff, 2), packet(0, 3), packet(10, 4));
  assert.equal(conn.stream.destroyed, false);
  assert.equal(bytes(), atLimit.length + 4 + 0xffffff + 4 + 14);
});

test('compressed connections are refused', () => {
  assert.throws(() => guarded(true), /Compressed MySQL connections are not supported/);
});

test('a connection without the patched mysql2 members is refused instead of running unlimited', () => {
  const stream = { destroyed: false, destroy() {} };
  assert.throws(() => limitMySqlPackets({ config: {}, packetParser: { execute() {} }, stream, _command: null }), /packet internals changed/);
  assert.throws(() => limitMySqlPackets({ config: {}, packetParser: { execute() {} }, stream, handlePacket() {} }), /packet internals changed/);
  assert.throws(() => limitMySqlPackets({ config: {}, stream, _command: null, handlePacket() {} }), /packet internals changed/);
});

test('aggregate bootstrap limit stops excess packets before the driver receives them', () => {
  const { conn, bytes, feed, responseLimit } = guarded();
  feed(packet(50)); // The login is outside the bootstrap budget.
  responseLimit(24);
  feed(packet(3), packet(5)); // Identity response.
  feed(Buffer.concat([packet(4), packet(6)])); // Policy response exceeds the same budget.
  assert.equal(conn.stream.destroyed, true);
  assert.equal(bytes(), 54 + 7 + 9 + 8);
  assert.match(conn.stream.error!.message, /bootstrap response exceeded/);
});

test('MySQL declared field counts are refused before mysql2 accumulates definitions', () => {
  const result = guardedCommand({ next: { name: 'resultsetHeader' } });
  result.receive(Buffer.from([0xfc, 0x11, 0x27])); // 10,001 columns
  assert.equal(result.conn.handled, 0);
  assert.match(result.conn.stream.error!.message, /more than 10000 field definitions/i);

  const prepared = Buffer.alloc(12);
  prepared.writeUInt16LE(0x2711, 5);
  const prepareResult = guardedCommand({ next: { name: 'prepareHeader' } });
  prepareResult.receive(prepared);
  assert.equal(prepareResult.conn.handled, 0);
  assert.match(prepareResult.conn.stream.error!.message, /more than 10000 field definitions/i);
});

test('MySQL field-definition state allows a normal declared result', () => {
  const result = guardedCommand({ next: { name: 'resultsetHeader' } });
  result.receive(Buffer.from([1]));
  assert.equal(result.conn.stream.destroyed, false);
  assert.equal(result.conn.handled, 1);
});
