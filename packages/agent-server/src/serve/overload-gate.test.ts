import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServer, type FrontServerOptions } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import {
  createServeOverloadGate,
  DEFAULT_SERVE_MAX_CONCURRENT_RUNS,
  DEFAULT_SERVE_OVERLOAD_RETRY_AFTER_SECONDS,
  resolveServeMaxConcurrentRuns,
  resolveServeOverloadRetryAfterSeconds,
  SERVE_MAX_CONCURRENT_RUNS_ENV,
  SERVE_OVERLOAD_RETRY_AFTER_ENV
} from "./overload-gate.js";

const token = Buffer.alloc(32, 9).toString("base64url");
const tokenDigest = `sha256:${createHash("sha256").update(token).digest("hex")}`;
const authHeader = { authorization: `Bearer ${token}` };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) {
    await close();
  }
});

describe("C1272 / C1192: bounded concurrency overload gate configuration & semantics", () => {
  it("resolves defaults, options, and env vars cleanly and rejects invalid config at startup", () => {
    expect(resolveServeMaxConcurrentRuns(undefined, {})).toBe(DEFAULT_SERVE_MAX_CONCURRENT_RUNS);
    expect(resolveServeMaxConcurrentRuns(8, {})).toBe(8);
    expect(resolveServeMaxConcurrentRuns(false, {})).toBe(false);
    expect(resolveServeMaxConcurrentRuns(undefined, { [SERVE_MAX_CONCURRENT_RUNS_ENV]: "16" })).toBe(16);
    expect(resolveServeMaxConcurrentRuns(undefined, { [SERVE_MAX_CONCURRENT_RUNS_ENV]: "off" })).toBe(false);
    expect(resolveServeMaxConcurrentRuns(undefined, { [SERVE_MAX_CONCURRENT_RUNS_ENV]: "0" })).toBe(false);
    expect(() => resolveServeMaxConcurrentRuns(0, {})).toThrow(/positive integer/);
    expect(() => resolveServeMaxConcurrentRuns(-3, {})).toThrow(/positive integer/);
    expect(() => resolveServeMaxConcurrentRuns(undefined, { [SERVE_MAX_CONCURRENT_RUNS_ENV]: "abc" })).toThrow(/OMEGA_SERVE_MAX_CONCURRENT_RUNS/);

    expect(resolveServeOverloadRetryAfterSeconds(undefined, {})).toBe(DEFAULT_SERVE_OVERLOAD_RETRY_AFTER_SECONDS);
    expect(resolveServeOverloadRetryAfterSeconds(5, {})).toBe(5);
    expect(resolveServeOverloadRetryAfterSeconds(undefined, { [SERVE_OVERLOAD_RETRY_AFTER_ENV]: "3" })).toBe(3);
    expect(() => resolveServeOverloadRetryAfterSeconds(0, {})).toThrow(/between 1 and/);
    expect(() => resolveServeOverloadRetryAfterSeconds(undefined, { [SERVE_OVERLOAD_RETRY_AFTER_ENV]: "nope" })).toThrow(/OMEGA_SERVE_OVERLOAD_RETRY_AFTER_SECONDS/);
  });

  it("enforces bounded in-flight slots, bounds activeRuns for background 202 runs, and releases idempotently", () => {
    let backgroundActive = 0;
    const gate = createServeOverloadGate({
      maxConcurrentRuns: 2,
      retryAfterSeconds: 3,
      activeRuns: () => backgroundActive
    });

    const r1 = gate.tryAcquire();
    const r2 = gate.tryAcquire();
    expect(r1).toBeDefined();
    expect(r2).toBeDefined();
    expect(gate.tryAcquire()).toBeUndefined();
    expect(gate.snapshot()).toEqual({
      maxConcurrentRuns: 2,
      retryAfterSeconds: 3,
      inFlight: 2,
      activeRuns: 0,
      rejectedCount: 1
    });

    // Idempotent release decrements only once.
    r1!();
    r1!();
    expect(gate.snapshot().inFlight).toBe(1);
    r2!();
    expect(gate.snapshot().inFlight).toBe(0);

    // Async/background runs tracked by Studio also trip overload when full.
    backgroundActive = 2;
    expect(gate.tryAcquire()).toBeUndefined();
    expect(gate.snapshot().rejectedCount).toBe(2);
    backgroundActive = 1;
    const r3 = gate.tryAcquire();
    expect(r3).toBeDefined();
    r3!();
  });
});

describe("C1272 / C1192: front-server HTTP overload protection under concurrent load", () => {
  async function startControlledFront(options: Partial<FrontServerOptions> = {}): Promise<{
    readonly front: FrontServer;
    readonly baseUrl: string;
    readonly heldResponses: Array<() => void>;
    readonly waitForHeldCount: (n: number) => Promise<void>;
    readonly getUpstreamRunCount: () => number;
  }> {
    const heldResponses: Array<() => void> = [];
    let upstreamRunCount = 0;
    const waiters: Array<() => void> = [];

    const upstream = createServer((req, res: ServerResponse) => {
      req.resume();
      const pathname = new URL(req.url ?? "/", "http://upstream.invalid").pathname;
      if (req.method === "POST" && pathname === "/studio/v1/runs") {
        upstreamRunCount += 1;
        heldResponses.push(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: `run-${upstreamRunCount}`, status: "succeeded" }));
          }
        });
        for (const notify of waiters.splice(0)) notify();
        return;
      }
      if (req.method === "GET" && pathname === "/studio/v1/runs") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ runs: [] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => {
      for (const release of heldResponses.splice(0)) release();
      upstream.closeAllConnections();
      upstream.close(() => resolve());
    }));

    const front = await startFrontServer({
      host: "127.0.0.1",
      port: 0,
      tokenDigest,
      upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token },
      origins: new ServeOriginPolicy([]),
      studioPage: false,
      draining: () => false,
      env: {},
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
      ...options
    });
    cleanups.push(() => front.close(200));

    return {
      front,
      baseUrl: `http://127.0.0.1:${front.port}`,
      heldResponses,
      waitForHeldCount: async (n: number) => {
        const deadline = Date.now() + 5_000;
        while (heldResponses.length < n && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
            setTimeout(resolve, 10);
          });
        }
      },
      getUpstreamRunCount: () => upstreamRunCount
    };
  }

  it("bounds in-flight POST /studio/v1/runs, immediately sheds excess load with 429 + Retry-After, and keeps /health and GET reads fast", async () => {
    const { front, baseUrl, heldResponses, waitForHeldCount, getUpstreamRunCount } = await startControlledFront({
      maxConcurrentRuns: 4,
      overloadRetryAfterSeconds: 2
    });

    // Launch 4 concurrent runs to saturate the replica cap.
    const admittedPromises = Array.from({ length: 4 }, (_, i) =>
      fetch(`${baseUrl}/studio/v1/runs`, {
        method: "POST",
        headers: { ...authHeader, "content-type": "application/json" },
        body: JSON.stringify({ entryId: "echo", input: { i } })
      })
    );
    await waitForHeldCount(4);
    expect(getUpstreamRunCount()).toBe(4);
    expect(front.overloadSnapshot?.().inFlight).toBe(4);

    // Burst 36 more concurrent run starts + 10 /health probes + 4 GET /studio/v1/runs reads while saturated!
    const startedBurst = Date.now();
    const [shedResponses, healthResponses, readResponses] = await Promise.all([
      Promise.all(
        Array.from({ length: 36 }, (_, i) =>
          fetch(`${baseUrl}/studio/v1/runs`, {
            method: "POST",
            headers: { ...authHeader, "content-type": "application/json" },
            body: JSON.stringify({ entryId: "echo", input: { burst: i } })
          }).then(async (res) => ({
            status: res.status,
            retryAfter: res.headers.get("retry-after"),
            body: (await res.json()) as { error?: { code?: string } }
          }))
        )
      ),
      Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`${baseUrl}/health`).then(async (res) => ({
            status: res.status,
            body: (await res.json()) as { status?: string }
          }))
        )
      ),
      Promise.all(
        Array.from({ length: 4 }, () =>
          fetch(`${baseUrl}/studio/v1/runs`, { headers: authHeader }).then((res) => res.status)
        )
      )
    ]);
    const burstMs = Date.now() - startedBurst;

    // All 36 excess run starts were shed fast with 429 + Retry-After: 2 and never reached upstream!
    expect(burstMs).toBeLessThan(2_000);
    expect(getUpstreamRunCount()).toBe(4);
    expect(shedResponses).toHaveLength(36);
    for (const shed of shedResponses) {
      expect(shed.status).toBe(429);
      expect(shed.retryAfter).toBe("2");
      expect(shed.body.error?.code).toBe("server_overloaded");
    }
    for (const response of shedResponses) {
      expect(response.headers.get("ratelimit-limit")).toBe("4");
      expect(response.headers.get("ratelimit-remaining")).toBe("0");
      expect(response.headers.get("ratelimit-reset")).toBe("2");
    }

    // /health stayed 100% 200 OK during full saturation!
    expect(healthResponses).toHaveLength(10);
    for (const h of healthResponses) {
      expect(h.status).toBe(200);
      expect(h.body.status).toBe("ok");
    }

    // Read endpoints stayed 100% 200 OK during saturation!
    expect(readResponses).toEqual([200, 200, 200, 200]);

    // Release the 4 held runs and verify they all succeed cleanly and slots return to 0.
    for (const release of heldResponses.splice(0)) release();
    const admitted = await Promise.all(admittedPromises);
    expect(admitted.every((r) => r.status === 200)).toBe(true);
    expect(front.overloadSnapshot?.().inFlight).toBe(0);
    expect(front.overloadSnapshot?.().rejectedCount).toBe(36);

    // After capacity frees up, a fresh run succeeds immediately.
    const recoveryPromise = fetch(`${baseUrl}/studio/v1/runs`, {
      method: "POST",
      headers: { ...authHeader, "content-type": "application/json" },
      body: JSON.stringify({ entryId: "echo", input: { recovered: true } })
    });
    await waitForHeldCount(1);
    for (const release of heldResponses.splice(0)) release();
    const recovery = await recoveryPromise;
    expect(recovery.status).toBe(200);
    expect(getUpstreamRunCount()).toBe(5);
  });

  it("supports env configuration via OMEGA_SERVE_MAX_CONCURRENT_RUNS and OMEGA_SERVE_OVERLOAD_RETRY_AFTER_SECONDS", async () => {
    const { baseUrl, heldResponses, waitForHeldCount } = await startControlledFront({
      env: {
        [SERVE_MAX_CONCURRENT_RUNS_ENV]: "1",
        [SERVE_OVERLOAD_RETRY_AFTER_ENV]: "4"
      }
    });

    const firstPromise = fetch(`${baseUrl}/studio/v1/runs`, {
      method: "POST",
      headers: { ...authHeader, "content-type": "application/json" },
      body: JSON.stringify({ entryId: "echo", input: {} })
    });
    await waitForHeldCount(1);

    const second = await fetch(`${baseUrl}/studio/v1/runs`, {
      method: "POST",
      headers: { ...authHeader, "content-type": "application/json" },
      body: JSON.stringify({ entryId: "echo", input: {} })
    });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("4");

    for (const release of heldResponses.splice(0)) release();
    const first = await firstPromise;
    expect(first.status).toBe(200);
  });

  it("handles 200 concurrent run bursts with fast 200/429 responses, Retry-After on every 429, zero resets, and /health under 1s", async () => {
    const { baseUrl, heldResponses, waitForHeldCount } = await startControlledFront({
      maxConcurrentRuns: 8,
      overloadRetryAfterSeconds: 1
    });

    const totalRuns = 200;
    const runPromises = Array.from({ length: totalRuns }, async (_, idx) => {
      const started = performance.now();
      const res = await fetch(`${baseUrl}/studio/v1/runs`, {
        method: "POST",
        headers: { ...authHeader, "content-type": "application/json" },
        body: JSON.stringify({ entryId: "echo", input: { idx } })
      });
      const elapsedMs = performance.now() - started;
      await res.text();
      return { status: res.status, retryAfter: res.headers.get("retry-after"), elapsedMs };
    });

    await waitForHeldCount(8);

    // Probe /health repeatedly while all 8 run slots are saturated and excess requests are shedding.
    const healthResults = await Promise.all(
      Array.from({ length: 10 }, async () => {
        const started = performance.now();
        const res = await fetch(`${baseUrl}/health`);
        const elapsedMs = performance.now() - started;
        await res.text();
        return { status: res.status, elapsedMs };
      })
    );
    for (const probe of healthResults) {
      expect(probe.status).toBe(200);
      expect(probe.elapsedMs).toBeLessThan(1_000);
    }

    for (const release of heldResponses.splice(0)) release();
    const results = await Promise.all(runPromises);
    const ok200 = results.filter((r) => r.status === 200);
    const shed429 = results.filter((r) => r.status === 429);
    expect(ok200.length + shed429.length).toBe(totalRuns);
    expect(ok200.length).toBeGreaterThanOrEqual(8);
    expect(shed429.length).toBeGreaterThan(0);
    for (const r of shed429) {
      expect(r.retryAfter).toBe("1");
      expect(r.elapsedMs).toBeLessThan(1_000);
    }
    const fastRatio = results.filter((r) => r.elapsedMs < 1_000).length / totalRuns;
    expect(fastRatio).toBeGreaterThanOrEqual(0.9);
  });

  it("releases overload slots while parked on a revision switch barrier or ownership loss so steady traffic gets 0 x 429 during cutover", async () => {
    const upstream = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ runId: "ok" }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

    let phase: "switching" | "lost" = "switching";
    let draining = false;
    let stopping = false;
    let lostNotifications = 0;

    const front = await startFrontServer({
      host: "127.0.0.1",
      port: 0,
      tokenDigest,
      upstream: { host: "127.0.0.1", port: upstreamPort, token: "studio-token" },
      origins: new ServeOriginPolicy([]),
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
      draining: () => draining,
      onAdmissionLost: () => {
        lostNotifications += 1;
        draining = true;
      },
      stopping: () => stopping,
      closingHoldMs: 5_000,
      admission: {
        issue: async () => {
          if (phase === "switching") return "switching";
          throw new Error("Revision ownership lost");
        },
        settle: async () => undefined
      },
      worker: () => ({ state: "ready", entries: 1, inFlight: 0 }),
      maxConcurrentRuns: 4,
      overloadRetryAfterSeconds: 1
    });
    cleanups.push(() => front.close(1_000));
    const baseUrl = `http://127.0.0.1:${front.port}`;

    // Fire 24 concurrent POST /studio/v1/runs (6x maxConcurrentRuns) while the switch barrier holds, then transition to ownership lost and stopping.
    const burst = Promise.all(
      Array.from({ length: 24 }, async (_, idx) => {
        const res = await fetch(`${baseUrl}/studio/v1/runs`, {
          method: "POST",
          headers: { ...authHeader, "content-type": "application/json" },
          body: JSON.stringify({ entryId: "echo", input: { idx } })
        });
        await res.text();
        return { status: res.status, retryAfter: res.headers.get("retry-after") };
      })
    );

    // Let requests enter the switching barrier, then commit cutover (ownership lost) and stop after front retarget.
    await new Promise((resolve) => setTimeout(resolve, 150));
    phase = "lost";
    await new Promise((resolve) => setTimeout(resolve, 150));
    stopping = true;

    const results = await burst;
    const count429 = results.filter((r) => r.status === 429).length;
    const count503 = results.filter((r) => r.status === 503 && r.retryAfter === "0").length;
    expect(count429).toBe(0);
    expect(count503).toBe(24);
    expect(draining).toBe(true);
    expect(lostNotifications).toBeGreaterThanOrEqual(1);
    expect(front.overloadSnapshot?.().rejectedCount).toBe(0);
    expect(front.overloadSnapshot?.().inFlight).toBe(0);
  });

  it("does not permanently drain on a transient admission.issue() store error, but still drains on real ownership loss", async () => {
    const upstream = createServer((req, res) => { req.resume(); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ runId: "ok" })); });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    let draining = false;
    let lostNotifications = 0;
    let issueCalls = 0;
    let mode: "transient-once" | "ok" | "lost" = "transient-once";
    const front = await startFrontServer({
      host: "127.0.0.1",
      port: 0,
      tokenDigest,
      upstream: { host: "127.0.0.1", port: upstreamPort, token: "studio-token" },
      origins: new ServeOriginPolicy([]),
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
      draining: () => draining,
      onAdmissionLost: () => {
        lostNotifications += 1;
        draining = true;
      },
      admission: {
        issue: async () => {
          issueCalls += 1;
          if (mode === "transient-once") {
            mode = "ok";
            throw new Error("Connection terminated unexpectedly");
          }
          if (mode === "lost") throw new Error("Revision ownership lost");
          return `ticket-${issueCalls}`;
        },
        settle: async () => undefined
      },
      worker: () => ({ state: "ready", entries: 1, inFlight: 0 }),
      maxConcurrentRuns: 4,
      overloadRetryAfterSeconds: 1
    });
    cleanups.push(() => front.close(1_000));
    const baseUrl = `http://127.0.0.1:${front.port}`;

    const postRun = async () => {
      const res = await fetch(`${baseUrl}/studio/v1/runs`, {
        method: "POST",
        headers: { ...authHeader, "content-type": "application/json" },
        body: JSON.stringify({ entryId: "echo", input: {} })
      });
      await res.text();
      return res.status;
    };

    // Single transient store blip returns 503 once without draining the live revision.
    expect(await postRun()).toBe(503);
    expect(draining).toBe(false);
    expect(lostNotifications).toBe(0);

    // Subsequent requests recover and return 200.
    expect([await postRun(), await postRun(), await postRun()]).toEqual([200, 200, 200]);
    expect(draining).toBe(false);
    expect(lostNotifications).toBe(0);

    // Real ownership loss still triggers draining immediately.
    mode = "lost";
    expect(await postRun()).toBe(503);
    expect(draining).toBe(true);
    expect(lostNotifications).toBe(1);
    const callsAtLoss = issueCalls;
    expect(await postRun()).toBe(503);
    expect(issueCalls).toBe(callsAtLoss);
  });
});
