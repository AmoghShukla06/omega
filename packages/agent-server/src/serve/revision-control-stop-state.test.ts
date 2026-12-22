// the deployment's stop state is readable on the revision control endpoint (GET /revision/stop-state, control credential
// only), so the CLI's local status and start can read it when a project auth policy refuses a bearer-only serve request. Real loopback
// HTTP; deterministic control doubles, as revision-control-stop.test.ts.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { startRevisionControlServer, type RevisionControlOptions } from "./revision-control.js";

const runtime = { deploymentId: "stop-state-fixture", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
const stopped = { at: "2026-11-16T00:00:00.000Z", by: "user:dana", reason: "incident 42", cancelInFlight: true };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(withStopState: boolean, value: typeof stopped | null = stopped) {
  const bearer = randomUUID();
  const current = { protocol: 1 as const, phase: "active" as const, runtime, operationId: "activate-two", committedAdmissionGeneration: 8 };
  const stopState = vi.fn(async () => value);
  const options = { host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(bearer).digest("hex")}`,
    ready: async () => ({ protocol: 1 as const, phase: "prepared" as const, runtime }), activate: async () => current, state: async () => current,
    stop: async () => value, resume: async () => null, ...(withStopState ? { stopState } : {}) };
  const server = await startRevisionControlServer(options as RevisionControlOptions);
  cleanups.push(() => server.close(20));
  const get = (headers: Record<string, string> = { authorization: `Bearer ${bearer}` }, method = "GET") =>
    fetch(`http://127.0.0.1:${server.port}/revision/stop-state`, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) });
  return { get, stopState };
}

it("STOP-STATE-READ: GET /revision/stop-state answers the deployment's stop state to the control credential, and never changes it", async () => {
  const f = await fixture(true);
  const response = await f.get();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ stopped });
  const running = await fixture(true, null);
  expect(await (await running.get()).json()).toEqual({ stopped: null });
  expect(f.stopState).toHaveBeenCalledTimes(1);
});

it("STOP-STATE-REFUSALS: a missing or wrong credential is refused before the state is read, a POST is not allowed, and a boot without it answers not found", async () => {
  const f = await fixture(true);
  expect((await f.get({})).status).toBe(401);
  expect((await f.get({ authorization: `Bearer ${randomUUID()}` })).status).toBe(401);
  expect((await f.get(undefined, "POST")).status).toBe(405);
  expect(f.stopState).not.toHaveBeenCalled();
  const older = await fixture(false);
  expect((await older.get()).status).toBe(404);
});
