import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTcpServer } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { BOLT_RESPONSE, encodeBoltRequest } from "./memory-bolt-packstream.js";
import { createCassandraCqlClient } from "./memory-cassandra-client.js";
import { CQL_OPCODE, encodeCqlFrame } from "./memory-cassandra-frames.js";
import { FalkorDbMemoryStore } from "./memory-falkordb.js";
import { createBoltQueryClient } from "./memory-memgraph-client.js";
import { encodeBsonDocument } from "./memory-mongodb-bson.js";
import { createMongoWireClient } from "./memory-mongodb-client.js";
import { createRedisRespClient, RespReplyParser } from "./memory-redis-client.js";
import { resolveMemoryTls } from "./memory-tls.js";

/**
 * End-to-end TLS tests for all five built-in wire-protocol memory backends:
 * Redis, FalkorDB (shares RESP client), MongoDB (including `mongodb+srv://` DNS SRV + TXT),
 * Cassandra, and Memgraph (Bolt).
 *
 * Uses an ephemeral self-signed certificate generated via `openssl` in a temp directory
 * (deleted in `afterAll`) so certificate verification (`rejectUnauthorized: true` default)
 * is tested both negatively (rejected without `ca`) and positively (accepted with `ca`).
 */

let certDir = "";
let certPem = "";
let keyPem = "";

beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), "omega-memory-tls-"));
  const keyPath = join(certDir, "server.key");
  const certPath = join(certDir, "server.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  keyPem = readFileSync(keyPath, "utf8");
  certPem = readFileSync(certPath, "utf8");
});

afterAll(() => {
  if (certDir) {
    rmSync(certDir, { recursive: true, force: true });
  }
});

const servers: TlsServer[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const sock of sockets.splice(0)) {
    sock.destroy();
  }
  await Promise.all(
    servers.splice(0).map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))),
  );
});

async function startTlsStandIn(
  session: (socket: Socket) => (chunk: Buffer) => void,
): Promise<number> {
  const server = createTlsServer({ key: keyPem, cert: certPem }, (socket) => {
    sockets.push(socket);
    socket.on("data", session(socket));
    socket.on("error", () => undefined);
  });
  server.on("tlsClientError", () => undefined);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function encodeMongoReply(responseTo: number, doc: Record<string, unknown>): Buffer {
  const body = encodeBsonDocument(doc);
  const out = Buffer.alloc(16 + 4 + 1 + body.length);
  out.writeInt32LE(out.length, 0);
  out.writeInt32LE(99, 4);
  out.writeInt32LE(responseTo, 8);
  out.writeInt32LE(2013, 12);
  out.writeUInt32LE(0, 16);
  out.writeUInt8(0, 20);
  body.copy(out, 21);
  return out;
}

describe("Built-in memory client TLS support", () => {
  it("Redis client supports rediss:// URL + CA verification and rejects untrusted certificates by default", async () => {
    const received: string[][] = [];
    const port = await startTlsStandIn((socket) => {
      const parser = new RespReplyParser();
      return (chunk) => {
        for (const cmd of parser.push(chunk)) {
          const parts = (cmd as string[]).map(String);
          received.push(parts);
          if (parts[0] === "AUTH" || parts[0] === "SELECT") {
            socket.write("+OK\r\n");
          } else if (parts[0] === "PING") {
            socket.write("+PONG\r\n");
          } else {
            socket.write("+OK\r\n");
          }
        }
      };
    });

    // Untrusted self-signed cert must fail closed by default
    const untrusted = createRedisRespClient({ url: `rediss://127.0.0.1:${port}` });
    await expect(untrusted.send("PING")).rejects.toThrow(
      /self-signed|certificate|unable to verify/i,
    );
    await untrusted.close?.();

    // Trusted CA via rediss:// URL with user, password, database
    const trusted = createRedisRespClient({
      url: `rediss://alice:s3cr3t@127.0.0.1:${port}/2`,
      tls: { ca: certPem },
    });
    try {
      expect(await trusted.send("PING")).toBe("PONG");
      expect(received).toEqual([["AUTH", "alice", "s3cr3t"], ["SELECT", "2"], ["PING"]]);
    } finally {
      await trusted.close?.();
    }
  });

  it("FalkorDB store connects over TLS through its shared Redis client options", async () => {
    const port = await startTlsStandIn((socket) => {
      const parser = new RespReplyParser();
      return (chunk) => {
        for (const cmd of parser.push(chunk)) {
          const parts = (cmd as string[]).map(String);
          if (parts[0] === "GRAPH.CONFIG") {
            socket.write("*2\r\n$14\r\nRESULTSET_SIZE\r\n:10000\r\n");
          } else if (parts[0] === "GRAPH.QUERY") {
            socket.write("*3\r\n*0\r\n*0\r\n*0\r\n");
          } else {
            socket.write("+OK\r\n");
          }
        }
      };
    });

    const store = await FalkorDbMemoryStore.open({
      redis: { url: `rediss://localhost:${port}`, tls: { ca: certPem } },
    });
    expect(store.id).toBe("falkordb");
    await store.close();
  });

  it("MongoDB client supports mongodb+srv:// DNS SRV discovery + TLS and fails closed without CA", async () => {
    let seenAuthQuery = false;
    const port = await startTlsStandIn((socket) => {
      let buf = Buffer.alloc(0);
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (buf.length < len) return;
          const frame = buf.subarray(0, len);
          buf = buf.subarray(len);
          const reqId = frame.readInt32LE(4);
          if (!seenAuthQuery) {
            seenAuthQuery = true;
            socket.write(encodeMongoReply(reqId, { ok: 1, maxWireVersion: 21 }));
          } else {
            socket.write(encodeMongoReply(reqId, { ok: 1, pong: "tls-ok" }));
          }
        }
      };
    });

    const mockSrv = async (name: string) => {
      expect(name).toBe("_mongodb._tcp.cluster0.example.test");
      return [
        { name: "secondary.local", port: 27017, priority: 20, weight: 5 },
        { name: "127.0.0.1", port, priority: 10, weight: 10 },
      ];
    };
    const mockTxt = async () => [["authSource=admin"]];

    // Without CA, mongodb+srv:// enables TLS and rejects untrusted cert
    const untrusted = createMongoWireClient({
      url: "mongodb+srv://cluster0.example.test/omega",
      resolveSrv: mockSrv,
      resolveTxt: mockTxt,
    });
    await expect(untrusted.command("omega", { ping: 1 })).rejects.toThrow(
      /self-signed|certificate|unable to verify/i,
    );
    await untrusted.close?.();

    // With CA, mongodb+srv:// resolves SRV and completes OP_MSG over TLS
    seenAuthQuery = false;
    const trusted = createMongoWireClient({
      url: "mongodb+srv://cluster0.example.test/omega",
      tls: { ca: certPem },
      resolveSrv: mockSrv,
      resolveTxt: mockTxt,
    });
    try {
      const reply = await trusted.command("omega", { ping: 1 });
      expect(reply.ok).toBe(1);
      expect(reply.pong).toBe("tls-ok");
    } finally {
      await trusted.close?.();
    }
  });

  it("mongodb+srv:// discovers the writable primary across secondary SRV targets and recovers after NotWritablePrimary", async () => {
    let secondaryHits = 0;
    let primaryHelloHits = 0;
    let primaryWriteHits = 0;
    let primaryPort = 0;

    // Secondary 1: replies isWritablePrimary: false (no primary hint) — client must continue probing SRV targets.
    const secondaryNoHintPort = await startTlsStandIn((socket) => {
      let buf = Buffer.alloc(0);
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (buf.length < len) return;
          const frame = buf.subarray(0, len);
          buf = buf.subarray(len);
          const reqId = frame.readInt32LE(4);
          secondaryHits += 1;
          socket.write(
            encodeMongoReply(reqId, {
              ok: 1,
              isWritablePrimary: false,
              secondary: true,
              maxWireVersion: 21,
            }),
          );
        }
      };
    });

    // Primary: replies isWritablePrimary: true, handles writes.
    primaryPort = await startTlsStandIn((socket) => {
      let buf = Buffer.alloc(0);
      let didHello = false;
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (buf.length < len) return;
          const frame = buf.subarray(0, len);
          buf = buf.subarray(len);
          const reqId = frame.readInt32LE(4);
          if (!didHello) {
            didHello = true;
            primaryHelloHits += 1;
            socket.write(
              encodeMongoReply(reqId, { ok: 1, isWritablePrimary: true, maxWireVersion: 21 }),
            );
          } else {
            primaryWriteHits += 1;
            socket.write(encodeMongoReply(reqId, { ok: 1, n: 1, node: "primary" }));
          }
        }
      };
    });

    // Secondary 2: advertises primary = 127.0.0.1:<primaryPort> — client jumps straight to declared primary.
    const secondaryWithHintPort = await startTlsStandIn((socket) => {
      let buf = Buffer.alloc(0);
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (buf.length < len) return;
          const frame = buf.subarray(0, len);
          buf = buf.subarray(len);
          const reqId = frame.readInt32LE(4);
          secondaryHits += 1;
          socket.write(
            encodeMongoReply(reqId, {
              ok: 1,
              isWritablePrimary: false,
              secondary: true,
              primary: `127.0.0.1:${primaryPort}`,
              maxWireVersion: 21,
            }),
          );
        }
      };
    });

    // Put secondaries FIRST in SRV priority order; client must still discover primary.
    const client = createMongoWireClient({
      url: "mongodb+srv://rs.example.test/omega",
      tls: { ca: certPem },
      resolveSrv: async () => [
        { name: "127.0.0.1", port: secondaryNoHintPort, priority: 1, weight: 10 },
        { name: "127.0.0.1", port: secondaryWithHintPort, priority: 2, weight: 10 },
        { name: "127.0.0.1", port: primaryPort, priority: 3, weight: 10 },
      ],
      resolveTxt: async () => [],
    });
    try {
      const writeReply = await client.command("omega", {
        insert: "memories",
        documents: [{ _id: "m1" }],
      });
      expect(writeReply.ok).toBe(1);
      expect(writeReply.node).toBe("primary");
      expect(secondaryHits).toBeGreaterThanOrEqual(2);
      expect(primaryHelloHits).toBe(1);
      expect(primaryWriteHits).toBe(1);
    } finally {
      await client.close?.();
    }

    // Failover on NotWritablePrimary step-down: first primary steps down on write, client rediscovers new primary and succeeds.
    let steppedDown = false;
    let newPrimaryWrites = 0;
    const newPrimaryPort = await startTlsStandIn((socket) => {
      let buf = Buffer.alloc(0);
      let didHello = false;
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (buf.length < len) return;
          const frame = buf.subarray(0, len);
          buf = buf.subarray(len);
          const reqId = frame.readInt32LE(4);
          if (!didHello) {
            didHello = true;
            socket.write(
              encodeMongoReply(reqId, { ok: 1, isWritablePrimary: true, maxWireVersion: 21 }),
            );
          } else {
            newPrimaryWrites += 1;
            socket.write(encodeMongoReply(reqId, { ok: 1, node: "new-primary" }));
          }
        }
      };
    });
    const steppingDownPort = await startTlsStandIn((socket) => {
      let buf = Buffer.alloc(0);
      let didHello = false;
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (buf.length < len) return;
          const frame = buf.subarray(0, len);
          buf = buf.subarray(len);
          const reqId = frame.readInt32LE(4);
          if (!didHello) {
            didHello = true;
            socket.write(
              encodeMongoReply(reqId, {
                ok: 1,
                isWritablePrimary: !steppedDown,
                ...(!steppedDown ? {} : { primary: `127.0.0.1:${newPrimaryPort}` }),
                maxWireVersion: 21,
              }),
            );
          } else {
            steppedDown = true;
            socket.write(
              encodeMongoReply(reqId, {
                ok: 0,
                codeName: "NotWritablePrimary",
                errmsg: "not primary",
              }),
            );
          }
        }
      };
    });

    const failoverClient = createMongoWireClient({
      url: "mongodb+srv://stepdown.example.test/omega",
      tls: { ca: certPem },
      resolveSrv: async () => [
        { name: "127.0.0.1", port: steppingDownPort, priority: 1, weight: 10 },
        { name: "127.0.0.1", port: newPrimaryPort, priority: 2, weight: 10 },
      ],
      resolveTxt: async () => [],
    });
    try {
      const failoverReply = await failoverClient.command("omega", {
        insert: "memories",
        documents: [{ _id: "m2" }],
      });
      expect(failoverReply.ok).toBe(1);
      expect(failoverReply.node).toBe("new-primary");
      expect(newPrimaryWrites).toBe(1);
    } finally {
      await failoverClient.close?.();
    }
  });

  it("Cassandra client supports cassandras:// + CA TLS and rejects untrusted certs by default", async () => {
    const port = await startTlsStandIn((socket) => {
      let buf = Buffer.alloc(0);
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 9) {
          const bodyLen = buf.readInt32BE(5);
          if (buf.length < 9 + bodyLen) return;
          const stream = buf.readInt16BE(2);
          const opcode = buf.readUInt8(4);
          buf = buf.subarray(9 + bodyLen);
          if (opcode === CQL_OPCODE.STARTUP) {
            const reply = encodeCqlFrame(CQL_OPCODE.READY, stream, Buffer.alloc(0));
            reply[0] = 0x84;
            socket.write(reply);
          } else if (opcode === CQL_OPCODE.QUERY) {
            // VOID result (kind = 0x0001)
            const voidBody = Buffer.alloc(4);
            voidBody.writeInt32BE(1, 0);
            const reply = encodeCqlFrame(CQL_OPCODE.RESULT, stream, voidBody);
            reply[0] = 0x84;
            socket.write(reply);
          }
        }
      };
    });

    const untrusted = createCassandraCqlClient({ url: `cassandras://127.0.0.1:${port}` });
    await expect(untrusted.execute("SELECT now() FROM system.local")).rejects.toThrow(
      /self-signed|certificate|unable to verify/i,
    );
    await untrusted.close?.();

    const trusted = createCassandraCqlClient({
      url: `cassandras://127.0.0.1:${port}`,
      tls: { ca: certPem },
    });
    try {
      const result = await trusted.execute("SELECT now() FROM system.local");
      expect(result).toEqual({ kind: "void" });
    } finally {
      await trusted.close?.();
    }
  });

  it("Memgraph Bolt client supports bolt+s:// + CA TLS and rejects untrusted certs by default", async () => {
    const port = await startTlsStandIn((socket) => {
      let greeted = false;
      let buf = Buffer.alloc(0);
      let msgCount = 0;
      return (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!greeted) {
          if (buf.length < 20) return;
          greeted = true;
          buf = buf.subarray(20);
          // Negotiate Bolt 4.4: 0x00 0x00 0x04 0x04
          socket.write(Buffer.from([0x00, 0x00, 0x04, 0x04]));
        }
        // Drain Bolt chunked messages (0x00 0x00 terminator per message)
        for (;;) {
          let offset = 0;
          let foundTerminator = false;
          while (offset + 2 <= buf.length) {
            const size = buf.readUInt16BE(offset);
            offset += 2;
            if (size === 0) {
              foundTerminator = true;
              break;
            }
            if (offset + size > buf.length) {
              return;
            }
            offset += size;
          }
          if (!foundTerminator) return;
          buf = buf.subarray(offset);
          msgCount += 1;
          if (msgCount === 1) {
            // HELLO -> SUCCESS
            socket.write(encodeBoltRequest(BOLT_RESPONSE.SUCCESS, [{ server: "Memgraph/2.0" }]));
          } else if (msgCount === 2) {
            // RUN -> SUCCESS with fields
            socket.write(encodeBoltRequest(BOLT_RESPONSE.SUCCESS, [{ fields: ["ok"] }]));
          } else if (msgCount === 3) {
            // PULL -> RECORD + SUCCESS
            socket.write(
              Buffer.concat([
                encodeBoltRequest(BOLT_RESPONSE.RECORD, [[1]]),
                encodeBoltRequest(BOLT_RESPONSE.SUCCESS, [{}]),
              ]),
            );
          }
        }
      };
    });

    const untrusted = createBoltQueryClient({ url: `bolt+s://127.0.0.1:${port}` });
    await expect(untrusted.run("RETURN 1 AS ok")).rejects.toThrow(
      /self-signed|certificate|unable to verify/i,
    );
    await untrusted.close?.();

    const trusted = createBoltQueryClient({
      url: `bolt+s://127.0.0.1:${port}`,
      tls: { ca: certPem },
    });
    try {
      const result = await trusted.run("RETURN 1 AS ok");
      expect(result).toEqual({ fields: ["ok"], values: [[1]] });
    } finally {
      await trusted.close?.();
    }
  });

  it("supports mutual TLS (client cert + key) and honors explicit tls: false over TLS URLs", async () => {
    const mtlsServer = createTlsServer(
      { key: keyPem, cert: certPem, ca: certPem, requestCert: true, rejectUnauthorized: true },
      (socket) => {
        sockets.push(socket);
        const parser = new RespReplyParser();
        socket.on("data", (chunk) => {
          for (const _ of parser.push(chunk)) {
            socket.write("+PONG\r\n");
          }
        });
        socket.on("error", () => undefined);
      },
    );
    mtlsServer.on("tlsClientError", () => undefined);
    servers.push(mtlsServer);
    await new Promise<void>((resolve) => mtlsServer.listen(0, "127.0.0.1", resolve));
    const mtlsPort = (mtlsServer.address() as AddressInfo).port;

    const noClientCert = createRedisRespClient({
      url: `rediss://127.0.0.1:${mtlsPort}`,
      tls: { ca: certPem },
    });
    await expect(noClientCert.send("PING")).rejects.toThrow();
    await noClientCert.close?.();

    const withClientCert = createRedisRespClient({
      url: `rediss://127.0.0.1:${mtlsPort}`,
      tls: { ca: certPem, cert: certPem, key: keyPem },
    });
    try {
      expect(await withClientCert.send("PING")).toBe("PONG");
    } finally {
      await withClientCert.close?.();
    }

    const tcpServer = createTcpServer((socket) => {
      sockets.push(socket);
      const parser = new RespReplyParser();
      socket.on("data", (chunk) => {
        for (const _ of parser.push(chunk)) {
          socket.write("+PONG\r\n");
        }
      });
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
    const tcpPort = (tcpServer.address() as AddressInfo).port;
    try {
      const plainOverride = createRedisRespClient({
        url: `rediss://127.0.0.1:${tcpPort}`,
        tls: false,
      });
      try {
        expect(await plainOverride.send("PING")).toBe("PONG");
      } finally {
        await plainOverride.close?.();
      }
    } finally {
      tcpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }

    expect(resolveMemoryTls(false, true)).toBeUndefined();
    expect(resolveMemoryTls(undefined, true)).toEqual({ rejectUnauthorized: true });
    expect(resolveMemoryTls({ ca: "pem", rejectUnauthorized: false }, false)).toMatchObject({
      ca: "pem",
      rejectUnauthorized: false,
    });
  });
});
