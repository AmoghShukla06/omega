import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { FRONT_FORWARDER_SCRIPT, FRONT_TARGET_PATH } from "./front-proxy.js";
import { startFrontServer } from "../serve/front-server.js";
import { ServeOriginPolicy } from "../serve/origin-policy.js";
import { serveTokenDigest } from "../serve/token.js";

interface ManagedStub {
  readonly port: number;
  readonly revision: number;
  setDraining: (on: boolean) => void;
  setStopping: (on: boolean) => void;
  close: () => Promise<void>;
}

const cleanups: Array<() => void | Promise<unknown>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startManagedStub(revision: number): Promise<ManagedStub> {
  let draining = false;
  let stopping = false;
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/health") {
      if (draining && stopping) {
        res.writeHead(503, {
          "content-type": "application/json",
          "retry-after": "0",
          connection: "close",
        });
        res.end(JSON.stringify({ error: { code: "server_closing" }, revision }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", revision }));
      return;
    }
    if (req.method === "POST" && pathname === "/studio/v1/runs/wait") {
      if (draining) {
        // Mirror front-server.ts: hold unread until stopping() is true (after aimFront), then answer 503 Retry-After: 0.
        const waitForStop = () => {
          if (stopping) {
            req.resume();
            res.writeHead(503, {
              "content-type": "application/json",
              "retry-after": "0",
              connection: "close",
            });
            res.end(JSON.stringify({ error: { code: "server_closing", message: "draining" } }));
            return;
          }
          if (req.destroyed || res.destroyed) return;
          setTimeout(waitForStop, 10);
        };
        waitForStop();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        // Small async work window simulating an in-flight run.
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, revision, echo: body }));
        }, 15);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const close = async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  return {
    port,
    revision,
    setDraining: (on) => {
      draining = on;
    },
    setStopping: (on) => {
      stopping = on;
    },
    close,
  };
}

function httpPost(
  agent: http.Agent,
  port: number,
  path: string,
  body: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function httpGet(
  agent: http.Agent,
  port: number,
  path: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("local front zero-downtime cutover probe", () => {
  it("sees 0 failures on pooled keep-alive HTTP probes across consecutive deploy/rollback/scale cutovers", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "omega-front-zdt-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const targetPath = join(dir, "target");
    const writeTarget = (generation: number, port: number) => {
      const tmp = `${targetPath}.${generation}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ generation, host: "127.0.0.1", port }));
      fs.renameSync(tmp, targetPath);
    };

    const r1 = await startManagedStub(1);
    const r2 = await startManagedStub(2);
    const r3 = await startManagedStub(3);
    writeTarget(1, r1.port);

    let frontServer!: net.Server;
    const patched = FRONT_FORWARDER_SCRIPT.replaceAll(
      JSON.stringify(FRONT_TARGET_PATH),
      JSON.stringify(targetPath),
    );
    runInNewContext(patched, {
      require: (name: string) => {
        if (name === "node:fs") return fs;
        if (name === "node:net") {
          return {
            connect: net.connect,
            createServer: (opts: net.ServerOpts, listener: (s: net.Socket) => void) => {
              frontServer = net.createServer(opts, listener);
              return {
                listen: () => {
                  frontServer.listen(0, "127.0.0.1");
                  return frontServer;
                },
              };
            },
          };
        }
        throw new Error(`Unexpected module ${name}`);
      },
      Buffer,
    });
    await once(frontServer, "listening");
    cleanups.push(async () => {
      frontServer.closeAllConnections?.();
      if (frontServer.listening)
        await new Promise<void>((resolve) => frontServer.close(() => resolve()));
    });
    const frontPort = (frontServer.address() as net.AddressInfo).port;

    const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
    cleanups.push(() => agent.destroy());

    let stopProbe = false;
    const results: Array<{
      kind: "run" | "health";
      status: number;
      revision?: number;
      error?: string;
    }> = [];

    const runLoop = async (worker: number) => {
      let seq = 0;
      while (!stopProbe) {
        seq += 1;
        try {
          const payload = JSON.stringify({ worker, seq });
          const res = await httpPost(agent, frontPort, "/studio/v1/runs/wait", payload);
          const parsed = JSON.parse(res.body) as { revision?: number; echo?: string };
          expect(parsed.echo).toBe(payload);
          results.push({ kind: "run", status: res.status, revision: parsed.revision });
        } catch (err) {
          results.push({ kind: "run", status: 0, error: String(err) });
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const healthLoop = async () => {
      while (!stopProbe) {
        try {
          const res = await httpGet(agent, frontPort, "/health");
          const parsed = JSON.parse(res.body) as { revision?: number };
          results.push({ kind: "health", status: res.status, revision: parsed.revision });
        } catch (err) {
          results.push({ kind: "health", status: 0, error: String(err) });
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const probes = [runLoop(1), runLoop(2), runLoop(3), healthLoop()];
    await new Promise((r) => setTimeout(r, 120));

    // Cutover 1 (r1 -> r2, e.g. deploy/scale): r1 drains BEFORE target flips, then target flips, then r1 stops.
    r1.setDraining(true);
    await new Promise((r) => setTimeout(r, 120));
    writeTarget(2, r2.port);
    r1.setStopping(true);
    await new Promise((r) => setTimeout(r, 320));

    // Cutover 2 (r2 -> r3, e.g. rollback): r2 drains BEFORE target flips, then target flips, then r2 stops.
    r2.setDraining(true);
    await new Promise((r) => setTimeout(r, 120));
    writeTarget(3, r3.port);
    r2.setStopping(true);
    await new Promise((r) => setTimeout(r, 320));

    stopProbe = true;
    await Promise.all(probes);

    expect(results.length).toBeGreaterThanOrEqual(35);
    const failures = results.filter((r) => r.status !== 200 || r.error !== undefined);
    expect(failures).toEqual([]);
    expect(new Set(results.filter((r) => r.kind === "run").map((r) => r.revision))).toEqual(
      new Set([1, 2, 3]),
    );
  }, 15_000);
});

async function startFront(targetPath: string): Promise<number> {
  let frontServer!: net.Server;
  const patched = FRONT_FORWARDER_SCRIPT.replaceAll(
    JSON.stringify(FRONT_TARGET_PATH),
    JSON.stringify(targetPath),
  );
  runInNewContext(patched, {
    require: (name: string) => {
      if (name === "node:fs") return fs;
      if (name === "node:net") {
        return {
          connect: net.connect,
          createServer: (opts: net.ServerOpts, listener: (s: net.Socket) => void) => {
            frontServer = net.createServer(opts, listener);
            return {
              listen: () => {
                frontServer.listen(0, "127.0.0.1");
                return frontServer;
              },
            };
          },
        };
      }
      throw new Error(`Unexpected module ${name}`);
    },
    Buffer,
  });
  await once(frontServer, "listening");
  cleanups.push(async () => {
    frontServer.closeAllConnections?.();
    if (frontServer.listening)
      await new Promise<void>((resolve) => frontServer.close(() => resolve()));
  });
  return (frontServer.address() as net.AddressInfo).port;
}

function makeTargetWriter(): {
  readonly targetPath: string;
  readonly write: (generation: number, port: number) => void;
} {
  const dir = fs.mkdtempSync(join(tmpdir(), "omega-front-fwd-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const targetPath = join(dir, "target");
  return {
    targetPath,
    write: (generation, port) => {
      const tmp = `${targetPath}.${generation}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ generation, host: "127.0.0.1", port }));
      fs.renameSync(tmp, targetPath);
    },
  };
}

async function listen(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as net.AddressInfo).port;
}

/** Sends one raw HTTP/1.1 request through the front and returns everything the front wrote back until it closed. */
function rawExchange(port: number, request: string, timeoutMs = 3_000): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let out = "";
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(out);
    }, timeoutMs);
    socket.on("data", (c: Buffer) => {
      out += c.toString("latin1");
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
    socket.write(request);
  });
}

describe("local front HTTP forwarder edge cases", () => {
  it("answers an Expect: 100-continue client that waits for 100 Continue before sending its body", async () => {
    const target = makeTargetWriter();
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        setTimeout(() => {
          const body = `done:${Buffer.concat(chunks).toString("utf8")}`;
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-length": Buffer.byteLength(body),
          });
          res.end(body);
        }, 400);
      });
    });
    target.write(1, await listen(upstream));
    const frontPort = await startFront(target.targetPath);

    const response = await new Promise<string>((resolve) => {
      const socket = net.connect({ host: "127.0.0.1", port: frontPort });
      let out = "";
      let bodySent = false;
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(out);
      }, 3_000);
      socket.on("data", (c: Buffer) => {
        out += c.toString("latin1");
        // A strict client: the body goes only after the interim 100 Continue arrives.
        if (!bodySent && out.includes("HTTP/1.1 100 Continue\r\n\r\n")) {
          bodySent = true;
          socket.write("hello");
        }
      });
      socket.on("error", () => undefined);
      socket.on("close", () => {
        clearTimeout(timer);
        resolve(out);
      });
      socket.write(
        "POST /studio/v1/runs/wait HTTP/1.1\r\nHost: front\r\nExpect: 100-continue\r\nContent-Type: text/plain\r\nContent-Length: 5\r\nConnection: close\r\n\r\n",
      );
    });
    expect(response).toMatch(/^HTTP\/1\.1 100 Continue\r\n/);
    expect(response).toMatch(/\r\n\r\nHTTP\/1\.1 200 OK\r\n/);
    expect(response.endsWith("done:hello")).toBe(true);
  }, 10_000);

  it("passes 1xx interim responses (103 Early Hints) through and still returns the slow upstream's final 200", async () => {
    const target = makeTargetWriter();
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeEarlyHints({ link: "</style.css>; rel=preload; as=style" });
        setTimeout(() => {
          const body = `done:${Buffer.concat(chunks).toString("utf8")}`;
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-length": Buffer.byteLength(body),
          });
          res.end(body);
        }, 400);
      });
    });
    target.write(1, await listen(upstream));
    const frontPort = await startFront(target.targetPath);

    const response = await rawExchange(
      frontPort,
      "POST /studio/v1/runs/wait HTTP/1.1\r\nHost: front\r\nContent-Type: text/plain\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
    );
    expect(response).toMatch(/^HTTP\/1\.1 103 Early Hints\r\n/);
    expect(response).toMatch(/\r\n\r\nHTTP\/1\.1 200 OK\r\n/);
    expect(response.endsWith("done:hello")).toBe(true);
  }, 10_000);

  it("never replays a POST the old revision accepted and dropped before headers, but does replay a GET", async () => {
    const target = makeTargetWriter();
    const newRevisionHits: string[] = [];
    let generation = 1;
    let newPort = 0;
    // The old revision accepts the request, the target advances, then the old revision dies before any headers.
    const oldRevision = http.createServer((req) => {
      req.resume();
      generation += 1;
      target.write(generation, newPort);
      setTimeout(() => req.socket.destroy(), 20);
    });
    const newRevision = http.createServer((req, res) => {
      newRevisionHits.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("new");
    });
    const oldPort = await listen(oldRevision);
    newPort = await listen(newRevision);
    target.write(generation, oldPort);
    const frontPort = await startFront(target.targetPath);

    const post = await rawExchange(
      frontPort,
      "POST /studio/v1/runs/wait HTTP/1.1\r\nHost: front\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
    );
    expect(post).not.toContain("HTTP/1.1 200");
    expect(newRevisionHits).toEqual([]);

    generation += 1;
    target.write(generation, oldPort);
    const get = await rawExchange(
      frontPort,
      "GET /health HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n",
    );
    expect(get).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(newRevisionHits).toEqual(["GET /health"]);
  }, 10_000);

  it("delivers 0 x 429 and 0 failures across a real front-server cutover with concurrent steady traffic exceeding maxConcurrentRuns", async () => {
    const token = "steady-traffic-cutover-token";
    const startRevisionFront = async (revision: number, maxConcurrentRuns: number) => {
      const upstream = http.createServer((req, res) => {
        req.resume();
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ runId: `r${revision}`, revision }));
        }, 10);
      });
      const upstreamPort = await listen(upstream);
      let phase: "serving" | "switching" | "lost" = "serving";
      let draining = false;
      let stopping = false;
      const front = await startFrontServer({
        host: "127.0.0.1",
        port: 0,
        tokenDigest: serveTokenDigest(token),
        upstream: { host: "127.0.0.1", port: upstreamPort, token: "studio-token" },
        origins: new ServeOriginPolicy([]),
        health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
        draining: () => draining,
        onAdmissionLost: () => { draining = true; },
        stopping: () => stopping,
        closingHoldMs: 5_000,
        admission: {
          issue: async () => {
            if (phase === "serving") return `ticket-${revision}-${Math.random().toString(36).slice(2)}`;
            if (phase === "switching") return "switching";
            throw new Error("Revision ownership lost");
          },
          settle: async () => undefined
        },
        worker: () => ({ state: "ready", entries: 1, inFlight: 0 }),
        maxConcurrentRuns,
        overloadRetryAfterSeconds: 1
      });
      cleanups.push(() => front.close(1_000));
      return {
        port: front.port,
        setPhase: (next: "serving" | "switching" | "lost") => { phase = next; },
        setStopping: (on: boolean) => { stopping = on; }
      };
    };

    const r1 = await startRevisionFront(1, 8);
    const r2 = await startRevisionFront(2, 16);
    const target = makeTargetWriter();
    target.write(1, r1.port);
    const frontPort = await startFront(target.targetPath);

    let stopTraffic = false;
    const statuses: number[] = [];
    const revisionsSeen = new Set<number>();
    const workers = Array.from({ length: 8 }, async (_, idx) => {
      const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
      cleanups.push(() => agent.destroy());
      while (!stopTraffic) {
        const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const payload = JSON.stringify({ entryId: "echo", input: { worker: idx } });
          const req = http.request({
            host: "127.0.0.1",
            port: frontPort,
            path: "/studio/v1/runs",
            method: "POST",
            agent,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload)
            }
          }, (reply) => {
            const chunks: Buffer[] = [];
            reply.on("data", (c: Buffer) => chunks.push(c));
            reply.on("end", () => resolve({ status: reply.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          });
          req.on("error", reject);
          req.write(payload);
          req.end();
        });
        statuses.push(res.status);
        if (res.status === 200) {
          const parsed = JSON.parse(res.body) as { revision?: number };
          if (typeof parsed.revision === "number") revisionsSeen.add(parsed.revision);
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    });

    // Steady traffic on r1 -> close barrier -> commit CAS (r1 ownership lost) -> retarget front to r2 -> stop r1 -> steady traffic on r2.
    await new Promise((resolve) => setTimeout(resolve, 120));
    r1.setPhase("switching");
    const sendOnce = (idx: number) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = JSON.stringify({ entryId: "echo", input: { burst: idx } });
      const req = http.request({
        host: "127.0.0.1",
        port: frontPort,
        path: "/studio/v1/runs",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          connection: "close"
        }
      }, (reply) => {
        const chunks: Buffer[] = [];
        reply.on("data", (c: Buffer) => chunks.push(c));
        reply.on("end", () => resolve({ status: reply.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
    // Add 12 concurrent cutover requests on top of the 8 steady workers (20 concurrent > r1 maxConcurrentRuns=8).
    const cutoverBurst = Promise.all(Array.from({ length: 12 }, (_, idx) => sendOnce(idx)));
    await new Promise((resolve) => setTimeout(resolve, 120));
    r1.setPhase("lost");
    await new Promise((resolve) => setTimeout(resolve, 120));
    target.write(2, r2.port);
    r1.setStopping(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    stopTraffic = true;
    const [, burstResults] = await Promise.all([Promise.all(workers), cutoverBurst]);
    for (const r of burstResults) statuses.push(r.status);

    expect(statuses.length).toBeGreaterThan(30);
    expect(statuses.filter((s) => s === 429)).toEqual([]);
    expect(statuses.filter((s) => s !== 200)).toEqual([]);
    expect(revisionsSeen).toEqual(new Set([1, 2]));
  }, 10_000);
});
