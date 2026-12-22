import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startLoopbackSwarmHub, type LoopbackSwarmHub } from "@omega/agent-server";
import { createWorkQueue } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createSwarmHubClient } from "./omega-server-client.js";
import { runSwarmWorker } from "./swarm-worker.js";

const TOKEN = "swarm-token-for-tests";
const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function localHub(leaseVisibilityMs?: number): Promise<LoopbackSwarmHub> {
  const local = await startLoopbackSwarmHub({
    ownerId: "hub-test",
    ...(leaseVisibilityMs === undefined
      ? {}
      : { queue: createWorkQueue({ leaseVisibilityMs, takeoverGrace: true }) }),
  });
  cleanups.push(() => local.close());
  local.hub.createSwarm("alpha", TOKEN);
  return local;
}

function enqueueMembers(local: LoopbackSwarmHub, count: number): void {
  for (let index = 1; index <= count; index += 1) {
    local.hub.enqueue({
      swarmId: "alpha",
      nodeId: `node-${index}`,
      subtaskId: `member-${index}`,
      kind: "society.subtask",
      payload: { objective: `task ${index}` },
    });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for the hub");
    await sleep(25);
  }
}

describe("omega worker --swarm against a local hub", () => {
  it("runs four members at once on four slots, coalesces their progress and completes all four", async () => {
    const local = await localHub();
    enqueueMembers(local, 4);
    const progressPosts = new Map<string, number>();
    const counting: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/swarm/v1/progress")) {
        const { leaseId } = JSON.parse(String(init?.body)) as { leaseId: string };
        progressPosts.set(leaseId, (progressPosts.get(leaseId) ?? 0) + 1);
      }
      return fetch(input, init);
    };
    let active = 0;
    let maxActive = 0;
    let reports = 0;
    const startedAt = Date.now();

    const result = await runSwarmWorker({
      hub: createSwarmHubClient({
        serverUrl: local.url,
        swarmId: "alpha",
        token: TOKEN,
        fetchImpl: counting,
      }),
      workerId: "worker-a",
      slots: 4,
      progressIntervalMs: 1_000,
      runMember: async (lease, _signal, report) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        // About 60 reports in 1.2 s: the hub must see about one update per second for the member.
        for (let step = 1; step <= 60; step += 1) {
          report({
            lastLine: `step ${step} of ${lease.item.subtaskId}`,
            toolName: "shell",
            tokens: { input: step, output: step * 2 },
          });
          reports += 1;
          await sleep(20);
        }
        active -= 1;
        return {
          output: `done ${String(lease.item.payload.objective)}`,
          transcript: `transcript of ${lease.item.subtaskId}`,
        };
      },
    });
    const elapsedSeconds = (Date.now() - startedAt) / 1_000;

    expect(maxActive).toBe(4);
    expect(result).toMatchObject({ dispatched: 4, stoppedReason: "idle" });
    expect(result.runs.map((run) => run.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
    ]);
    expect(reports).toBe(240);
    expect(progressPosts.size).toBe(4);
    for (const posts of progressPosts.values()) {
      expect(posts).toBeGreaterThanOrEqual(2);
      expect(posts).toBeLessThanOrEqual(Math.ceil(elapsedSeconds) + 1);
    }
    const results = local.hub.results("alpha");
    expect(results.map((entry) => entry.status)).toEqual(["done", "done", "done", "done"]);
    for (const entry of results) {
      const member = entry.taskId.split("/").at(-1)!;
      expect(entry.result).toMatchObject({
        artifact: `done task ${member.slice("member-".length)}`,
      });
      expect(await local.hub.readTranscript("alpha", String(entry.result?.transcript))).toBe(
        `transcript of ${member}`,
      );
    }
    const progress = local.hub.progressOf("alpha");
    expect(progress).toHaveLength(4);
    for (const member of progress) {
      expect(member).toMatchObject({
        workerId: "worker-a",
        status: "completed",
        toolName: "shell",
        tokens: { input: 60, output: 120 },
      });
      expect(member.lastLine).toMatch(/^step 60 of member-\d$/u);
    }
  });

  it("stops at once when the hub refuses the swarm token", async () => {
    const local = await localHub();
    enqueueMembers(local, 1);
    const result = await runSwarmWorker({
      hub: createSwarmHubClient({ serverUrl: local.url, swarmId: "alpha", token: "not-the-token" }),
      workerId: "worker-a",
      slots: 2,
      watch: true,
      runMember: async () => ({ output: "never", transcript: "" }),
    });
    expect(result).toMatchObject({ stoppedReason: "unauthorized", dispatched: 0 });
  });

  it("aborts a member whose lease the hub no longer holds and never settles it", async () => {
    const local = await localHub(900);
    enqueueMembers(local, 1);
    const silent: typeof fetch = async (input, init) =>
      String(input).endsWith("/swarm/v1/heartbeat")
        ? new Promise<Response>(() => undefined)
        : fetch(input, init);
    let aborted = false;
    const first = runSwarmWorker({
      hub: createSwarmHubClient({
        serverUrl: local.url,
        swarmId: "alpha",
        token: TOKEN,
        fetchImpl: silent,
      }),
      workerId: "worker-a",
      slots: 1,
      maxRuns: 1,
      runMember: (_lease, signal, report) =>
        new Promise((_resolve, reject) => {
          // Progress posts after the deadline are refused (409), which aborts the member.
          const tick = setInterval(() => report({ lastLine: "still working" }), 100);
          signal.addEventListener("abort", () => {
            clearInterval(tick);
            aborted = true;
            reject(signal.reason);
          });
        }),
    });
    const outcome = await first;
    expect(aborted).toBe(true);
    expect(outcome.runs).toMatchObject([{ status: "lease-lost" }]);
    expect(local.hub.results("alpha")).toEqual([]);
  });

  it("settles a member that fails on its own as failed, once, with a one-line reason", async () => {
    const local = await localHub();
    enqueueMembers(local, 1);
    const result = await runSwarmWorker({
      hub: createSwarmHubClient({ serverUrl: local.url, swarmId: "alpha", token: TOKEN }),
      workerId: "worker-a",
      slots: 1,
      runMember: async () => {
        throw new Error("the build broke\n  at step two");
      },
    });
    expect(result.runs).toMatchObject([{ status: "failed", error: "the build broke at step two" }]);
    expect(local.hub.results("alpha")).toMatchObject([
      { status: "failed", error: "the build broke at step two" },
    ]);
    expect(
      await local.hub.lease({ swarmId: "alpha", workerId: "worker-b", waitMs: 0 }),
    ).toBeUndefined();
    expect(local.hub.progressOf("alpha")).toMatchObject([
      { status: "failed", lastLine: "the build broke at step two" },
    ]);
  });

  it("releases running members for an immediate retry when the worker is stopped", async () => {
    const local = await localHub();
    enqueueMembers(local, 1);
    const stop = new AbortController();
    const result = await runSwarmWorker({
      hub: createSwarmHubClient({ serverUrl: local.url, swarmId: "alpha", token: TOKEN }),
      workerId: "worker-a",
      slots: 1,
      signal: stop.signal,
      runMember: (_lease, signal) =>
        new Promise((_resolve, reject) => {
          setTimeout(() => stop.abort(), 50);
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    });
    expect(result).toMatchObject({ stoppedReason: "stopped", runs: [{ status: "released" }] });
    const retried = await local.hub.lease({ swarmId: "alpha", workerId: "worker-b", waitMs: 0 });
    expect(retried?.item).toMatchObject({ subtaskId: "member-1", attempts: 1 });
  });
});

/** A stand-in for Claude Code: reads the task, waits FAKE_CLAUDE_MS, records its start and end, prints a result. */
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
let task = "";
process.stdin.on("data", (chunk) => (task += chunk));
process.stdin.on("end", () => {
  const start = Date.now();
  setTimeout(() => {
    fs.appendFileSync(process.env.FAKE_CLAUDE_MARKS, JSON.stringify({ task: task.trim(), start, end: Date.now() }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done: " + task.trim() }) + "\\n");
  }, Number(process.env.FAKE_CLAUDE_MS));
});
`;

describe.skipIf(!existsSync(bin) || process.platform === "win32")(
  "omega worker --swarm (built CLI, local hub)",
  () => {
    /** Without `claudeMs` the worker runs members through the harness runtime (echo provider), not Claude Code. */
    function startWorker(local: LoopbackSwarmHub, extra: readonly string[], claudeMs?: number) {
      const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-swarm-worker-"));
      const claude = path.join(scratch, "claude");
      writeFileSync(claude, FAKE_CLAUDE);
      chmodSync(claude, 0o755);
      const marks = path.join(scratch, "marks.jsonl");
      writeFileSync(marks, "");
      let stdout = "";
      const child: ChildProcess = spawn(
        process.execPath,
        [
          bin,
          "worker",
          "--swarm",
          `${local.url}/swarm/v1/swarms/alpha`,
          "--token",
          TOKEN,
          "--provider",
          "echo",
          ...(claudeMs === undefined ? [] : ["--code-worker", "--claude-bin", claude]),
          "--json",
          ...extra,
        ],
        {
          cwd: scratch,
          detached: true, // its own process group, so the test can kill the worker and its Claude Code together
          env: {
            ...process.env,
            HOME: scratch,
            OMEGA_TELEMETRY: "0",
            DO_NOT_TRACK: "1",
            FAKE_CLAUDE_MARKS: marks,
            FAKE_CLAUDE_MS: String(claudeMs ?? 0),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      const exited = new Promise<number | null>((resolve) =>
        child.once("exit", (code) => resolve(code)),
      );
      cleanups.push(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // already gone
        }
        rmSync(scratch, { recursive: true, force: true });
      });
      return {
        child,
        exited,
        stdout: () => stdout,
        marks: () =>
          readFileSync(marks, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { start: number; end: number }),
      };
    }

    it("runs a member through the harness runtime by default", async () => {
      const local = await localHub();
      enqueueMembers(local, 1);
      const worker = startWorker(local, []);
      expect(await worker.exited).toBe(0);
      expect(JSON.parse(worker.stdout())).toMatchObject({
        worker: { dispatched: 1 },
        exit: { code: 0 },
      });
      const [result] = local.hub.results("alpha");
      expect(result).toMatchObject({
        status: "done",
        result: { artifact: expect.stringContaining("task 1") },
      });
      expect(await local.hub.readTranscript("alpha", String(result?.result?.transcript))).toContain(
        '"kind":"run.output"',
      );
      expect(local.hub.progressOf("alpha")).toMatchObject([{ status: "completed" }]);
    }, 60_000);

    it("runs four members at once with --slots 4 and completes all four", async () => {
      const local = await localHub();
      enqueueMembers(local, 4);
      const worker = startWorker(local, ["--slots", "4"], 1_500);
      expect(await worker.exited).toBe(0);
      const marks = worker.marks();
      expect(marks).toHaveLength(4);
      // Every member started before any member finished: four ran at once.
      expect(Math.max(...marks.map((mark) => mark.start))).toBeLessThan(
        Math.min(...marks.map((mark) => mark.end)),
      );
      expect(JSON.parse(worker.stdout())).toMatchObject({
        worker: { slots: 4, dispatched: 4 },
        exit: { code: 0 },
      });
      expect(local.hub.results("alpha").map((entry) => entry.status)).toEqual([
        "done",
        "done",
        "done",
        "done",
      ]);
      expect(local.hub.progressOf("alpha").map((entry) => entry.status)).toEqual([
        "completed",
        "completed",
        "completed",
        "completed",
      ]);
    }, 60_000);

    it("a killed worker's lease expires and another worker retries the member", async () => {
      const local = await localHub(1_500);
      enqueueMembers(local, 1);
      const worker = startWorker(local, ["--slots", "1", "--max-runs", "1"], 60_000);
      // Claude Code is running the member on worker A when it is killed.
      await until(() =>
        local.hub
          .progressOf("alpha")
          .find((entry) => entry.status === "running" && entry.toolName === "claude-code"),
      );
      process.kill(-worker.child.pid!, "SIGKILL");
      await worker.exited;

      let retried: { attempts: number; subtaskId: string } | undefined;
      const second = await runSwarmWorker({
        hub: createSwarmHubClient({ serverUrl: local.url, swarmId: "alpha", token: TOKEN }),
        workerId: "worker-b",
        slots: 1,
        watch: true,
        maxRuns: 1,
        runMember: async (lease) => {
          retried = { attempts: lease.item.attempts, subtaskId: lease.item.subtaskId };
          return { output: "done by worker-b", transcript: "worker-b transcript" };
        },
      });
      expect(retried).toEqual({ attempts: 1, subtaskId: "member-1" });
      expect(second.runs).toMatchObject([{ status: "completed" }]);
      expect(local.hub.results("alpha")).toMatchObject([
        { status: "done", result: { artifact: "done by worker-b" } },
      ]);
    }, 60_000);
  },
);
