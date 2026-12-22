// which connections the built-in MySQL client encrypts when `tls` is left unset.
//
// fi-security RULING (12-01): "TLS ON (required, with the server certificate verified) by default when
// the host is not loopback or a unix socket; loopback and socket stay plain by default; plain to a
// remote host needs an explicit opt-out (tls: false or ssl-mode=DISABLED) named in the config plus a
// one-line warning at connect; no 'preferred' mode (downgradable)".
//
// No MySQL server runs here. `node:net` and `node:tls` are stubbed: the stub socket records what the
// client asks to connect to and every packet it writes, greets as a MySQL 8 server, and answers the
// handshake response and each statement with OK. The stub `tls.connect` records its options and fails
// the upgrade, so a test reads which TLS settings the client chose without a certificate.
import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMySqlClient } from "./memory-mysql-client.js";
import { MYSQL_CAPABILITY, encodeMySqlPacket } from "./memory-mysql-protocol.js";

interface StubSocket extends EventEmitter {
  write(chunk: Buffer): boolean;
  destroy(): void;
}

const transport = vi.hoisted(() => ({
  /** The options of each `net.createConnection` call. */
  connects: [] as Record<string, unknown>[],
  /** The options of each `tls.connect` call, without the wrapped socket. */
  tlsConnects: [] as Record<string, unknown>[],
  /** Every MySQL packet the client wrote in the clear, as `{ sequenceId, payload }`. */
  packets: [] as { sequenceId: number; payload: Buffer }[],
  /** Whether the stub server advertises CLIENT_SSL. */
  serverSsl: true,
  /** Set by the test module: the greeting, and the reply to each packet the client writes. */
  greeting: undefined as undefined | (() => Buffer),
  reply: undefined as undefined | ((socket: EventEmitter, sequenceId: number, payload: Buffer) => void)
}));

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    ...actual,
    createConnection: (options: Record<string, unknown>) => {
      transport.connects.push({ ...options });
      const socket = new Emitter() as StubSocket;
      socket.write = (chunk: Buffer) => {
        const sequenceId = chunk.readUInt8(3);
        const payload = Buffer.from(chunk.subarray(4, 4 + chunk.readUIntLE(0, 3)));
        transport.packets.push({ sequenceId, payload });
        transport.reply?.(socket, sequenceId, payload);
        return true;
      };
      socket.destroy = () => undefined;
      // The client attaches its data listener after the connect promise settles, so the greeting
      // goes out on a later turn of the event loop.
      setImmediate(() => {
        socket.emit("connect");
        setImmediate(() => socket.emit("data", transport.greeting!()));
      });
      return socket;
    }
  };
});

vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    ...actual,
    connect: (options: Record<string, unknown>) => {
      const { socket: _wrapped, ...rest } = options;
      transport.tlsConnects.push(rest);
      const secure = new Emitter();
      setImmediate(() => secure.emit("error", new Error("tls stub: the test stops the upgrade here")));
      return secure;
    }
  };
});

/** A protocol-10 greeting shaped as MySQL 8 sends it, with mysql_native_password. */
function greeting(): Buffer {
  const nonce = Buffer.from(Array.from({ length: 20 }, (_, i) => i + 1));
  const capabilities =
    MYSQL_CAPABILITY.PROTOCOL_41 |
    MYSQL_CAPABILITY.SECURE_CONNECTION |
    MYSQL_CAPABILITY.PLUGIN_AUTH |
    (transport.serverSsl ? MYSQL_CAPABILITY.SSL : 0);
  const connectionId = Buffer.alloc(4);
  connectionId.writeUInt32LE(7);
  const lower = Buffer.alloc(2);
  lower.writeUInt16LE(capabilities & 0xffff);
  const upper = Buffer.alloc(2);
  upper.writeUInt16LE((capabilities >>> 16) & 0xffff);
  const payload = Buffer.concat([
    Buffer.from([10]),
    Buffer.from("8.4.11\0", "utf8"),
    connectionId,
    nonce.subarray(0, 8),
    Buffer.from([0x00]),
    lower,
    Buffer.from([45]),
    Buffer.from([0x02, 0x00]),
    upper,
    Buffer.from([nonce.length + 1]),
    Buffer.alloc(10),
    nonce.subarray(8),
    Buffer.from([0x00]),
    Buffer.from("mysql_native_password\0", "utf8")
  ]);
  return encodeMySqlPacket(payload, 0);
}

const OK = Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);
const SSL_REQUEST_LENGTH = 32;

/** OK to the handshake response and to each statement; nothing to an SSLRequest (TLS follows it). */
function reply(socket: EventEmitter, sequenceId: number, payload: Buffer): void {
  if (sequenceId === 1 && payload.length === SSL_REQUEST_LENGTH) return;
  setImmediate(() => socket.emit("data", encodeMySqlPacket(OK, sequenceId + 1)));
}

const sslRequests = () => transport.packets.filter((packet) => packet.sequenceId === 1 && packet.payload.length === SSL_REQUEST_LENGTH);
const handshakeResponses = () => transport.packets.filter((packet) => packet.sequenceId === 1 && packet.payload.length !== SSL_REQUEST_LENGTH);

const PLAIN_REMOTE_WARNING_CODE = "OMEGA_MEMORY_MYSQL_TLS_OFF";
let warnings: unknown[][];

beforeEach(() => {
  transport.connects.length = 0;
  transport.tlsConnects.length = 0;
  transport.packets.length = 0;
  transport.serverSsl = true;
  transport.greeting = greeting;
  transport.reply = reply;
  warnings = [];
  vi.spyOn(process, "emitWarning").mockImplementation(((...args: unknown[]) => {
    warnings.push(args);
  }) as typeof process.emitWarning);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const plainRemoteWarnings = () =>
  warnings.filter((args) => {
    const options = args[1];
    return typeof options === "object" && options !== null && (options as { code?: unknown }).code === PLAIN_REMOTE_WARNING_CODE;
  });

describe("MySQL client TLS default", () => {
  it.each([
    ["a host name", "db.example.internal", "db.example.internal"],
    ["a name that starts like loopback", "127.0.0.1.example.com", "127.0.0.1.example.com"],
    ["a private IPv4 address", "10.0.4.12", undefined],
    ["an IPv6 address", "2001:db8::5", undefined],
    ["an IPv4-mapped IPv6 address", "::ffff:127.0.0.1", undefined]
  ])("RED remote default: %s gets TLS with the certificate verified before any credential", async (_label, host, servername) => {
    const client = createMySqlClient({ host, user: "omega", password: "synthetic-pass" });
    await expect(client.query("SELECT 1")).rejects.toThrow(/tls stub/);
    expect(transport.connects).toEqual([{ host, port: 3306 }]);
    expect(sslRequests()).toHaveLength(1);
    expect(sslRequests()[0]!.payload.readUInt32LE(0) & MYSQL_CAPABILITY.SSL).not.toBe(0);
    expect(handshakeResponses()).toEqual([]);
    expect(transport.tlsConnects).toHaveLength(1);
    expect(transport.tlsConnects[0]!.rejectUnauthorized).toBe(true);
    expect(transport.tlsConnects[0]!.servername).toBe(servername);
    expect(plainRemoteWarnings()).toEqual([]);
  });

  it("RED remote default: a server without CLIENT_SSL is refused, with no plain fallback and no credential sent", async () => {
    transport.serverSsl = false;
    const client = createMySqlClient({ host: "db.example.internal", user: "omega", password: "synthetic-pass" });
    await expect(client.query("SELECT 1")).rejects.toThrow(/CLIENT_SSL/);
    expect(transport.packets).toEqual([]);
    expect(transport.tlsConnects).toEqual([]);
  });

  it("RED remote with tls: false connects unencrypted and emits one single-line warning naming the setting", async () => {
    const client = createMySqlClient({ host: "db.example.internal", tls: false });
    await client.query("SELECT 1");
    await client.query("SELECT 2");
    expect(sslRequests()).toEqual([]);
    expect(handshakeResponses()).toHaveLength(1);
    expect(transport.tlsConnects).toEqual([]);
    const emitted = plainRemoteWarnings();
    expect(emitted).toHaveLength(1);
    const message = String(emitted[0]![0]);
    expect(message).toContain("tls: false");
    expect(message).not.toContain("\n");
    expect(message).not.toContain("db.example.internal");
    expect((emitted[0]![1] as { type?: unknown }).type).toBe("OmegaMemoryWarning");
  });

  it("RED each connection warns once: two clients with tls: false to a remote host warn twice", async () => {
    await createMySqlClient({ host: "10.0.4.12", tls: false }).query("SELECT 1");
    await createMySqlClient({ host: "10.0.4.12", tls: false }).query("SELECT 1");
    expect(plainRemoteWarnings()).toHaveLength(2);
  });

  it.each([
    ["the default host", undefined],
    ["127.0.0.1", "127.0.0.1"],
    ["another 127.0.0.0/8 address", "127.8.9.10"],
    ["::1", "::1"],
    ["::1 written out in full", "0:0:0:0:0:0:0:1"],
    ["localhost", "localhost"]
  ])("loopback default: %s connects unencrypted with no warning", async (_label, host) => {
    const client = createMySqlClient(host === undefined ? {} : { host });
    await client.query("SELECT 1");
    expect(sslRequests()).toEqual([]);
    expect(handshakeResponses()).toHaveLength(1);
    expect(transport.tlsConnects).toEqual([]);
    expect(plainRemoteWarnings()).toEqual([]);
  });

  it("loopback with tls: false connects unencrypted with no warning", async () => {
    await createMySqlClient({ host: "127.0.0.1", tls: false }).query("SELECT 1");
    expect(sslRequests()).toEqual([]);
    expect(plainRemoteWarnings()).toEqual([]);
  });

  it("loopback with tls: true still upgrades, with the certificate verified", async () => {
    const client = createMySqlClient({ host: "127.0.0.1", tls: true });
    await expect(client.query("SELECT 1")).rejects.toThrow(/tls stub/);
    expect(sslRequests()).toHaveLength(1);
    expect(transport.tlsConnects).toHaveLength(1);
    expect(transport.tlsConnects[0]!.rejectUnauthorized).toBe(true);
  });

  it("a remote host keeps the object form's settings", async () => {
    const client = createMySqlClient({ host: "10.0.4.12", tls: { ca: "synthetic-ca", servername: "mysql.internal" } });
    await expect(client.query("SELECT 1")).rejects.toThrow(/tls stub/);
    expect(transport.tlsConnects).toEqual([{ servername: "mysql.internal", rejectUnauthorized: true, ca: "synthetic-ca" }]);
  });

  it("RED socket path: a host that starts with / connects through the Unix socket, unencrypted, with no warning", async () => {
    const client = createMySqlClient({ host: "/var/run/mysqld/mysqld.sock" });
    await client.query("SELECT 1");
    expect(transport.connects).toEqual([{ path: "/var/run/mysqld/mysqld.sock" }]);
    expect(sslRequests()).toEqual([]);
    expect(transport.tlsConnects).toEqual([]);
    expect(plainRemoteWarnings()).toEqual([]);
  });

  it("RED socket path with tls: false connects through the socket with no warning", async () => {
    await createMySqlClient({ host: "/tmp/mysql.sock", tls: false }).query("SELECT 1");
    expect(transport.connects).toEqual([{ path: "/tmp/mysql.sock" }]);
    expect(plainRemoteWarnings()).toEqual([]);
  });
});
