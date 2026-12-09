// mysql2 runs its parser at runtime without a public TypeScript declaration.
import { fieldMetadataBudgetBytes, fieldMetadataBudgetFields } from './result-budget.ts';

type PacketParser = { execute(chunk: Buffer): void; hasPendingData(): boolean };
type WireConnection = {
  config: { compress?: unknown };
  packetParser: PacketParser;
  stream: { destroyed: boolean; destroy(error: Error): void };
  sequenceId: number;
  _paused?: boolean;
  _command?: MySqlCommand;
  handlePacket?: (packet?: MySqlPacket) => void;
};
type MySqlPacket = { buffer: Buffer; offset: number; end: number };
type MySqlCommand = {
  next?: { name?: string };
  _resultIndex?: number;
  _fieldCount?: number;
  _receivedFieldsCount?: number;
  _currentFields?: unknown[];
  fieldCount?: number;
  parameterCount?: number;
  fields?: unknown[];
  parameterDefinitions?: unknown[];
};

// Match the PostgreSQL message cap, leaving room above the retained-result budget for rows the grid discards.
const maxMySqlPacketBytes = 16 * 1024 * 1024;
const maxPhysicalPayload = 0xffffff;
/** mysql2 commands whose first result set lost a row that needed more than one physical packet. */
export const wireLimitedResults = new WeakSet<object>();

function lengthCodedCount(buffer: Buffer, start: number, end: number) {
  if (start >= end) return;
  const marker = buffer[start];
  if (marker < 0xfc) return marker;
  if (marker === 0xfc && start + 3 <= end) return buffer.readUInt16LE(start + 1);
  if (marker === 0xfd && start + 4 <= end) return buffer.readUIntLE(start + 1, 3);
  if (marker === 0xfe && start + 9 <= end) {
    const value = Number(buffer.readBigUInt64LE(start + 1));
    return Number.isSafeInteger(value) ? value : fieldMetadataBudgetFields + 1;
  }
}

function commandFieldCount(command: MySqlCommand) {
  const state = command.next?.name;
  if (state === 'readParameter' && Array.isArray(command.parameterDefinitions) && Number.isInteger(command.parameterCount)) {
    return command.parameterCount! - command.parameterDefinitions.length;
  }
  if (state !== 'readField') return 0;
  if (Array.isArray(command._currentFields) && Number.isInteger(command._fieldCount) && Number.isInteger(command._receivedFieldsCount)) {
    return command._fieldCount! - command._receivedFieldsCount!;
  }
  if (Array.isArray(command.fields) && Number.isInteger(command.fieldCount)) return command.fieldCount! - command.fields.length;
  return 0;
}

function declaredResultFields(command: MySqlCommand, buffer: Buffer, start: number, end: number) {
  const state = command.next?.name;
  if (state === 'prepareHeader') {
    if (start + 9 > end || buffer[start] !== 0) return 0;
    return buffer.readUInt16LE(start + 5) + buffer.readUInt16LE(start + 7);
  }
  if (state !== 'resultsetHeader' || buffer[start] === 0 || buffer[start] === 0xff || buffer[start] === 0xfb) return 0;
  return lengthCodedCount(buffer, start, end) ?? 0;
}

function fieldBudgetError(command: MySqlCommand, packet: MySqlPacket, budget: { count: number; bytes: number }) {
  const start = packet.offset;
  const end = packet.end;
  const declared = declaredResultFields(command, packet.buffer, start, end);
  if (declared > fieldMetadataBudgetFields || budget.count + declared > fieldMetadataBudgetFields) {
    return new Error(`A MySQL response declares more than ${fieldMetadataBudgetFields} field definitions. The SQL session was closed.`);
  }
  const fields = commandFieldCount(command);
  if (fields <= 0) return;
  if (fields > fieldMetadataBudgetFields || budget.count + fields > fieldMetadataBudgetFields) {
    return new Error(`A MySQL response declares more than ${fieldMetadataBudgetFields} field definitions. The SQL session was closed.`);
  }
  const bytes = end - start;
  if (budget.count + 1 > fieldMetadataBudgetFields || budget.bytes + bytes > fieldMetadataBudgetBytes) {
    return new Error(`MySQL field metadata exceeded the ${fieldMetadataBudgetBytes / 1024 / 1024} MiB limit. The SQL session was closed.`);
  }
  budget.count++;
  budget.bytes += bytes;
}

/** Close the session before mysql2 buffers a logical packet, including its continuations, over 16 MiB. A result row
 * that needs more than one physical packet is skipped unread instead, so mysql2 sees the rest of the result. */
export function limitMySqlPackets(connection: object) {
  const wire = connection as WireConnection;
  // Compression swaps in a parser with 7-byte frames that this check would not see.
  if (wire.config.compress) throw new Error('Compressed MySQL connections are not supported.');
  // A mysql2 upgrade that moved these members would otherwise skip both limits below without an error.
  if (typeof wire.packetParser?.execute !== 'function' || typeof wire.handlePacket !== 'function' || !('_command' in wire)) {
    throw new Error('This mysql2 version is not supported: its packet internals changed.');
  }
  const parser = wire.packetParser;
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let bodyBytes = 0;
  let logicalBytes = 0;
  let dropping = false;
  let responseBytesLeft = Infinity;
  // handlePacket runs after framing but before mysql2 turns field-definition
  // packets into its retained _fields arrays. Keep the aggregate command budget
  // here so prepared metadata and CALL result sets share one cap.
  const commandBudgets = new WeakMap<object, { count: number; bytes: number }>();
  const handlePacket = wire.handlePacket;
  if (handlePacket) {
    wire.handlePacket = function (packet) {
      if (wire.stream.destroyed) return;
      const command = wire._command;
      // mysql2 also invokes handlePacket() without input to start a queued command.
      if (command && packet) {
        const budget = commandBudgets.get(command) ?? { count: 0, bytes: 0 };
        commandBudgets.set(command, budget);
        try {
          const error = fieldBudgetError(command, packet, budget);
          if (error) {
            wire.stream.destroy(error);
            return;
          }
        } catch (error) {
          wire.stream.destroy(error instanceof Error ? error : new Error(String(error)));
          return;
        }
      }
      return handlePacket.call(this, packet);
    };
  }
  // Both the plaintext socket and the socket startTLS swaps in feed bytes through connection.packetParser.execute.
  wire.packetParser = {
    // Header bytes held back here are pending too: TLS setup refuses data that arrived before the handshake.
    hasPendingData: () => headerBytes > 0 || bodyBytes > 0 || parser.hasPendingData(),
    execute(chunk) {
      if (wire.stream.destroyed) return;
      // Bytes before `fed` have reached the parser, been dropped, or are held in `header`.
      let fed = 0;
      const feed = (end: number) => {
        if (end > fed) parser.execute(chunk.subarray(fed, end));
        fed = end;
      };
      for (let offset = 0; offset < chunk.length;) {
        if (bodyBytes > 0) {
          const size = Math.min(bodyBytes, chunk.length - offset);
          bodyBytes -= size;
          offset += size;
          if (dropping) fed = offset;
          continue;
        }
        const start = offset;
        const held = headerBytes > 0;
        const size = Math.min(header.length - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + size);
        headerBytes += size;
        offset += size;
        // A split header waits here until its length decides whether mysql2 may see the packet.
        if (headerBytes < header.length) {
          feed(start);
          return;
        }

        headerBytes = 0;
        bodyBytes = header.readUIntLE(0, 3);
        // A skip covers the body of its last part too, and ends where the next logical packet starts.
        const first = logicalBytes === 0;
        if (first) dropping = false;
        logicalBytes += bodyBytes;
        responseBytesLeft -= bodyBytes + header.length;
        // shortcut: rows of 16 MiB - 1 and 16 MiB, which the cap allows, are skipped too because the decision is made at the
        // first part; hold that part back (up to 16 MiB) until its continuation header if those two sizes ever matter.
        if (first && bodyBytes === maxPhysicalPayload && responseBytesLeft >= 0) {
          // mysql2 handles the packets before this one synchronously, so its command state is current.
          feed(start);
          if (wire.stream.destroyed) return;
          const command = wire._command;
          // Only a row can be skipped: the next packet is another row, EOF or ERR in both the text and binary protocols.
          if (command?.next?.name === 'row' && !wire._paused) {
            dropping = true;
            if (!command._resultIndex) wireLimitedResults.add(command);
          }
        }
        if (dropping) {
          // mysql2 expects one sequence id per physical packet, including those it never sees.
          wire.sequenceId = (wire.sequenceId + 1) % 256;
          if (bodyBytes < maxPhysicalPayload) logicalBytes = 0;
          fed = offset;
          continue;
        }
        if (logicalBytes > maxMySqlPacketBytes || responseBytesLeft < 0) {
          feed(start);
          wire.stream.destroy(new Error(responseBytesLeft < 0 ? 'The MySQL bootstrap response exceeded its wire limit.'
            : 'A MySQL packet exceeds the 16 MiB wire limit. The SQL session was closed.'));
          return;
        }
        if (held) {
          parser.execute(Buffer.from(header));
          fed = offset;
        }
        // A full-size payload continues in the next physical packet.
        if (bodyBytes < maxPhysicalPayload) logicalBytes = 0;
      }
      feed(chunk.length);
    },
  };
  return (bytes: number) => { responseBytesLeft = bytes; };
}
