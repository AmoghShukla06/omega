import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { ModelResponse } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import { observeOmegaAgent, type OmegaAgentObservation } from "./observe.js";
import type { OmegaAgentEvent } from "./types.js";

const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

/** A run deadline for tests that decide when it passes. No other timer in those tests has this length. */
const RUN_DEADLINE_MS = 61_007;
/**
 * Returns a function that fires the run's own deadline timer, so a test can pass the deadline exactly when the run has
 * reached the model. A short real deadline can pass before that on a slow machine, and the test then waits for a
 * call that never comes. Every timer stays real. afterEach removes the spy.
 */
function controlRunDeadline(): () => void {
  const realSetTimeout = globalThis.setTimeout;
  const deadlines: Array<() => void> = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === RUN_DEADLINE_MS) deadlines.push(() => callback(...args));
    return realSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  return () => { expect(deadlines).toHaveLength(1); deadlines[0]?.(); };
}
async function promptly<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Cancellation did not settle within 500ms")), 500);
    })]);
  } finally { clearTimeout(timer); }
}

for (const stream of [false, true]) for (const api of ["run", "stream"] as const) {
  it.each(["abort", "deadline", "close"] as const)(`settles ${api} before held provider settles (stream=${stream}, %s)`, async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-cancel-regression-")); dirs.push(root);
    let entered!: () => void;
    const began = new Promise<void>((resolve) => { entered = resolve; });
    let providerSignal: AbortSignal | undefined;
    const provider = functionModel({ stream, respond: (request) => {
      providerSignal = request.signal; entered(); return new Promise(() => undefined);
    } });
    const passDeadline = controlRunDeadline();
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", maxDurationMs: RUN_DEADLINE_MS });
    const stop = new AbortController();
    const events: OmegaAgentEvent[] = [];
    const input = { task: "Wait without completing", signal: stop.signal };
    const running = api === "run" ? handle.run(input) : (async () => {
      for await (const event of handle.stream(input)) events.push(event);
      const finish = events.at(-1);
      if (finish?.type !== "finish") throw new Error("Missing terminal event");
      return finish.result;
    })();
    await promptly(began);
    if (mode === "abort") stop.abort(new Error("stop"));
    if (mode === "deadline") passDeadline();
    const closing = mode === "close" ? handle.close() : Promise.resolve();
    try {
      const [result] = await promptly(Promise.all([running, closing]));
      expect(result.status).toBe(mode === "deadline" ? "timed_out" : "canceled");
      expect(providerSignal?.aborted).toBe(true);
      expect(provider.calls).toBe(1);
      expect(await readdir(root)).toEqual([]);
    } finally { await promptly(handle.close()); }
  });
}

it.each(["held", "late-rejection", "late-tools"] as const)("stream return cancels pending next and observes %s", async (settlement) => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-return-regression-")); dirs.push(root);
  let entered!: () => void, resolve!: (value: ModelResponse) => void, reject!: (error: Error) => void;
  const began = new Promise<void>((done) => { entered = done; });
  const held = new Promise<ModelResponse>((yes, no) => { resolve = yes; reject = no; });
  let signal: AbortSignal | undefined;
  const provider = functionModel({ stream: true, respond: (request) => { signal = request.signal; entered(); return held; } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", approval: () => true, maxDurationMs: 5000 });
  const iterator = handle.stream("Wait")[Symbol.asyncIterator]();
  await iterator.next(); await promptly(began);
  await iterator.next(); const waiting = iterator.next();
  await promptly(Promise.all([waiting, iterator.return!()]));
  expect(signal?.aborted).toBe(true);
  if (settlement === "late-rejection") reject(new Error("late provider rejection"));
  if (settlement === "late-tools") resolve({ content: "late", toolCalls: [{ id: "late", name: "file_write", arguments: { path: "never.txt", content: "bad" } }] });
  await new Promise((done) => setTimeout(done, 20));
  expect(await readdir(root)).toEqual([]);
  expect(await iterator.next()).toMatchObject({ done: true });
  await promptly(handle.close());
});

it.each(["held", "late-rejection", "late-tools"] as const)("observation return cancels pending next and observes %s", async (settlement) => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-observation-return-")); dirs.push(root);
  let entered!: () => void, resolve!: (value: ModelResponse) => void, reject!: (error: Error) => void;
  const began = new Promise<void>((done) => { entered = done; });
  const held = new Promise<ModelResponse>((yes, no) => { resolve = yes; reject = no; });
  let signal: AbortSignal | undefined;
  let calls = 0;
  const provider = functionModel({ stream: true, respond: (request) => {
    if (++calls > 1) return "Ready again";
    signal = request.signal; entered(); return held;
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", approval: () => true, maxDurationMs: 5000 });
  const iterator = observeOmegaAgent(handle, "Wait");
  try {
    expect(await promptly(iterator.next())).toMatchObject({ done: false, value: { kind: "run.started" } });
    await promptly(began);
    expect(await promptly(iterator.next())).toMatchObject({ done: false, value: { kind: "model" } });
    const waiting = iterator.next();
    const [pending, returned] = await promptly(Promise.all([waiting, iterator.return(undefined)]));
    expect(pending.done).toBe(true);
    expect(returned.done).toBe(true);
    expect(signal?.aborted).toBe(true);
    if (settlement === "late-rejection") reject(new Error("late provider rejection"));
    if (settlement === "late-tools") resolve({ content: "late", toolCalls: [{ id: "late", name: "file_write", arguments: { path: "never.txt", content: "bad" } }] });
    await new Promise((done) => setTimeout(done, 20));
    expect(await readdir(root)).toEqual([]);
    expect(await promptly(iterator.next())).toMatchObject({ done: true });
    expect(await promptly(handle.run("Run after cancellation"))).toMatchObject({ status: "completed", output: "Ready again" });
    expect(provider.calls).toBe(2);
  } finally { await promptly(handle.close()); }
});

it.each(["return", "abort"] as const)("observation cancellation control: %s", async (mode) => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-observation-control-")); dirs.push(root);
  let entered!: () => void;
  const began = new Promise<void>((done) => { entered = done; });
  let signal: AbortSignal | undefined;
  const provider = functionModel({ stream: true, respond: (request) => {
    signal = request.signal; entered(); return new Promise(() => undefined);
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", maxDurationMs: 5000 });
  const stop = new AbortController();
  const iterator = observeOmegaAgent(handle, { task: "Wait", signal: stop.signal });
  try {
    await promptly(iterator.next()); await promptly(began);
    await promptly(iterator.next());
    if (mode === "return") {
      // No next() is pending: even the original generator can close at a yield.
      expect(await promptly(iterator.return(undefined))).toMatchObject({ done: true });
    } else {
      const waiting = iterator.next();
      stop.abort(new Error("explicit input cancellation"));
      const observations: OmegaAgentObservation[] = [];
      let result = await promptly(waiting);
      while (!result.done) { observations.push(result.value); result = await promptly(iterator.next()); }
      expect(observations.at(-1)).toMatchObject({ kind: "run.finished", data: { status: "canceled" } });
    }
    expect(signal?.aborted).toBe(true);
    expect(await promptly(iterator.next())).toMatchObject({ done: true });
    expect(await readdir(root)).toEqual([]);
  } finally { await promptly(handle.close()); }
});
