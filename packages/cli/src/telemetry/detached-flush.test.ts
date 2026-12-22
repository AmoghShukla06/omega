import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireFlushLock,
  appendToTelemetryQueue,
  createTelemetryClient,
  FLUSH_LOCK_STALE_MS,
  loadTelemetryQueue,
  releaseFlushLock,
  resetTelemetryClientForTests,
  runTelemetryFlushChild,
  setTelemetryEnabled,
  spawnDetachedFlush,
  TELEMETRY_FLUSH_ARG,
  TELEMETRY_FLUSH_TOKEN_ENV,
  telemetryCommand,
  telemetryFlushLockPath,
  telemetryQueuePath,
  type QueuedTelemetryEvent,
  type SpawnDetachedFlushOptions,
} from "./index.js";
import { removeFromTelemetryQueue } from "./queue.js";

const cleanupDirs: string[] = [];

afterEach(async () => {
  resetTelemetryClientForTests();
  while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true });
});

async function home(extra: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-tel-detached-"));
  cleanupDirs.push(dir);
  return {
    PATH: process.env["PATH"],
    HOME: dir,
    OMEGA_HOME: path.join(dir, ".omega"),
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    ...extra,
  };
}

function event(name: string, ageMs = 1_000): QueuedTelemetryEvent {
  return {
    event: "cli_invoked",
    distinct_id: "install-1",
    timestamp: new Date(Date.now() - ageMs).toISOString(),
    properties: { subcommand: name, $process_person_profile: false },
  };
}

interface SpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** A spawn that records its call and returns a stand-in child. */
function recordingSpawn(calls: SpawnCall[]): NonNullable<SpawnDetachedFlushOptions["spawnImpl"]> {
  return (command, args, options) => {
    calls.push({ command, args, env: options.env });
    const child = new EventEmitter() as ChildProcess;
    (child as { unref: () => void }).unref = () => undefined;
    return child;
  };
}

const fakeCommand = (args: readonly string[]) => ({
  command: "/node",
  args: ["/omega.mjs", ...args],
});

async function startServer(
  status = 200,
): Promise<{ host: string; batches: QueuedTelemetryEvent[][]; close: () => Promise<void> }> {
  const batches: QueuedTelemetryEvent[][] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      batches.push((JSON.parse(raw) as { batch: QueuedTelemetryEvent[] }).batch);
      res.statusCode = status;
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    host: `http://127.0.0.1:${port}`,
    batches,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("detached telemetry flush", () => {
  it("at exit queues events on disk and starts one detached flusher with the hidden argument and its lock token", async () => {
    const env = await home();
    const calls: SpawnCall[] = [];
    const client = createTelemetryClient({
      env,
      allowInTest: true,
      processIds: { pid: 4242, ppid: 4241 },
      spawnDetachedFlush: (options) =>
        spawnDetachedFlush({
          ...options,
          processCommand: fakeCommand,
          spawnImpl: recordingSpawn(calls),
        }),
    });
    client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
    expect(await client.flushDetached()).toBe(true);
    expect(client.getPendingCount()).toBe(0);
    expect(loadTelemetryQueue(env).map((e) => e.properties["subcommand"])).toEqual(["doctor"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["/omega.mjs", TELEMETRY_FLUSH_ARG]);
    const token = calls[0]!.env[TELEMETRY_FLUSH_TOKEN_ENV];
    expect(token).toBeTruthy();
    expect(readFileSync(telemetryFlushLockPath(env), "utf8")).toBe(token);
  });

  it("as a container's main process (pid 1 or a child of pid 1) it sends in-process instead of starting a flusher", async () => {
    const server = await startServer();
    try {
      for (const processIds of [
        { pid: 1, ppid: 0 },
        { pid: 7, ppid: 1 },
      ]) {
        const env = await home({ OMEGA_POSTHOG_HOST: server.host });
        appendToTelemetryQueue([event("earlier")], env);
        let spawns = 0;
        const client = createTelemetryClient({
          env,
          allowInTest: true,
          processIds,
          spawnDetachedFlush: async () => {
            spawns += 1;
            return true;
          },
        });
        client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
        expect(await client.flushDetached()).toBe(false);
        expect(spawns).toBe(0);
        expect(existsSync(telemetryQueuePath(env))).toBe(false);
      }
      expect(server.batches).toHaveLength(2);
      for (const batch of server.batches)
        expect(batch.map((e) => e.properties["subcommand"]).sort()).toEqual(["doctor", "earlier"]);
    } finally {
      await server.close();
    }
  });

  it("starts no flusher and writes no queue when telemetry is off, by env or by `omega telemetry off`", async () => {
    const byEnv = await home({ OMEGA_TELEMETRY: "0" });
    const byCommand = await home();
    setTelemetryEnabled(false, byCommand);
    const noKey = await home({ OMEGA_POSTHOG_KEY: "" });
    for (const env of [byEnv, byCommand, noKey]) {
      let spawns = 0;
      const client = createTelemetryClient({
        env,
        allowInTest: true,
        spawnDetachedFlush: async () => {
          spawns += 1;
          return true;
        },
      });
      client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
      client.captureCrash("cli_crash", new Error("boom"));
      expect(await client.flushDetached()).toBe(false);
      expect(spawns).toBe(0);
      expect(existsSync(telemetryQueuePath(env))).toBe(false);
    }
  });

  it("starts nothing when the queue is empty, inside a flusher, or while another flusher holds the lock", async () => {
    const env = await home();
    const calls: SpawnCall[] = [];
    const options = { env, processCommand: fakeCommand, spawnImpl: recordingSpawn(calls) };
    expect(await spawnDetachedFlush(options)).toBe(false); // no queue file

    appendToTelemetryQueue([event("a")], env);
    expect(
      await spawnDetachedFlush({ ...options, env: { ...env, [TELEMETRY_FLUSH_TOKEN_ENV]: "x" } }),
    ).toBe(false);
    expect(await spawnDetachedFlush(options)).toBe(true);
    // A burst of exits while the first flusher runs starts no second one.
    for (let i = 0; i < 5; i += 1) expect(await spawnDetachedFlush(options)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("releases the lock when the flusher cannot start, so the next exit can try again", async () => {
    const env = await home();
    appendToTelemetryQueue([event("a")], env);
    const failing = await spawnDetachedFlush({
      env,
      processCommand: fakeCommand,
      spawnImpl: () => {
        throw new Error("spawn EAGAIN");
      },
    });
    expect(failing).toBe(false);
    expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
  });

  it("takes over a stale lock, and releases only the lock it owns", async () => {
    const env = await home();
    const first = acquireFlushLock(env)!;
    expect(first).toBeTruthy();
    expect(acquireFlushLock(env)).toBeUndefined();
    // A flusher that was killed leaves its lock behind; past the stale age it is taken over.
    const old = (Date.now() - FLUSH_LOCK_STALE_MS - 1_000) / 1_000;
    utimesSync(telemetryFlushLockPath(env), old, old);
    const second = acquireFlushLock(env)!;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    // The killed flusher's late release must not free the new owner's lock.
    releaseFlushLock(first, env);
    expect(readFileSync(telemetryFlushLockPath(env), "utf8")).toBe(second);
    releaseFlushLock(second, env);
    expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
  });

  it("the flusher sends the queue, keeps events queued during the send, and releases its lock", async () => {
    const server = await startServer();
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: server.host });
      appendToTelemetryQueue([event("a"), event("b")], env);
      const token = acquireFlushLock(env)!;
      const fetchImpl: typeof fetch = async (input, init) => {
        // Another command exits while the batch is in flight.
        appendToTelemetryQueue([event("late", 500)], env);
        return await fetch(input, init);
      };
      const sent = await runTelemetryFlushChild({
        env: { ...env, [TELEMETRY_FLUSH_TOKEN_ENV]: token },
        allowInTest: true,
        fetchImpl,
      });
      // Round one sends a and b; round two sends the event queued meanwhile (and queues one more, sent by round three).
      expect(sent).toBeGreaterThanOrEqual(3);
      expect(server.batches[0]!.map((e) => e.properties["subcommand"])).toEqual(["a", "b"]);
      expect(server.batches.flat().some((e) => e.properties["subcommand"] === "late")).toBe(true);
      expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("the flusher puts the batch back when PostHog fails, and recovers a batch a killed flusher left claimed", async () => {
    const failing = await startServer(503);
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: failing.host });
      appendToTelemetryQueue([event("a")], env);
      expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBe(0);
      expect(loadTelemetryQueue(env).map((e) => e.properties["subcommand"])).toEqual(["a"]);

      // A flusher killed mid-send leaves its claimed file; the next one sends it.
      const orphan = `${telemetryQueuePath(env)}.sending.99999.dead`;
      writeFileSync(orphan, JSON.stringify([event("orphan")]));
      const ok = await startServer();
      try {
        expect(
          await runTelemetryFlushChild({
            env: { ...env, OMEGA_POSTHOG_HOST: ok.host },
            allowInTest: true,
          }),
        ).toBe(2);
        expect(existsSync(orphan)).toBe(false);
        expect(loadTelemetryQueue(env)).toHaveLength(0);
      } finally {
        await ok.close();
      }
    } finally {
      await failing.close();
    }
  });

  it("tells queued events of one kind and millisecond apart by their uuid", async () => {
    const env = await home();
    const first = { ...event("first"), uuid: "00000000-0000-4000-8000-000000000001" };
    const second = { ...first, uuid: "00000000-0000-4000-8000-000000000002" };
    const ids = () => loadTelemetryQueue(env).map((e) => e.uuid);

    appendToTelemetryQueue([first], env);
    appendToTelemetryQueue([second], env);
    appendToTelemetryQueue([first], env); // already queued: not added again
    expect(ids()).toEqual([first.uuid, second.uuid]);

    removeFromTelemetryQueue([first], env);
    expect(ids()).toEqual([second.uuid]);
  });

  it("sends an event again under the same uuid when PostHog stored the batch but its reply was lost", async () => {
    const env = await home({ OMEGA_POSTHOG_HOST: "http://127.0.0.1:9" });
    const at = Date.now();
    const client = createTelemetryClient({
      env,
      allowInTest: true,
      now: () => at, // the same millisecond for every event
      processIds: { pid: 4242, ppid: 4241 },
      spawnDetachedFlush: async () => false,
    });
    client.capture("cli_invoked", { subcommand: "doctor", exit_code: 0 });
    client.capture("cli_invoked", { subcommand: "models", exit_code: 0 });
    client.captureCrash("cli_crash", new Error("placeholder crash"));
    await client.flushDetached();
    client.dispose();

    const received: QueuedTelemetryEvent[][] = [];
    const lostReply = (async (_url: string, init: RequestInit) => {
      received.push((JSON.parse(String(init.body)) as { batch: QueuedTelemetryEvent[] }).batch);
      if (received.length === 1) throw new DOMException("This operation was aborted", "AbortError");
      return new Response("{}");
    }) as unknown as typeof fetch;
    expect(await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: lostReply })).toBe(0);
    expect(await runTelemetryFlushChild({ env, allowInTest: true, fetchImpl: lostReply })).toBe(3);

    const ids = received.map((batch) => batch.map((e) => e.uuid));
    expect(ids[1]).toEqual(ids[0]);
    expect(new Set(ids[0]).size).toBe(3);
    for (const id of ids[0]!) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    }
  });

  it("the flusher sends nothing when telemetry was turned off after the events were queued", async () => {
    const server = await startServer();
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: server.host });
      appendToTelemetryQueue([event("a")], env);
      const token = acquireFlushLock(env)!;
      expect(
        await runTelemetryFlushChild({
          env: { ...env, OMEGA_TELEMETRY: "0", [TELEMETRY_FLUSH_TOKEN_ENV]: token },
          allowInTest: true,
        }),
      ).toBe(0);
      expect(server.batches).toHaveLength(0);
      expect(existsSync(telemetryFlushLockPath(env))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("`omega telemetry off` also deletes a batch a flusher has claimed", async () => {
    const env = await home();
    appendToTelemetryQueue([event("queued")], env);
    const claimed = `${telemetryQueuePath(env)}.sending.99999.inflight`;
    writeFileSync(claimed, JSON.stringify([event("claimed")]));
    expect(
      await telemetryCommand(["off"], { env, allowInTest: true, stdout: { write: () => true } }),
    ).toBe(0);
    expect(existsSync(telemetryQueuePath(env))).toBe(false);
    expect(existsSync(claimed)).toBe(false);
  });

  it("the built bin runs as the flusher with the hidden argument: it sends the queue and prints nothing", async () => {
    const server = await startServer();
    try {
      const env = await home({ OMEGA_POSTHOG_HOST: server.host });
      mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
      appendToTelemetryQueue([event("from-disk")], env);
      const bin = path.resolve(process.cwd(), "dist/index.js");
      // An async spawn: a sync one would block this process, and with it the loopback server.
      const child = spawn(process.execPath, [bin, TELEMETRY_FLUSH_ARG], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
      expect(status).toBe(0);
      expect(stdout).toBe("");
      expect(server.batches.flat().map((e) => e.properties["subcommand"])).toEqual(["from-disk"]);
      expect(existsSync(telemetryQueuePath(env))).toBe(false);
    } finally {
      await server.close();
    }
  });
});
