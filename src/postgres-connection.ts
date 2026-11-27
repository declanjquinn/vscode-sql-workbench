import { EventEmitter } from 'node:events';
import { isIP } from 'node:net';
import { Socket } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import pg from 'pg';
import type { ClientConfig } from 'pg';

import type { ConnConfig } from './drivers.ts';
import { effectiveSsl, requireApprovedTransport } from './operation-target.ts';
import { approvedCa } from './private-ca.ts';
import { fieldMetadataBudgetBytes, fieldMetadataBudgetFields } from './result-budget.ts';

type PostgresConfig = Pick<ConnConfig, 'host' | 'port' | 'user' | 'database' | 'ssl' | 'ca' | 'caFingerprint' | 'production' | 'tlsServerName'>;
type PostgresTransport = Pick<ClientConfig, 'host' | 'port' | 'ssl' | 'sslnegotiation' | 'connectionTimeoutMillis'> & { targetHost?: string };

/** Keep pg's TLS/SNI host separate from the forwarded TCP address. */
function forwardedPostgresStream(targetHost: string, port: number) {
  const socket = new Socket();
  const connect = socket.connect.bind(socket);
  socket.connect = (() => {
    if (targetHost.startsWith('/')) return connect(`${targetHost}/.s.PGSQL.${port}`);
    return connect(port, targetHost);
  }) as typeof socket.connect;
  return socket;
}

/** Build the options shared by a PostgreSQL session and its cancellation connection. */
export async function postgresOptions(cfg: PostgresConfig, password: string): Promise<ClientConfig> {
  requireApprovedTransport(cfg, password);
  const secure = effectiveSsl(cfg);
  const ca = secure ? await approvedCa(cfg) : undefined;
  const tlsServerName = secure ? cfg.tlsServerName?.trim() || undefined : undefined;
  const host = tlsServerName ?? cfg.host;
  const identityName = tlsServerName ?? (isIP(cfg.host) ? cfg.host : undefined);
  const ssl = secure ? {
    rejectUnauthorized: true,
    ...(ca ? { ca } : {}),
    // pg overwrites `servername` from its network host. Keep the forwarded endpoint
    // address while making Node's certificate check use the operator-approved name.
    ...(identityName ? { checkServerIdentity: (_host: string, cert: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(identityName, cert) } : {}),
  } : false;
  return {
    host,
    port: cfg.port,
    user: cfg.user,
    database: cfg.database || cfg.user,
    password: () => password,
    ssl,
    connectionTimeoutMillis: 10_000,
    // pg sends and reads UTF-8 whatever the session uses, so start every session in UTF-8 over any role default.
    client_encoding: 'UTF8',
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ...(secure && tlsServerName && tlsServerName !== cfg.host ? { stream: () => forwardedPostgresStream(cfg.host, cfg.port) } : {}),
    // Keep every result as text, avoiding date conversion and numeric precision loss.
    types: { getTypeParser: () => (value: unknown) => value } as any,
  };
}

export function resolvedPostgresTransport(client: pg.Client, connectionTimeoutMillis?: number, targetHost?: string): PostgresTransport {
  // pg resolves PGSSLNEGOTIATION in its client constructor, outside the supplied options object.
  const { ssl, sslNegotiation } = client as unknown as { ssl: ClientConfig['ssl']; sslNegotiation: ClientConfig['sslnegotiation'] };
  return { host: client.host, port: client.port, ssl, sslnegotiation: sslNegotiation, connectionTimeoutMillis,
    ...(targetHost ? { targetHost } : {}) };
}

// pg exposes its wire connection at runtime without a public TypeScript declaration.
type WireConnection = EventEmitter & {
  stream: Socket;
  attachListeners(stream: EventEmitter): void;
  connect(portOrPath: number | string, host?: string): void;
  requestSsl(): void;
  cancel(processID: number, secretKey: number): void;
};

export function postgresWireConnection(client: pg.Client): WireConnection {
  return (client as unknown as { connection: WireConnection }).connection;
}

// Leave room above the retained-result budget for rows that the grid normally discards.
const maxPostgresMessageBytes = 16 * 1024 * 1024;
const maxCommandCompletions = 128;
const maxCommandTagBytes = 256;
const headerSize = 5;

function completeDiagnostic(body: Buffer) {
  const fields = new Set<number>();
  for (let offset = 0; offset < body.length;) {
    const field = body[offset++];
    if (field === 0) return offset === body.length;
    if (fields.has(field)) return false;
    fields.add(field);
    const end = body.indexOf(0, offset);
    if (end === -1) return false;
    offset = end + 1;
  }
  return false;
}

export function limitPostgresMessages(connection: WireConnection) {
  const attach = connection.attachListeners.bind(connection);
  // pg attaches its parser to the raw socket for plaintext, or to the decrypted stream for either TLS mode.
  connection.attachListeners = stream => {
    const input = new EventEmitter();
    attach(input);
    const header = Buffer.allocUnsafe(headerSize);
    let headerBytes = 0;
    let partial: Buffer | undefined;
    let expected = 0;
    let received = 0;
    let metadataBytes = 0;
    let metadataFields = 0;
    let commandCompletions = 0;
    const fail = (reason: string) => {
      partial = undefined;
      connection.stream.destroy(new Error(`${reason} The SQL session was closed.`));
      return 0;
    };
    const isFieldMetadata = (type: number) => type === 0x54 || type === 0x74;
    const frameSize = (bytes: Buffer, offset: number) => {
      const size = 1 + bytes.readUInt32BE(offset + 1);
      if (size < headerSize) return fail('A PostgreSQL message has an invalid length.');
      if (size > maxPostgresMessageBytes) return fail('A PostgreSQL message exceeds the 16 MiB wire limit.');
      const type = bytes[offset];
      if (isFieldMetadata(type)) { // RowDescription or ParameterDescription
        metadataBytes += size;
        if (size < headerSize + 2) return fail('PostgreSQL field metadata is incomplete.');
        if (metadataBytes > fieldMetadataBudgetBytes) return fail(`PostgreSQL field metadata exceeded the ${fieldMetadataBudgetBytes / 1024 / 1024} MiB limit.`);
      } else if (type === 0x43) { // CommandComplete
        if (size < headerSize + 2 || size > headerSize + maxCommandTagBytes) return fail('PostgreSQL sent a command completion with an invalid tag length.');
        // pg retains a Result for each completed statement in a simple query.
        if (++commandCompletions > maxCommandCompletions) return fail(`A PostgreSQL response exceeded the ${maxCommandCompletions} command completion limit.`);
      } else if (type === 0x5a && size !== headerSize + 1) { // ReadyForQuery
        return fail('PostgreSQL sent an invalid ReadyForQuery message.');
      }
      return size;
    };
    const checkFieldCount = (frame: Buffer) => {
      if (isFieldMetadata(frame[0]) && metadataFields + frame.readUInt16BE(headerSize) > fieldMetadataBudgetFields) {
        return fail(`PostgreSQL response declares more than ${fieldMetadataBudgetFields} field definitions.`);
      }
      return true;
    };
    const deliver = (frame: Buffer) => {
      const type = frame[0];
      if (type === 0x45 || type === 0x4e) { // ErrorResponse or NoticeResponse
        // pg-protocol assumes every diagnostic field and list is terminated.
        if (!completeDiagnostic(frame.subarray(headerSize))) return fail('PostgreSQL sent an invalid diagnostic.');
      } else if (isFieldMetadata(type)) {
        if (!checkFieldCount(frame)) return;
        metadataFields += frame.readUInt16BE(headerSize);
      } else if (type === 0x43) {
        if (frame.indexOf(0, headerSize) !== frame.length - 1) return fail('PostgreSQL sent an invalid command tag.');
      } else if (type === 0x5a) { // ReadyForQuery
        const status = frame[headerSize];
        if (status !== 0x49 && status !== 0x54 && status !== 0x45) return fail('PostgreSQL sent an invalid ReadyForQuery message.'); // I, T or E
      }
      // A decoder may only see bytes belonging to this message.
      try {
        input.emit('data', frame);
        if (type === 0x5a) {
          // pg has handed off the previous Query's results.
          metadataBytes = 0;
          metadataFields = 0;
          commandCompletions = 0;
        }
      } catch { fail('A PostgreSQL response could not be decoded.'); }
    };
    stream.once('end', () => {
      if (headerBytes || partial) fail('A PostgreSQL response ended before the message was complete.');
      input.emit('end');
    });
    stream.on('data', (chunk: Buffer) => {
      for (let offset = 0; offset < chunk.length && !connection.stream.destroyed;) {
        if (!partial) {
          const available = chunk.length - offset;
          if (!headerBytes && available >= headerSize) {
            const size = frameSize(chunk, offset);
            if (!size) return;
            if (size <= available) {
              deliver(chunk.subarray(offset, offset + size));
              offset += size;
              continue;
            }
            partial = Buffer.allocUnsafe(available);
            expected = size;
            received = 0;
          } else {
            const take = Math.min(headerSize - headerBytes, available);
            chunk.copy(header, headerBytes, offset, offset + take);
            headerBytes += take;
            offset += take;
            if (headerBytes < headerSize) return;
            const size = frameSize(header, 0);
            if (!size) return;
            partial = Buffer.allocUnsafe(headerSize);
            header.copy(partial);
            expected = size;
            received = headerSize;
            headerBytes = 0;
          }
        }
        const take = Math.min(expected - received, chunk.length - offset);
        const end = received + take;
        if (end > partial.length) {
          const larger = Buffer.allocUnsafe(Math.min(expected, Math.max(end, partial.length * 2)));
          partial.copy(larger, 0, 0, received);
          partial = larger;
        }
        chunk.copy(partial, received, offset, offset + take);
        offset += take;
        if (end === expected) {
          const frame = partial.subarray(0, end);
          partial = undefined;
          deliver(frame);
        } else if (received < headerSize + 2 && end >= headerSize + 2 && !checkFieldCount(partial)) {
          return;
        }
        received = end;
      }
    });
  };
}

export function cancelPostgres(opts: PostgresTransport, processID: number, secretKey: number): Promise<void> {
  const { host = 'localhost', port = 5432, ssl, sslnegotiation } = opts;
  const Connection = (pg as unknown as {
    Connection: new (opts: { ssl: ClientConfig['ssl']; sslNegotiation?: ClientConfig['sslnegotiation'] }) => WireConnection;
  }).Connection;
  const targetHost = opts.targetHost ?? host;
  const con = new Connection({ ssl, sslNegotiation: sslnegotiation,
    ...(targetHost !== host ? { stream: () => forwardedPostgresStream(targetHost, port) } : {}) });
  limitPostgresMessages(con);
  return new Promise((resolve, reject) => {
    let sent = false;
    let finished = false;
    const timer = setTimeout(() => fail(new Error('The stop request timed out. Press Stop again to close the connection.')),
      opts.connectionTimeoutMillis || 10_000);
    function fail(error: unknown) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(error);
      con.stream.destroy();
    }
    function send() {
      if (finished || sent) return;
      if (con.stream.destroyed || !con.stream.writable || con.stream.writableEnded) {
        return fail(new Error('The cancellation connection closed before the request was sent.'));
      }
      try {
        con.cancel(processID, secretKey);
        sent = true;
      } catch (error) { fail(error); }
    }
    // An open connection can still report a reset as the server closes after reading the packet.
    con.on('error', (error: NodeJS.ErrnoException) => {
      if (sent && ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code ?? '')) return;
      fail(error);
    });
    con.once('end', () => {
      if (finished) return;
      if (!sent) return fail(new Error('The cancellation connection closed before the request was sent.'));
      finished = true;
      clearTimeout(timer);
      resolve();
    });
    con.once('connect', () => {
      if (!ssl) return send();
      if (!finished && sslnegotiation !== 'direct') {
        try { con.requestSsl(); } catch (error) { fail(error); }
      }
    });
    if (ssl) con.once('sslconnect', () => {
      // pg emits sslconnect when it attaches TLS. Node verifies the certificate before secureConnect.
      const socket = con.stream as TLSSocket;
      socket.once('secureConnect', () => {
        if (socket.authorized) send();
        else fail(new Error(String(socket.authorizationError ?? 'TLS certificate verification failed.')));
      });
    });
    try {
      if (host.startsWith('/')) con.connect(`${host}/.s.PGSQL.${port}`);
      else con.connect(port, host);
    } catch (error) { fail(error); }
  });
}
