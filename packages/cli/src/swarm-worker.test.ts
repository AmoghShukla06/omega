import { describe, expect, it } from "vitest";
import { runSwarmWorker } from "./swarm-worker.js";
import type { SwarmWorkLease } from "./omega-server-client.js";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function item(id: string): SwarmWorkLease {
  return {
    leaseId: `lease-${id}`,
    item: {
      id,
      kind: "society.subtask",
      payload: { task: `task-${id}` },
    },
  };
}

describe("swarm worker", () => {
  it("runs four leased members concurrently and coalesces progress", async () => {
    const pending = [item("a"), item("b"), item("c"), item("d")];
    const progressByWork = new Map<string, number>();
    let active = 0;
    let maxActive = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      const body =
        init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
      if (pathname === "/swarm/v1/lease") {
        const lease = pending.shift();
        return jsonResponse({ lease: lease ?? null });
      }
      if (pathname === "/swarm/v1/progress") {
        const workId = String(body.workId);
        progressByWork.set(workId, (progressByWork.get(workId) ?? 0) + 1);
        return jsonResponse({ ok: true });
      }
      if (pathname === "/swarm/v1/artifacts")
        return jsonResponse({ artifactId: `artifact-${String(body.workId)}` });
      if (pathname === "/swarm/v1/complete") return jsonResponse({ ok: true });
      if (pathname === "/swarm/v1/heartbeat")
        return jsonResponse({ lease: item(String(body.workId)) });
      throw new Error(`unexpected ${pathname}`);
    };

    const result = await runSwarmWorker({
      serverUrl: "http://hub.test",
      auth: { enabled: true, headers: { authorization: "Bearer swarm-token" } },
      workerId: "worker-a",
      slots: 4,
      maxRuns: 4,
      fetchImpl,
      runTask: async (lease, _signal, progress) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        progress({ status: "running", lastLine: "first" });
        progress({ status: "running", lastLine: "second" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return { result: { workId: lease.item.id }, transcript: `transcript-${lease.item.id}` };
      },
    });

    expect(result.dispatched).toBe(4);
    expect(result.runs).toHaveLength(4);
    expect(result.runs.every((run) => run.status === "completed")).toBe(true);
    expect(maxActive).toBe(4);
    expect([...progressByWork.values()]).toEqual([1, 1, 1, 1]);
  });

  it("does not settle a lost lease, allowing the next worker to retry it", async () => {
    let claims = 0;
    let completed = 0;
    let failed = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      const body =
        init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
      if (pathname === "/swarm/v1/lease") {
        claims += 1;
        return jsonResponse({ lease: claims === 1 || claims === 2 ? item("retryable") : null });
      }
      if (pathname === "/swarm/v1/heartbeat" && claims === 1)
        return jsonResponse({ error: "lease fence lost" }, 409);
      if (pathname === "/swarm/v1/heartbeat")
        return jsonResponse({ lease: item(String(body.workId)) });
      if (pathname === "/swarm/v1/progress") return jsonResponse({ ok: true });
      if (pathname === "/swarm/v1/artifacts")
        return jsonResponse({ artifactId: "artifact-retryable" });
      if (pathname === "/swarm/v1/complete") {
        completed += 1;
        return jsonResponse({ ok: true });
      }
      if (pathname === "/swarm/v1/fail") {
        failed += 1;
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected ${pathname}`);
    };

    const first = await runSwarmWorker({
      serverUrl: "http://hub.test",
      auth: { enabled: true, headers: { authorization: "Bearer swarm-token" } },
      workerId: "worker-a",
      slots: 1,
      maxRuns: 1,
      leaseTtlMs: 30,
      fetchImpl,
      runTask: async (_lease, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { result: { shouldNotComplete: true } };
      },
    });
    expect(first.runs[0]?.status).toBe("lease-lost");
    expect(completed).toBe(0);
    expect(failed).toBe(0);

    const second = await runSwarmWorker({
      serverUrl: "http://hub.test",
      auth: { enabled: true, headers: { authorization: "Bearer swarm-token" } },
      workerId: "worker-b",
      slots: 1,
      maxRuns: 1,
      fetchImpl,
      runTask: async (lease) => ({ result: { retried: lease.item.id } }),
    });
    expect(second.runs[0]?.status).toBe("completed");
    expect(completed).toBe(1);
  });
});
