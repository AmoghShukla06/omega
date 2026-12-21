import crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPsqlBridge, isSessionPerQueryClient } from "./memory-pgvector-client.js";
import {
  AsyncFifoSemaphore,
  parsePostgresTcpUrl,
  PgVectorTcpConnectionPool,
} from "./memory-pgvector-pool.js";
import { PgVectorMemoryStore } from "./memory-pgvector.js";

function encodePgMessage(typeChar: string, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = typeChar.charCodeAt(0);
  out.writeInt32BE(4 + payload.length, 1);
  payload.copy(out, 5);
  return out;
}

function encodeAuthOk(): Buffer {
  const p = Buffer.alloc(4);
  p.writeInt32BE(0, 0);
  return encodePgMessage("R", p);
}

function encodeReadyForQuery(status = "I"): Buffer {
  return encodePgMessage("Z", Buffer.from(status, "ascii"));
}

function encodeCommandComplete(tag: string): Buffer {
  return encodePgMessage("C", Buffer.from(`${tag}\0`, "utf8"));
}

function encodeDataRow(value: string): Buffer {
  const valBuf = Buffer.from(value, "utf8");
  const p = Buffer.allocUnsafe(2 + 4 + valBuf.length);
  p.writeInt16BE(1, 0);
  p.writeInt32BE(valBuf.length, 2);
  valBuf.copy(p, 6);
  return encodePgMessage("D", p);
}

function encodeErrorResponse(message: string): Buffer {
  const body = Buffer.concat([
    Buffer.from("SERROR\0", "utf8"),
    Buffer.from("C53300\0", "utf8"),
    Buffer.from(`M${message}\0`, "utf8"),
    Buffer.from([0]),
  ]);
  return encodePgMessage("E", body);
}

interface MockPgServer {
  readonly port: number;
  readonly stats: {
    activeConnections: number;
    peakConnections: number;
    totalConnections: number;
    totalQueries: number;
    passwordMessagesAfterMd5Request: number;
  };
  close(): Promise<void>;
}

async function startMockPgServer(
  options: {
    readonly maxConnections?: number;
    readonly authMode?: "trust" | "cleartext" | "md5" | "scram";
    readonly password?: string;
    readonly queryDelayMs?: number;
    readonly handleSql?: (sql: string) => { rows?: string[]; error?: string };
  } = {},
): Promise<MockPgServer> {
  const maxConns = options.maxConnections ?? 100;
  const authMode = options.authMode ?? "trust";
  const expectedPassword = options.password ?? "secret";
  const stats = {
    activeConnections: 0,
    peakConnections: 0,
    totalConnections: 0,
    totalQueries: 0,
    passwordMessagesAfterMd5Request: 0,
  };
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    stats.totalConnections += 1;
    stats.activeConnections += 1;
    stats.peakConnections = Math.max(stats.peakConnections, stats.activeConnections);

    let buf = Buffer.alloc(0);
    let startupDone = false;
    let authDone = false;
    let md5Salt = Buffer.alloc(0);
    let scramNonce = "";
    let scramServerFirst = "";
    let scramSalt = Buffer.alloc(0);
    let scramClientFirstBare = "";

    socket.on("close", () => {
      sockets.delete(socket);
      stats.activeConnections = Math.max(0, stats.activeConnections - 1);
    });

    const processFrames = async (): Promise<void> => {
      while (buf.length >= 4) {
        if (!startupDone) {
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          const packet = buf.subarray(0, len);
          buf = buf.subarray(len);
          const code = packet.readInt32BE(4);
          if (code === 80877103) {
            // SSLRequest -> decline SSL ('N')
            socket.write(Buffer.from("N", "ascii"));
            continue;
          }
          startupDone = true;
          if (stats.activeConnections > maxConns) {
            socket.write(encodeErrorResponse("FATAL: sorry, too many clients already"));
            socket.end();
            return;
          }
          if (authMode === "trust") {
            authDone = true;
            socket.write(Buffer.concat([encodeAuthOk(), encodeReadyForQuery("I")]));
          } else if (authMode === "cleartext") {
            const p = Buffer.alloc(4);
            p.writeInt32BE(3, 0);
            socket.write(encodePgMessage("R", p));
          } else if (authMode === "md5") {
            md5Salt = crypto.randomBytes(4);
            const p = Buffer.alloc(8);
            p.writeInt32BE(5, 0);
            md5Salt.copy(p, 4);
            socket.write(encodePgMessage("R", p));
          } else if (authMode === "scram") {
            const p = Buffer.concat([
              Buffer.from([0, 0, 0, 10]),
              Buffer.from("SCRAM-SHA-256\0\0", "utf8"),
            ]);
            socket.write(encodePgMessage("R", p));
          }
          continue;
        }

        if (buf.length < 5) return;
        const msgType = String.fromCharCode(buf[0]!);
        const msgLen = buf.readInt32BE(1);
        if (buf.length < 1 + msgLen) return;
        const payload = buf.subarray(5, 1 + msgLen);
        buf = buf.subarray(1 + msgLen);

        if (msgType === "X") {
          socket.end();
          return;
        }

        if (!authDone && msgType === "p") {
          if (authMode === "cleartext") {
            const got = payload.toString("utf8").replace(/\0$/u, "");
            if (got !== expectedPassword) {
              socket.write(encodeErrorResponse("password authentication failed"));
              socket.end();
              return;
            }
            authDone = true;
            socket.write(Buffer.concat([encodeAuthOk(), encodeReadyForQuery("I")]));
          } else if (authMode === "md5") {
            // The pool must refuse MD5 rather than answer it: any password message here is a failure.
            stats.passwordMessagesAfterMd5Request += 1;
            socket.write(encodeErrorResponse("password authentication failed"));
            socket.end();
            return;
          } else if (authMode === "scram") {
            if (scramServerFirst.length === 0) {
              const nulIdx = payload.indexOf(0);
              const firstLen = payload.readInt32BE(nulIdx + 1);
              const clientFirst = payload
                .subarray(nulIdx + 5, nulIdx + 5 + firstLen)
                .toString("utf8");
              scramClientFirstBare = clientFirst.replace(/^n,,/u, "");
              const clientNonce =
                scramClientFirstBare
                  .split(",")
                  .find((p) => p.startsWith("r="))
                  ?.slice(2) ?? "";
              scramNonce = `${clientNonce}srvnonce123`;
              scramSalt = crypto.randomBytes(12);
              scramServerFirst = `r=${scramNonce},s=${scramSalt.toString("base64")},i=4096`;
              const p = Buffer.concat([
                Buffer.from([0, 0, 0, 11]),
                Buffer.from(scramServerFirst, "utf8"),
              ]);
              socket.write(encodePgMessage("R", p));
            } else {
              const clientFinal = payload.toString("utf8");
              const withoutProof = clientFinal.replace(/,p=.*$/u, "");
              const salted = crypto.pbkdf2Sync(expectedPassword, scramSalt, 4096, 32, "sha256");
              const serverKey = crypto.createHmac("sha256", salted).update("Server Key").digest();
              const authMsg = `${scramClientFirstBare},${scramServerFirst},${withoutProof}`;
              const serverSig = crypto
                .createHmac("sha256", serverKey)
                .update(authMsg)
                .digest("base64");
              const finalPayload = Buffer.concat([
                Buffer.from([0, 0, 0, 12]),
                Buffer.from(`v=${serverSig}`, "utf8"),
              ]);
              authDone = true;
              socket.write(
                Buffer.concat([
                  encodePgMessage("R", finalPayload),
                  encodeAuthOk(),
                  encodeReadyForQuery("I"),
                ]),
              );
            }
          }
          continue;
        }

        if (msgType === "Q") {
          const sql = payload.toString("utf8").replace(/\0$/u, "");
          stats.totalQueries += 1;
          if (options.queryDelayMs && options.queryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, options.queryDelayMs));
          }
          const handled = options.handleSql ? options.handleSql(sql) : { rows: ['[{"ok":true}]'] };
          if (handled.error) {
            socket.write(
              Buffer.concat([encodeErrorResponse(handled.error), encodeReadyForQuery("I")]),
            );
          } else {
            const chunks: Buffer[] = [];
            for (const row of handled.rows ?? []) {
              chunks.push(encodeDataRow(row));
            }
            chunks.push(encodeCommandComplete("SELECT 1"), encodeReadyForQuery("I"));
            socket.write(Buffer.concat(chunks));
          }
        }
      }
    };

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      void processFrames();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;

  return {
    port: address.port,
    stats,
    async close(): Promise<void> {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("PgVector TCP pool default: off unless OMEGA_PGVECTOR_BRIDGE=tcp", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the psql subprocess bridge (libpq: .pgpass, sslrootcert, PG* env) for a TCP URL by default", () => {
    vi.stubEnv("OMEGA_PGVECTOR_BRIDGE", "");
    const client = createPsqlBridge({
      connectionString: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
    });
    expect(isSessionPerQueryClient(client)).toBe(true);
  });

  it("uses the built-in TCP pool only when OMEGA_PGVECTOR_BRIDGE=tcp", () => {
    vi.stubEnv("OMEGA_PGVECTOR_BRIDGE", "tcp");
    const client = createPsqlBridge({
      connectionString: "postgresql://postgres:pw@127.0.0.1:5432/postgres",
    });
    expect(isSessionPerQueryClient(client)).toBe(false);
    client.close?.();
  });
});

describe("PgVector bounded TCP pool and subprocess semaphore", () => {
  const servers: MockPgServer[] = [];

  beforeEach(() => {
    vi.stubEnv("OMEGA_PGVECTOR_BRIDGE", "tcp");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it("handles 1,000+ concurrent operations through a bounded TCP pool without exhausting max_connections", async () => {
    const records = new Map<string, string>();
    const server = await startMockPgServer({
      maxConnections: 10, // strict server connection ceiling
      authMode: "scram",
      password: "omega",
      queryDelayMs: 1,
      handleSql(sql) {
        if (sql.includes("INSERT INTO")) {
          const match = sql.match(/\$omegapg\$([\s\S]*?)\$omegapg\$/u);
          if (match?.[1]) {
            const parsed = JSON.parse(match[1]) as { id?: string; record?: unknown };
            const rec = parsed.record ?? parsed;
            if (typeof parsed.id === "string") records.set(parsed.id, JSON.stringify(rec));
          }
          return { rows: [] };
        }
        if (sql.includes("SELECT coalesce(json_agg")) {
          const arr = [...records.values()].slice(0, 5).map((r) => JSON.parse(r));
          return { rows: [JSON.stringify(arr)] };
        }
        return { rows: [] };
      },
    });
    servers.push(server);

    const url = `postgresql://postgres:omega@127.0.0.1:${server.port}/postgres?sslmode=disable`;
    const store = await PgVectorMemoryStore.open({
      psql: { connectionString: url, maxConnections: 6 },
      embedder: null,
      lexical: false,
      graph: false,
      selector: null,
    });

    try {
      // Simulate 250 concurrent agents each running 4 operations (1,000+ total concurrent ops)
      const ops: Array<Promise<unknown>> = [];
      for (let agentIdx = 0; agentIdx < 250; agentIdx += 1) {
        for (let i = 0; i < 3; i += 1) {
          ops.push(
            store.put({
              id: `a${agentIdx}_${i}`,
              content: `fact ${agentIdx}-${i}`,
              scope: "agent",
              agentId: `agent-${agentIdx}`,
              tags: [],
              importance: 0.5,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          );
        }
        ops.push(
          store.search({
            text: `fact ${agentIdx}`,
            scopes: ["agent"],
            agentId: `agent-${agentIdx}`,
            limit: 5,
          }),
        );
      }
      await Promise.all(ops);

      expect(server.stats.peakConnections).toBeLessThanOrEqual(6);
      expect(server.stats.totalConnections).toBeLessThanOrEqual(6);
      expect(server.stats.totalQueries).toBeGreaterThanOrEqual(1000);
    } finally {
      await store.close();
    }
  });

  it("works with empty PATH (no psql binary installed) and supports cleartext + scram auth", async () => {
    for (const authMode of ["trust", "cleartext", "scram"] as const) {
      const server = await startMockPgServer({ authMode, password: "pw" });
      servers.push(server);
      const savedPath = process.env.PATH;
      const empty = mkdtempSync(join(tmpdir(), "omega-no-psql-tcp-"));
      process.env.PATH = empty;
      try {
        const client = createPsqlBridge({
          connectionString: `postgresql://postgres:pw@127.0.0.1:${server.port}/postgres?sslmode=disable`,
          maxConnections: 4,
        });
        expect(isSessionPerQueryClient(client)).toBe(false);
        const res = await client.query("SELECT 1;");
        expect(res).toEqual([{ ok: true }]);
        await client.close?.();
      } finally {
        process.env.PATH = savedPath;
        rmSync(empty, { recursive: true, force: true });
      }
    }
  });

  it("refuses MD5 password authentication without sending a password hash", async () => {
    const server = await startMockPgServer({ authMode: "md5", password: "pw" });
    servers.push(server);
    const client = createPsqlBridge({
      connectionString: `postgresql://postgres:pw@127.0.0.1:${server.port}/postgres?sslmode=disable`,
      maxConnections: 2,
    });
    expect(isSessionPerQueryClient(client)).toBe(false);
    try {
      await expect(client.query("SELECT 1;")).rejects.toThrow(
        /MD5 password authentication.*OMEGA_PGVECTOR_BRIDGE=tcp pool does not support/u,
      );
      expect(server.stats.passwordMessagesAfterMd5Request).toBe(0);
    } finally {
      await client.close?.();
    }
  });

  it("caps concurrent psql subprocesses via semaphore and starts timeout after acquiring a slot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-psql-sem-"));
    const script = join(dir, "fake-psql.mjs");
    const counterFile = join(dir, "concurrency.log");
    writeFileSync(
      script,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
appendFileSync(${JSON.stringify(counterFile)}, "+\\n");
await new Promise((r) => setTimeout(r, 120));
appendFileSync(${JSON.stringify(counterFile)}, "-\\n");
process.stdout.write('[{"ok":true}]\\n');
`,
      { mode: 0o755 },
    );
    try {
      // 12 concurrent queries with maxConnections: 2 -> total wall time >= 720ms (> timeoutMs 500ms!)
      // Timeout starts AFTER acquiring the semaphore slot, so 0 queries time out and peak <= 2.
      // Per-subprocess budget (500ms for a 120ms sleep) tolerates Node.js startup jitter under parallel CI load.
      const client = createPsqlBridge({
        command: process.execPath,
        commandArgs: [script],
        maxConnections: 2,
        timeoutMs: 500,
      });
      expect(isSessionPerQueryClient(client)).toBe(true);
      const results = await Promise.all(
        Array.from({ length: 12 }, () => client.query("SELECT 1;")),
      );
      expect(results).toHaveLength(12);
      const events = (await import("node:fs")).readFileSync(counterFile, "utf8").trim().split("\n");
      let active = 0;
      let peak = 0;
      for (const e of events) {
        active += e === "+" ? 1 : -1;
        peak = Math.max(peak, active);
      }
      expect(peak).toBeLessThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses TCP URLs and rejects Unix-socket URLs cleanly", () => {
    expect(parsePostgresTcpUrl("postgresql://user:pass@127.0.0.1:5433/db")).toMatchObject({
      host: "127.0.0.1",
      port: 5433,
      user: "user",
      password: "pass",
      database: "db",
    });
    expect(parsePostgresTcpUrl("postgresql:///db?host=/var/run/postgresql")).toBeUndefined();
    expect(new AsyncFifoSemaphore(2).limit).toBe(2);
    expect(PgVectorTcpConnectionPool).toBeDefined();
  });
});
