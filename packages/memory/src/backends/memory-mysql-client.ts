import { createConnection, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

import {
  MYSQL_CAPABILITY,
  MYSQL_COMMAND,
  MySqlPacketParser,
  cachingSha2RsaResponse,
  cachingSha2Scramble,
  cleartextPasswordResponse,
  decodeColumnDefinitionName,
  decodeMySqlError,
  decodeMySqlHandshake,
  decodeOkAffectedRows,
  decodeTextRow,
  encodeMySqlHandshakeResponse,
  encodeMySqlPacket,
  encodeMySqlSslRequest,
  isEofPacket,
  isErrPacket,
  mysqlClientCapabilities,
  nativePasswordScramble,
  readLenEncInt,
  type MySqlAuthPath,
  type MySqlPacket,
  type MySqlResult
} from "./memory-mysql-protocol.js";

/**
 * THE MySQL TRANSPORT: a `node:net`/`node:tls` socket, the protocol-41 handshake, and `COM_QUERY`.
 *
 * The stateful half of the protocol (`memory-mysql-protocol.ts` holds the pure half). Three pieces of
 * state are easy to get wrong and each fails in a way that does not look like itself:
 *
 *  1. **Sequence ids.** They reset to 0 at the start of every COMMAND but CONTINUE across the whole
 *     auth exchange — the server's handshake is 0, the client's response is 1, an auth-switch reply is
 *     3, and so on. A wrong id makes the server drop the connection with no error packet at all, which
 *     debugs like a hang rather than like a protocol bug.
 *  2. **The TLS upgrade happens MID-handshake.** The client reads the plaintext handshake, sends a
 *     32-byte SSLRequest in the clear, and only then wraps the SAME socket with `tls.connect`; the
 *     real HandshakeResponse is the first thing written to the encrypted stream. So the socket is
 *     swapped underneath the parser, and the parser is RESET at the swap — any bytes still buffered
 *     are pre-TLS plaintext and parsing them as ciphertext frames would desynchronise the stream.
 *  3. **Auth is a negotiation, not a formula.** The plugin named in the handshake is the SERVER's
 *     default, not this user's. A `mysql_native_password` user on a MySQL 8 server answers the
 *     caching-sha2 response with an AuthSwitchRequest and a FRESH nonce; a caching-sha2 user answers
 *     with `perform_full_authentication` whenever the server's SHA-2 cache is cold for them. Which
 *     path ran is therefore a runtime FACT, and {@link MySqlQueryClient.authPath} reports it so a
 *     measurement can print the path instead of assuming it.
 *
 * TLS is the whole of the `azure_mysql` story: Azure Database for MySQL requires an encrypted
 * connection, so mem0's separate `azure_mysql` engine is, at this layer, this client with `tls: true`
 * — a configuration row, not a second driver.
 */

/** The injectable transport: one SQL statement in, one text-protocol result out. */
export interface MySqlQueryClient {
  query(sql: string): Promise<MySqlResult>;
  /** Which auth path actually ran, once connected. `undefined` before the first statement. */
  readonly authPath?: MySqlAuthPath | undefined;
  close?(): Promise<void>;
}

/** Options for the default MySQL connection of the MySQL store. */
export interface MySqlClientOptions {
  /**
   * Server host.
   *
   * @default "127.0.0.1"
   */
  readonly host?: string;
  /**
   * Server port.
   *
   * @default 3306
   */
  readonly port?: number;
  /**
   * User to authenticate as.
   *
   * @default "root"
   */
  readonly user?: string;
  /**
   * Password for `user`.
   *
   * @default ""
   */
  readonly password?: string;
  /** Database selected at connect. When omitted, no database is selected at connect. */
  readonly database?: string;
  /**
   * Encrypt the connection. Defaults to `true` (required, server certificate verified) for remote hosts, and
   * `false` for loopback (`127.0.0.0/8`, `::1`, `localhost`) and Unix socket paths (`host` starting with `/`).
   *
   * Pass `tls: false` to connect unencrypted to a remote host (emits one warning per connect), or pass an
   * object to supply `ca`, `servername`, or `rejectUnauthorized: false` (for a local self-signed container).
   * Azure Database for MySQL presents a publicly rooted certificate and verifies against the platform trust store.
   *
   * @default true (remote); false (loopback/socket)
   */
  readonly tls?: boolean | { readonly rejectUnauthorized?: boolean; readonly ca?: string | readonly string[]; readonly servername?: string };
  /**
   * How long to wait for each packet from the server, in milliseconds. A wait that runs longer fails with a
   * timeout error, so a slow query fails only when the server sends nothing for this long.
   *
   * @default 120000
   */
  readonly timeoutMs?: number;
}

/** IPv4 dotted-quad or anything containing a colon (IPv6). Hostnames never match either. */
function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

const AUTH_MORE_DATA = 0x01;
const FAST_AUTH_SUCCESS = 0x03;
const PERFORM_FULL_AUTHENTICATION = 0x04;
const REQUEST_PUBLIC_KEY = 0x02;

/** Create a lazy, serialized MySQL text-protocol client; TLS is required by default on remote hosts and off on loopback or Unix sockets. */
export function createMySqlClient(options: MySqlClientOptions = {}): MySqlQueryClient {
  const host = ownField(options, "host") ?? "127.0.0.1";
  const port = ownField(options, "port") ?? 3306;
  const user = ownField(options, "user") ?? "root";
  const password = ownField(options, "password") ?? "";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const parser = new MySqlPacketParser();

  let socket: Socket | TLSSocket | undefined;
  let encrypted = false;
  let closed = false;
  let authPath: MySqlAuthPath | undefined;
  let failure: Error | undefined;

  const inbox: MySqlPacket[] = [];
  let awaiting: { resolve: (packet: MySqlPacket) => void; reject: (error: Error) => void } | undefined;

  const fail = (error: Error): void => {
    failure ??= error;
    const waiter = awaiting;
    awaiting = undefined;
    waiter?.reject(error);
  };

  const deliver = (chunk: Buffer): void => {
    let packets: MySqlPacket[];
    try {
      packets = parser.push(chunk);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const packet of packets) {
      const waiter = awaiting;
      if (waiter !== undefined) {
        awaiting = undefined;
        waiter.resolve(packet);
      } else {
        inbox.push(packet);
      }
    }
  };

  const nextPacket = (): Promise<MySqlPacket> => {
    const buffered = inbox.shift();
    if (buffered !== undefined) {
      return Promise.resolve(buffered);
    }
    if (failure !== undefined) {
      return Promise.reject(failure);
    }
    return new Promise<MySqlPacket>((resolve, reject) => {
      const timer = setTimeout(() => {
        awaiting = undefined;
        reject(new Error(`mysql: timed out after ${timeoutMs}ms waiting for a server packet`));
      }, timeoutMs);
      awaiting = {
        resolve: (packet) => {
          clearTimeout(timer);
          resolve(packet);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      };
    });
  };

  const attach = (target: Socket | TLSSocket): void => {
    target.on("data", deliver);
    target.on("error", (error: Error) => fail(error));
    target.on("close", () => {
      if (!closed) {
        fail(new Error("mysql: connection closed"));
      }
    });
  };

  const write = (payload: Buffer, sequenceId: number): void => {
    socket?.write(encodeMySqlPacket(payload, sequenceId));
  };

  /** Read the packet that concludes an auth exchange: OK, or the server's own error. */
  const expectOk = async (): Promise<void> => {
    const packet = await nextPacket();
    if (isErrPacket(packet.payload)) {
      throw decodeMySqlError(packet.payload);
    }
    if (packet.payload.readUInt8(0) !== 0x00) {
      throw new Error(`mysql: expected an OK packet to finish authentication, got 0x${packet.payload.readUInt8(0).toString(16)}`);
    }
  };

  /**
   * Answer `perform_full_authentication`. Over TLS the password goes in the clear (the transport is
   * the protection); over a plaintext socket the client asks the server for its RSA public key and
   * encrypts the nonce-XORed password with it.
   */
  const fullAuthentication = async (nonce: Buffer, sequenceId: number): Promise<MySqlAuthPath> => {
    if (encrypted) {
      write(cleartextPasswordResponse(password), sequenceId);
      await expectOk();
      return "caching_sha2_password/full-cleartext-tls";
    }
    write(Buffer.from([REQUEST_PUBLIC_KEY]), sequenceId);
    const keyPacket = await nextPacket();
    if (isErrPacket(keyPacket.payload)) {
      throw decodeMySqlError(keyPacket.payload);
    }
    if (keyPacket.payload.readUInt8(0) !== AUTH_MORE_DATA) {
      throw new Error("mysql: server did not return a public key for full authentication");
    }
    const pem = keyPacket.payload.subarray(1).toString("utf8");
    write(cachingSha2RsaResponse(password, nonce, pem), keyPacket.sequenceId + 1);
    await expectOk();
    return "caching_sha2_password/full-rsa";
  };

  /** The reply to a first auth response, for either plugin. Returns the path that ran. */
  const resolveAuthReply = async (plugin: string, nonce: Buffer): Promise<MySqlAuthPath> => {
    const packet = await nextPacket();
    const payload = packet.payload;
    if (isErrPacket(payload)) {
      throw decodeMySqlError(payload);
    }
    const marker = payload.readUInt8(0);
    if (marker === 0x00) {
      return plugin === "mysql_native_password" ? "mysql_native_password" : "caching_sha2_password/fast";
    }
    if (marker === AUTH_MORE_DATA) {
      const status = payload.readUInt8(1);
      if (status === FAST_AUTH_SUCCESS) {
        await expectOk();
        return "caching_sha2_password/fast";
      }
      if (status === PERFORM_FULL_AUTHENTICATION) {
        return fullAuthentication(nonce, packet.sequenceId + 1);
      }
      throw new Error(`mysql: unexpected caching_sha2_password status 0x${status.toString(16)}`);
    }
    if (marker === 0xfe) {
      // AuthSwitchRequest: the server wants a DIFFERENT plugin, with a fresh nonce. This is the
      // ordinary path for a `mysql_native_password` user on a server whose default is caching-sha2 —
      // the handshake named the SERVER's default, and the user's plugin only surfaces here.
      const end = payload.indexOf(0, 1);
      const switchTo = payload.subarray(1, end === -1 ? payload.length : end).toString("utf8");
      const raw = payload.subarray((end === -1 ? payload.length : end) + 1);
      const switchNonce = raw.subarray(0, Math.max(0, raw.length - 1));
      if (switchTo === "mysql_native_password") {
        write(nativePasswordScramble(password, switchNonce), packet.sequenceId + 1);
        await expectOk();
        return "mysql_native_password";
      }
      if (switchTo === "caching_sha2_password") {
        write(cachingSha2Scramble(password, switchNonce), packet.sequenceId + 1);
        return resolveAuthReply(switchTo, switchNonce);
      }
      throw new Error(`mysql: server asked for the unsupported auth plugin '${switchTo}'`);
    }
    throw new Error(`mysql: unexpected authentication reply 0x${marker.toString(16)}`);
  };

  let handshake: Promise<void> | undefined;
  const ensureHandshake = (): Promise<void> => {
    handshake ??= (async () => {
      const plain = await new Promise<Socket>((resolve, reject) => {
        const created = createConnection(isUnixSocketHost(host) ? { path: host } : { host, port });
        created.once("connect", () => resolve(created));
        created.once("error", reject);
      });
      socket = plain;
      attach(plain);

      const greeting = await nextPacket();
      if (isErrPacket(greeting.payload)) {
        throw decodeMySqlError(greeting.payload);
      }
      const server = decodeMySqlHandshake(greeting.payload);
      const wantsTls = resolveMySqlTlsMode(host, ownField(options, "tls"));
      if (wantsTls && (server.capabilities & MYSQL_CAPABILITY.SSL) === 0) {
        throw new Error("mysql: TLS was requested but the server does not advertise CLIENT_SSL");
      }
      const capabilities = mysqlClientCapabilities({
        ...(ownField(options, "database") !== undefined ? { database: ownField(options, "database")! } : {}),
        ssl: wantsTls
      });

      let sequenceId = greeting.sequenceId + 1;
      if (wantsTls) {
        write(encodeMySqlSslRequest(capabilities), sequenceId);
        sequenceId += 1;
        // Everything buffered is pre-TLS plaintext; it must not be read as part of the encrypted stream.
        parser.reset();
        plain.removeAllListeners("data");
        plain.removeAllListeners("error");
        plain.removeAllListeners("close");
        const tlsOption = ownField(options, "tls"), settings = typeof tlsOption === "object" && tlsOption !== null ? tlsOption : {};
        // SNI carries a HOST NAME. Node refuses an IP literal outright ("Setting the TLS ServerName to
        // an IP address is not permitted"), and a local container is always reached by IP, so the
        // field is omitted rather than defaulted — sending no SNI is correct for an IP target.
        const servername = settings.servername ?? (isIpLiteral(host) ? undefined : host);
        const upgraded = await new Promise<TLSSocket>((resolve, reject) => {
          const secure = tlsConnect({
            socket: plain,
            ...(servername !== undefined ? { servername } : {}),
            rejectUnauthorized: settings.rejectUnauthorized ?? true,
            ...(settings.ca !== undefined ? { ca: settings.ca as string | string[] } : {})
          });
          secure.once("secureConnect", () => resolve(secure));
          secure.once("error", reject);
        });
        socket = upgraded;
        encrypted = true;
        attach(upgraded);
      }

      const plugin = server.authPlugin === "mysql_native_password" ? "mysql_native_password" : "caching_sha2_password";
      const authResponse =
        plugin === "mysql_native_password"
          ? nativePasswordScramble(password, server.authData)
          : cachingSha2Scramble(password, server.authData);
      write(
        encodeMySqlHandshakeResponse({
          capabilities,
          username: user,
          authResponse,
          ...(ownField(options, "database") !== undefined ? { database: ownField(options, "database")! } : {}),
          authPlugin: plugin
        }),
        sequenceId
      );
      authPath = await resolveAuthReply(plugin, server.authData);
    })();
    return handshake;
  };

  /** Read a full text-protocol result set: column count, column definitions, EOF, rows, EOF. */
  const readResultSet = async (first: MySqlPacket): Promise<MySqlResult> => {
    const marker = first.payload.readUInt8(0);
    if (marker === 0x00) {
      return { columns: [], rows: [], affectedRows: decodeOkAffectedRows(first.payload) };
    }
    if (marker === 0xfb) {
      throw new Error("mysql: server requested LOCAL INFILE, which this client does not implement");
    }
    const columnCount = readLenEncInt(first.payload, 0).value;
    const columns: string[] = [];
    for (let i = 0; i < columnCount; i += 1) {
      columns.push(decodeColumnDefinitionName((await nextPacket()).payload));
    }
    // No CLIENT_DEPRECATE_EOF, so the column block is terminated by an EOF packet.
    const afterColumns = await nextPacket();
    if (!isEofPacket(afterColumns.payload)) {
      throw new Error("mysql: expected EOF after the column definitions");
    }
    const rows: (Buffer | undefined)[][] = [];
    for (;;) {
      const packet = await nextPacket();
      if (isErrPacket(packet.payload)) {
        throw decodeMySqlError(packet.payload);
      }
      if (isEofPacket(packet.payload)) {
        return { columns, rows, affectedRows: 0 };
      }
      rows.push(decodeTextRow(packet.payload, columnCount));
    }
  };

  // One statement at a time: MySQL has no request id, so replies are matched by ORDER and a second
  // concurrent statement would read the first one's result set. The chain is the serialisation.
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  return {
    get authPath(): MySqlAuthPath | undefined {
      return authPath;
    },
    async query(sql: string): Promise<MySqlResult> {
      return serialize(async () => {
        await ensureHandshake();
        // A command RESETS the sequence to 0. The auth exchange's ids do not carry into it.
        write(Buffer.concat([Buffer.from([MYSQL_COMMAND.QUERY]), Buffer.from(sql, "utf8")]), 0);
        const first = await nextPacket();
        if (isErrPacket(first.payload)) {
          throw decodeMySqlError(first.payload);
        }
        return readResultSet(first);
      });
    },
    async close(): Promise<void> {
      closed = true;
      socket?.destroy();
      socket = undefined;
    }
  };
}
import { ownField } from "../internal/own-fields.js";

// remote-host TLS default, loopback/socket detection, and plain-remote warning. Appended at the end so cited
// lines above keep their exact line numbers.
//
// fi-security RULING (12-01): "TLS ON (required, with the server certificate verified) by default when the host is not
// loopback or a unix socket; loopback and socket stay plain by default; plain to a remote host needs an explicit opt-out
// (tls: false or ssl-mode=DISABLED) named in the config plus a one-line warning at connect; no 'preferred' mode
// (downgradable); migration note in CHANGELOG/changeset and mysql.md:30; pre-public, so the break is acceptable."
const PLAIN_REMOTE_WARNING_CODE = "OMEGA_MEMORY_MYSQL_TLS_OFF";
const PLAIN_REMOTE_WARNING_MESSAGE =
  "Connecting to a remote MySQL host without TLS because tls: false is configured; remove tls: false to require verified TLS.";

/** Whether `host` names a Unix domain socket path (starts with `/`). */
function isUnixSocketHost(host: string): boolean {
  return host.startsWith("/");
}

/** Whether `host` is a strict IPv4 loopback address in `127.0.0.0/8` (dotted quad, decimal octets 0..255). */
function isIpv4Loopback(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  for (let i = 1; i < 4; i += 1) {
    const octet = parts[i]!;
    if (!/^(?:0|[1-9]\d{0,2})$/.test(octet) || Number(octet) > 255) return false;
  }
  return true;
}

/** Whether `host` is the IPv6 loopback address (`::1` or its expanded form; excludes IPv4-mapped addresses like `::ffff:127.0.0.1`). */
function isIpv6Loopback(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare.includes(":") || bare.includes(".")) return false;
  const halves = bare.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 2 ? (halves[1] === "" ? [] : halves[1]!.split(":")) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 2 ? missing < 1 : left.length !== 8) return false;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return false;
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i]!;
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return false;
    const value = Number.parseInt(group, 16);
    if (i < 7 ? value !== 0 : value !== 1) return false;
  }
  return true;
}

/** Whether `host` is loopback (`localhost`, `127.0.0.0/8`, or `::1`). */
function isLoopbackMySqlHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "localhost" || lower === "localhost." || isIpv4Loopback(host) || isIpv6Loopback(host);
}

/**
 * Resolve whether this connection requires TLS. Remote hosts require verified TLS by default; loopback and Unix socket
 * hosts stay plain by default. Explicit `tls: false` on a remote host connects unencrypted and emits one single-line
 * warning naming the setting (and no host). No downgradable preferred mode exists.
 */
function resolveMySqlTlsMode(host: string, tlsOption: MySqlClientOptions["tls"]): boolean {
  const local = isUnixSocketHost(host) || isLoopbackMySqlHost(host);
  if (tlsOption === undefined) return !local;
  if (tlsOption === false) {
    if (!local) {
      process.emitWarning(PLAIN_REMOTE_WARNING_MESSAGE, { type: "OmegaMemoryWarning", code: PLAIN_REMOTE_WARNING_CODE });
    }
    return false;
  }
  return true;
}
