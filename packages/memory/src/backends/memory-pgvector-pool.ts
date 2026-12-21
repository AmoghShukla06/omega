import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";

const DEFAULT_PGVECTOR_MAX_CONNECTIONS = 8;
const DEFAULT_PGVECTOR_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_PGVECTOR_CONNECT_TIMEOUT_MS = 10_000;

export interface PgVectorTcpPoolOptions {
  readonly connectionString: string;
  readonly maxConnections?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly idleTimeoutMs?: number | undefined;
}

export interface ParsedPostgresTcpUrl {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly sslMode: "disable" | "prefer" | "require" | "verify-ca" | "verify-full";
}

/**
 * Resolve default bounded pool size from env or safe default (8 connections per process),
 * keeping 500-5,000 concurrent agents well under Postgres `max_connections` (default 100).
 */
export function resolvePgVectorPoolSize(explicit?: number): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1) {
    return Math.min(explicit, 128);
  }
  const raw =
    typeof process !== "undefined" && process.env
      ? process.env["OMEGA_PGVECTOR_MAX_CONNECTIONS"]?.trim()
      : undefined;
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) return Math.min(parsed, 128);
  }
  return DEFAULT_PGVECTOR_MAX_CONNECTIONS;
}

/**
 * Parse a `postgres://` or `postgresql://` TCP connection URL. Returns undefined for Unix-socket
 * or non-TCP URLs so callers can fall back to the semaphore-bounded `psql` bridge.
 */
export function parsePostgresTcpUrl(connectionString: string): ParsedPostgresTcpUrl | undefined {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return undefined;
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return undefined;
  const hostParam = url.searchParams.get("host");
  if (hostParam !== null && (hostParam.startsWith("/") || hostParam.includes(",")))
    return undefined;
  const host = url.hostname || hostParam || "";
  if (host.length === 0 || host.startsWith("/")) return undefined;
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const user = url.username
    ? decodeURIComponent(url.username)
    : process.env["PGUSER"] || process.env["USER"] || "postgres";
  const password = url.password
    ? decodeURIComponent(url.password)
    : (process.env["PGPASSWORD"] ?? "");
  const rawPath = url.pathname.replace(/^\/+/u, "");
  const database = rawPath.length > 0 ? decodeURIComponent(rawPath) : user;
  const rawSsl = (url.searchParams.get("sslmode") ?? "prefer").toLowerCase();
  const sslMode: ParsedPostgresTcpUrl["sslMode"] =
    rawSsl === "disable" ||
    rawSsl === "require" ||
    rawSsl === "verify-ca" ||
    rawSsl === "verify-full"
      ? rawSsl
      : "prefer";
  return { host, port, user, password, database, sslMode };
}

/**
 * Simple FIFO async semaphore to cap simultaneous operations (used both by the TCP pool and by the
 * `psql` subprocess fallback so excess concurrent callers queue instead of exhausting connections).
 */
export class AsyncFifoSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Semaphore limit must be a positive integer, got ${String(limit)}`);
    }
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next !== undefined) next();
    }
  }
}

interface PgMessage {
  readonly type: number;
  readonly payload: Buffer;
}

function buildStartupPacket(user: string, database: string): Buffer {
  const parts = [
    Buffer.from("user\0", "utf8"),
    Buffer.from(`${user}\0`, "utf8"),
    Buffer.from("database\0", "utf8"),
    Buffer.from(`${database}\0`, "utf8"),
    Buffer.from("application_name\0omega-pgvector\0", "utf8"),
    Buffer.from([0]),
  ];
  const body = Buffer.concat(parts);
  const packet = Buffer.allocUnsafe(8 + body.length);
  packet.writeInt32BE(8 + body.length, 0);
  packet.writeInt32BE(196608, 4); // Protocol 3.0
  body.copy(packet, 8);
  return packet;
}

function buildTypedMessage(typeChar: string, body: Buffer): Buffer {
  const packet = Buffer.allocUnsafe(5 + body.length);
  packet[0] = typeChar.charCodeAt(0);
  packet.writeInt32BE(4 + body.length, 1);
  body.copy(packet, 5);
  return packet;
}

function buildSslRequestPacket(): Buffer {
  const buf = Buffer.allocUnsafe(8);
  buf.writeInt32BE(8, 0);
  buf.writeInt32BE(80877103, 4);
  return buf;
}

function parseErrorPayload(payload: Buffer): string {
  const fields = new Map<string, string>();
  let offset = 0;
  while (offset < payload.length) {
    const code = payload[offset++];
    if (code === undefined || code === 0) break;
    const end = payload.indexOf(0, offset);
    if (end === -1) break;
    fields.set(String.fromCharCode(code), payload.subarray(offset, end).toString("utf8"));
    offset = end + 1;
  }
  const severity = fields.get("S") ?? "ERROR";
  const sqlState = fields.get("C");
  const message = fields.get("M") ?? "PostgreSQL query failed";
  return `${severity}${sqlState ? ` (${sqlState})` : ""}: ${message}`.slice(0, 400);
}

function xorBuffers(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i += 1) {
    out[i] = (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return out;
}

function parseScramFields(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of text.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) out.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return out;
}

class PgWireConnection {
  private socket: net.Socket | tls.TLSSocket;
  private buffer: Buffer = Buffer.alloc(0);
  private pending: PgMessage[] = [];
  private waiter: { resolve: (msg: PgMessage) => void; reject: (err: Error) => void } | undefined;
  private closedError: Error | undefined;
  private txStatus = "I";
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  closed = false;

  private constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.attachListeners(socket);
  }

  private attachListeners(socket: net.Socket | tls.TLSSocket): void {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.drainFrames();
    });
    socket.on("error", (err: Error) => {
      this.failAll(err);
    });
    socket.on("close", () => {
      this.failAll(new Error("memory-pgvector: PostgreSQL connection closed"));
    });
  }

  private failAll(err: Error): void {
    this.closed = true;
    this.clearIdleTimer();
    if (this.closedError === undefined) this.closedError = err;
    const w = this.waiter;
    this.waiter = undefined;
    if (w !== undefined) w.reject(err);
  }

  private drainFrames(): void {
    while (this.buffer.length >= 5) {
      const msgType = this.buffer[0]!;
      const len = this.buffer.readInt32BE(1);
      if (len < 4 || this.buffer.length < 1 + len) break;
      const payload = Buffer.from(this.buffer.subarray(5, 1 + len));
      this.buffer = this.buffer.subarray(1 + len);
      const msg: PgMessage = { type: msgType, payload };
      if (this.waiter !== undefined) {
        const w = this.waiter;
        this.waiter = undefined;
        w.resolve(msg);
      } else {
        this.pending.push(msg);
      }
    }
  }

  private nextMessage(deadlineMs: number): Promise<PgMessage> {
    if (this.pending.length > 0) return Promise.resolve(this.pending.shift()!);
    if (this.closedError !== undefined) return Promise.reject(this.closedError);
    return new Promise<PgMessage>((resolve, reject) => {
      const remaining = Math.max(1, deadlineMs - Date.now());
      const timer = setTimeout(() => {
        if (this.waiter !== undefined) {
          this.waiter = undefined;
          const err = new Error("memory-pgvector: PostgreSQL query timed out");
          this.destroy();
          reject(err);
        }
      }, remaining);
      timer.unref?.();
      this.waiter = {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  }

  static async connect(parsed: ParsedPostgresTcpUrl, timeoutMs: number): Promise<PgWireConnection> {
    const deadline =
      Date.now() + Math.max(1_000, Math.min(timeoutMs, DEFAULT_PGVECTOR_CONNECT_TIMEOUT_MS));
    const rawSocket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: parsed.host, port: parsed.port });
      const timer = setTimeout(
        () => {
          sock.destroy();
          reject(new Error(`memory-pgvector: PostgreSQL connect timed out after ${timeoutMs}ms`));
        },
        Math.max(1, deadline - Date.now()),
      );
      timer.unref?.();
      sock.once("connect", () => {
        clearTimeout(timer);
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 15_000);
        resolve(sock);
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    let activeSocket: net.Socket | tls.TLSSocket = rawSocket;
    if (parsed.sslMode !== "disable") {
      const sslAnswer = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            rawSocket.destroy();
            reject(new Error("memory-pgvector: PostgreSQL SSL negotiation timed out"));
          },
          Math.max(1, deadline - Date.now()),
        );
        timer.unref?.();
        rawSocket.once("data", (chunk: Buffer) => {
          clearTimeout(timer);
          resolve(chunk[0] ?? 0);
        });
        rawSocket.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        rawSocket.write(buildSslRequestPacket());
      });
      if (sslAnswer === 0x53) {
        // "S"
        activeSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
          const tlsSock = tls.connect({
            socket: rawSocket,
            servername: net.isIP(parsed.host) === 0 ? parsed.host : undefined,
            rejectUnauthorized: parsed.sslMode === "verify-ca" || parsed.sslMode === "verify-full",
          });
          tlsSock.once("secureConnect", () => resolve(tlsSock));
          tlsSock.once("error", reject);
        });
      } else if (parsed.sslMode !== "prefer") {
        rawSocket.destroy();
        throw new Error(
          `memory-pgvector: PostgreSQL server refused TLS (sslmode=${parsed.sslMode})`,
        );
      }
    }

    const conn = new PgWireConnection(activeSocket);
    try {
      await conn.authenticate(parsed, deadline);
      return conn;
    } catch (err) {
      conn.destroy();
      throw err;
    }
  }

  private async authenticate(parsed: ParsedPostgresTcpUrl, deadline: number): Promise<void> {
    this.socket.write(buildStartupPacket(parsed.user, parsed.database));
    let scramClientNonce = "";
    let scramClientFirstBare = "";
    let scramExpectedServerSig: Buffer | undefined;

    for (;;) {
      const msg = await this.nextMessage(deadline);
      if (msg.type === 0x45) {
        // ErrorResponse E
        throw new Error(`memory-pgvector: ${parseErrorPayload(msg.payload)}`);
      }
      if (msg.type === 0x52) {
        // Authentication R
        const authCode = msg.payload.readInt32BE(0);
        if (authCode === 0) {
          continue; // AuthOk
        }
        if (authCode === 3) {
          // CleartextPassword
          this.socket.write(buildTypedMessage("p", Buffer.from(`${parsed.password}\0`, "utf8")));
          continue;
        }
        if (authCode === 5) {
          // MD5Password: a fast MD5 hash of the password (deprecated in PostgreSQL 18); never sent.
          throw new Error(
            "memory-pgvector: the server asked for MD5 password authentication, which the OMEGA_PGVECTOR_BRIDGE=tcp pool does not support. " +
              "Store the role's password as SCRAM-SHA-256 (password_encryption = 'scram-sha-256', scram-sha-256 in pg_hba.conf), " +
              "or unset OMEGA_PGVECTOR_BRIDGE to use the psql bridge.",
          );
        }
        if (authCode === 10) {
          // SASL
          const mechanisms = msg.payload.subarray(4).toString("utf8").split("\0").filter(Boolean);
          if (!mechanisms.includes("SCRAM-SHA-256")) {
            throw new Error(
              `memory-pgvector: unsupported PostgreSQL SASL mechanisms: ${mechanisms.join(", ")}`,
            );
          }
          scramClientNonce = crypto.randomBytes(18).toString("base64");
          scramClientFirstBare = `n=,r=${scramClientNonce}`;
          const clientFirst = `n,,${scramClientFirstBare}`;
          const mechBuf = Buffer.from("SCRAM-SHA-256\0", "utf8");
          const firstBuf = Buffer.from(clientFirst, "utf8");
          const body = Buffer.allocUnsafe(mechBuf.length + 4 + firstBuf.length);
          mechBuf.copy(body, 0);
          body.writeInt32BE(firstBuf.length, mechBuf.length);
          firstBuf.copy(body, mechBuf.length + 4);
          this.socket.write(buildTypedMessage("p", body));
          continue;
        }
        if (authCode === 11) {
          // SASLContinue
          const serverFirst = msg.payload.subarray(4).toString("utf8");
          const fields = parseScramFields(serverFirst);
          const r = fields.get("r") ?? "";
          const s = fields.get("s") ?? "";
          const i = Number(fields.get("i") ?? "0");
          if (!r.startsWith(scramClientNonce) || s.length === 0 || !Number.isInteger(i) || i <= 0) {
            throw new Error("memory-pgvector: invalid SCRAM-SHA-256 server-first-message");
          }
          const salt = Buffer.from(s, "base64");
          const saltedPassword = crypto.pbkdf2Sync(parsed.password, salt, i, 32, "sha256");
          const clientKey = crypto
            .createHmac("sha256", saltedPassword)
            .update("Client Key")
            .digest();
          const storedKey = crypto.createHash("sha256").update(clientKey).digest();
          const serverKey = crypto
            .createHmac("sha256", saltedPassword)
            .update("Server Key")
            .digest();
          const clientFinalWithoutProof = `c=biws,r=${r}`;
          const authMessage = `${scramClientFirstBare},${serverFirst},${clientFinalWithoutProof}`;
          const clientSignature = crypto
            .createHmac("sha256", storedKey)
            .update(authMessage)
            .digest();
          const clientProof = xorBuffers(clientKey, clientSignature).toString("base64");
          scramExpectedServerSig = crypto
            .createHmac("sha256", serverKey)
            .update(authMessage)
            .digest();
          const clientFinal = `${clientFinalWithoutProof},p=${clientProof}`;
          this.socket.write(buildTypedMessage("p", Buffer.from(clientFinal, "utf8")));
          continue;
        }
        if (authCode === 12) {
          // SASLFinal
          const serverFinal = msg.payload.subarray(4).toString("utf8");
          const fields = parseScramFields(serverFinal);
          const verifier = fields.get("v");
          if (
            scramExpectedServerSig === undefined ||
            verifier === undefined ||
            !crypto.timingSafeEqual(Buffer.from(verifier, "base64"), scramExpectedServerSig)
          ) {
            throw new Error("memory-pgvector: SCRAM-SHA-256 server signature verification failed");
          }
          continue;
        }
        throw new Error(`memory-pgvector: unsupported PostgreSQL auth code ${authCode}`);
      }
      if (msg.type === 0x5a) {
        // ReadyForQuery Z
        this.txStatus = String.fromCharCode(msg.payload[0] ?? 0x49);
        return;
      }
      // ParameterStatus (S), BackendKeyData (K), NoticeResponse (N): ignore during startup.
    }
  }

  get isHealthyIdle(): boolean {
    return !this.closed && !this.socket.destroyed && this.txStatus === "I";
  }

  markIdle(idleTimeoutMs: number, onExpire: () => void): void {
    this.clearIdleTimer();
    this.socket.unref();
    this.idleTimer = setTimeout(() => {
      this.destroy();
      onExpire();
    }, idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  markBusy(): void {
    this.clearIdleTimer();
    this.socket.ref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  async simpleQuery(sql: string, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + Math.max(100, timeoutMs);
    this.socket.write(buildTypedMessage("Q", Buffer.from(`${sql}\0`, "utf8")));
    let lastSelectedRow: string | undefined;
    let firstError: Error | undefined;

    for (;;) {
      const msg = await this.nextMessage(deadline);
      if (msg.type === 0x44) {
        // DataRow D
        const fieldCount = msg.payload.readInt16BE(0);
        if (fieldCount >= 1) {
          const colLen = msg.payload.readInt32BE(2);
          if (colLen >= 0) {
            lastSelectedRow = msg.payload.subarray(6, 6 + colLen).toString("utf8");
          }
        }
      } else if (msg.type === 0x45) {
        // ErrorResponse E
        if (firstError === undefined) {
          firstError = new Error(`memory-pgvector: ${parseErrorPayload(msg.payload)}`);
        }
      } else if (msg.type === 0x5a) {
        // ReadyForQuery Z
        this.txStatus = String.fromCharCode(msg.payload[0] ?? 0x49);
        if (firstError !== undefined) throw firstError;
        return lastSelectedRow ?? "";
      }
    }
  }

  destroy(): void {
    this.closed = true;
    this.clearIdleTimer();
    if (!this.socket.destroyed) {
      try {
        this.socket.write(buildTypedMessage("X", Buffer.alloc(0)));
      } catch {
        // ignore write failure during teardown
      }
      this.socket.destroy();
    }
  }
}

export class PgVectorTcpConnectionPool {
  readonly maxConnections: number;
  private readonly parsed: ParsedPostgresTcpUrl;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly idle: PgWireConnection[] = [];
  private readonly semaphore: AsyncFifoSemaphore;
  private activeCount = 0;
  private peakConnections = 0;
  private closed = false;

  constructor(parsed: ParsedPostgresTcpUrl, options: PgVectorTcpPoolOptions) {
    this.parsed = parsed;
    this.maxConnections = resolvePgVectorPoolSize(options.maxConnections);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_PGVECTOR_IDLE_TIMEOUT_MS;
    this.semaphore = new AsyncFifoSemaphore(this.maxConnections);
  }

  get stats(): {
    readonly maxConnections: number;
    readonly active: number;
    readonly idle: number;
    readonly queued: number;
    readonly peakConnections: number;
  } {
    return {
      maxConnections: this.maxConnections,
      active: this.activeCount,
      idle: this.idle.length,
      queued: this.semaphore.queued,
      peakConnections: this.peakConnections,
    };
  }

  async execute(sql: string): Promise<string> {
    if (this.closed) {
      throw new Error("memory-pgvector: connection pool is closed");
    }
    return this.semaphore.run(async () => {
      if (this.closed) {
        throw new Error("memory-pgvector: connection pool is closed");
      }
      const conn = await this.acquire();
      let releaseBack = false;
      try {
        const result = await conn.simpleQuery(sql, this.timeoutMs);
        releaseBack = !this.closed && conn.isHealthyIdle;
        return result;
      } catch (err) {
        conn.destroy();
        throw err;
      } finally {
        this.activeCount = Math.max(0, this.activeCount - 1);
        if (releaseBack) {
          conn.markIdle(this.idleTimeoutMs, () => {
            const idx = this.idle.indexOf(conn);
            if (idx >= 0) this.idle.splice(idx, 1);
          });
          this.idle.push(conn);
        } else {
          conn.destroy();
        }
      }
    });
  }

  private async acquire(): Promise<PgWireConnection> {
    while (this.idle.length > 0) {
      const candidate = this.idle.pop()!;
      if (candidate.isHealthyIdle) {
        candidate.markBusy();
        this.activeCount += 1;
        this.peakConnections = Math.max(this.peakConnections, this.activeCount + this.idle.length);
        return candidate;
      }
      candidate.destroy();
    }
    const fresh = await PgWireConnection.connect(this.parsed, this.timeoutMs);
    this.activeCount += 1;
    this.peakConnections = Math.max(this.peakConnections, this.activeCount + this.idle.length);
    return fresh;
  }

  close(): void {
    this.closed = true;
    while (this.idle.length > 0) {
      this.idle.pop()!.destroy();
    }
  }
}
