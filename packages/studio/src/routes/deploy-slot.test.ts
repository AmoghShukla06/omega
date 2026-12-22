// Candidate-only module: M2 has a collection/import failure here, NOT named RED evidence.
// The existing-server deploy.test.ts supplies named HTTP absence evidence independently.
import { describe, expect, it, vi } from "vitest";
import { createStudioDeploy } from "./deploy.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); }

describe("server-local deployment snapshot custody", () => {
  it("sets busy synchronously, copies every snapshot and only invokes after acceptance", async () => {
    const finish = deferred<number>();
    const run = vi.fn(() => finish.promise);
    const slot = createStudioDeploy(run);
    const accepted = slot.start();
    expect(run).not.toHaveBeenCalled();
    expect(() => slot.start()).toThrow("already running");
    await settle();
    expect(run).toHaveBeenCalledOnce();
    (accepted.logs as string[]).push("caller mutation");
    expect(slot.read().logs).toEqual([]);
    finish.resolve(0); await settle();
    expect(accepted.state).toBe("running");
    expect(slot.read().state).toBe("succeeded");
  });

  it("closing refuses new starts and ignores late events and completion, without claiming cancellation", async () => {
    const finish = deferred<number>();
    let emit!: Parameters<NonNullable<Parameters<typeof createStudioDeploy>[0]>>[0];
    const slot = createStudioDeploy((callback) => { emit = callback; return finish.promise; });
    slot.start(); await settle();
    const before = slot.read();
    slot.close();
    emit({ phase: "health" }); emit({ url: "http://127.0.0.1:4231" });
    finish.resolve(0); await settle();
    expect(slot.read()).toEqual(before);
    expect(() => slot.start()).toThrow("unavailable");
  });

  it("an old attempt's callback cannot change a later explicit retry", async () => {
    const pending = deferred<number>();
    let oldEmit!: Parameters<NonNullable<Parameters<typeof createStudioDeploy>[0]>>[0];
    const run = vi.fn<NonNullable<Parameters<typeof createStudioDeploy>[0]>>()
      .mockImplementationOnce(async (emit) => { oldEmit = emit; return 1; })
      .mockImplementationOnce(() => pending.promise);
    const slot = createStudioDeploy(run);
    slot.start(); await settle();
    expect(slot.read().state).toBe("failed");
    slot.start(); await settle();
    const before = slot.read();
    oldEmit({ phase: "health" }); oldEmit({ url: "http://127.0.0.1:4999" });
    expect(slot.read()).toEqual(before);
    pending.resolve(0); await settle();
    expect(slot.read()).toMatchObject({ attempt: 2, state: "succeeded", url: null });
  });

  it("rejects unavailable slots without invoking anything", () => {
    const slot = createStudioDeploy();
    expect(slot.read().state).toBe("idle");
    expect(() => slot.start()).toThrow("unavailable");
  });

  it("keeps only fixed phase text, never raw strings, result fields or failure bytes", async () => {
    const slot = createStudioDeploy(async (emit) => {
      for (let index = 0; index < 450; index++) emit({ phase: index % 2 ? "building" : "health" });
      emit({ phase: "toString" } as never);
      emit({ phase: "constructor" } as never);
      emit({ phase: "synthetic-private /unit-private/key" } as never);
      emit({ url: "http://127.0.0.1:4231/?synthetic-private" });
      throw new Error("synthetic-private /unit-private/key");
    });
    slot.start(); await settle();
    const value = slot.read();
    expect(value).toMatchObject({ state: "failed", url: null });
    expect(value.logs).toHaveLength(200);
    expect(new Set(value.logs)).toEqual(new Set(["Building image", "Checking health"]));
    expect(JSON.stringify(value)).not.toMatch(/synthetic-private|unit-private|constructor|toString/);
  });

  it.each(["javascript:alert(1)", "data:text/plain,synthetic", "/relative", "http://foreign.invalid/", "http://localhost/",
    "http://127.0.0.1:4231/private-path", "http://synthetic@127.0.0.1:4231/", "http://127.0.0.1:4231/?token=synthetic",
    "http://127.0.0.1:4231/#synthetic", "http://127.0.0.1:4231/?", "http://127.0.0.1:4231/#", "http://127.1:4231/",
    "http://127.0.0.1:4231/\n", "http://127.0.0.1:99999/"])("rejects unsafe structured result %s without failing an otherwise successful deploy", async (url) => {
    const slot = createStudioDeploy(async (emit) => { emit({ url }); return 0; });
    slot.start(); await settle();
    expect(slot.read()).toMatchObject({ state: "succeeded", url: null });
  });

  it.each(["throw", "reject", "nonzero"])("settles %s safely and clears the previous success address on explicit retry", async (failure) => {
    const run = vi.fn<NonNullable<Parameters<typeof createStudioDeploy>[0]>>()
      .mockImplementationOnce(async (emit) => { emit({ url: "http://127.0.0.1:4231" }); return 0; });
    if (failure === "throw") run.mockImplementationOnce(() => { throw new Error("synthetic-private"); });
    else run.mockImplementationOnce(async () => { if (failure === "reject") throw new Error("synthetic-private"); return 1; });
    const slot = createStudioDeploy(run);
    slot.start(); await settle();
    expect(slot.read().url).toBe("http://127.0.0.1:4231");
    const retry = slot.start();
    expect(retry).toMatchObject({ attempt: 2, state: "running", url: null });
    await settle();
    expect(slot.read()).toMatchObject({ attempt: 2, state: "failed", url: null });
    expect(JSON.stringify(slot.read())).not.toContain("synthetic-private");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each(["http://127.0.0.1:4231", "https://127.0.0.1:4231/", "http://[::1]:4231/"])
  ("publishes the bare literal-loopback result only after exit zero: %s", async (url) => {
    const pending = deferred<number>();
    const slot = createStudioDeploy((emit) => { emit({ url }); return pending.promise; });
    slot.start(); await settle();
    expect(slot.read().url).toBeNull();
    pending.resolve(0); await settle();
    expect(slot.read()).toMatchObject({ state: "succeeded", url });
  });
});

// The existing module collects at the row51 base; these assert the added custody behavior.
it("clears private token custody on close and ignores prior attempt callbacks", async () => {
  let previous!: (event: { accessToken: string }) => void;
  const pending = deferred<number>();
  const run = vi.fn().mockImplementationOnce(async (emit) => { previous = emit; emit({ accessToken: "row51-synthetic-access" }); return 0; })
    .mockImplementationOnce(() => pending.promise);
  const slot = createStudioDeploy(run) as ReturnType<typeof createStudioDeploy> & { token(attempt: string, attemptId: string): string };
  slot.start(); await settle();
  expect(typeof slot.token).toBe("function");
  expect(slot.token("1", slot.read().attemptId!)).toBe("row51-synthetic-access");
  slot.start(); await settle(); previous({ accessToken: "row51-stale-access" });
  expect(() => slot.token("1", slot.read().attemptId!)).toThrow();
  pending.resolve(0); await settle();
  expect(() => slot.token("2", slot.read().attemptId!)).toThrow();
  slot.close(); expect(() => slot.token("2", slot.read().attemptId!)).toThrow();
});

it("generates a fresh opaque identity for each slot and each attempt independently of the display counter", async () => {
  const run = async (emit: (event: { accessToken: string }) => void) => { emit({ accessToken: "row51-synthetic-access" }); return 0; };
  const first = createStudioDeploy(run), second = createStudioDeploy(run);
  first.start(); second.start(); await settle();
  const a = first.read(), b = second.read();
  expect(a.attempt).toBe(b.attempt);
  expect(a.attemptId).toMatch(/^[0-9a-f-]{36}$/);
  expect(b.attemptId).toMatch(/^[0-9a-f-]{36}$/);
  expect(a.attemptId).not.toBe(b.attemptId);
  expect(() => second.token(String(b.attempt), a.attemptId!)).toThrow("unavailable");
  expect(second.token(String(b.attempt), b.attemptId!)).toBe("row51-synthetic-access");
  first.start(); await settle();
  expect(first.read().attemptId).not.toBe(a.attemptId);
  expect(() => first.token(String(first.read().attempt), a.attemptId!)).toThrow("unavailable");
});

it("surfaces a validated dependency refusal cause on failed snapshots while rejecting raw or hostile refusal inputs", async () => {
  const slot = createStudioDeploy(async (emit) => {
    emit({ refusal: { reason: "local_path_dependency", dependency: "local-lib" } });
    return 1;
  });
  slot.start(); await settle();
  const failed = slot.read();
  expect(failed.state).toBe("failed");
  expect(failed.failureReason).toContain("local-lib");
  expect(failed.failureReason).toMatch(/publish local-lib to a reachable registry/i);

  const hostile = createStudioDeploy(async (emit) => {
    emit({ refusal: { reason: "constructor" as never, dependency: "synthetic-private /unit-private/key" } });
    emit({ refusal: { reason: "local_path_dependency", dependency: "/etc/passwd synthetic-private" } });
    return 1;
  });
  hostile.start(); await settle();
  const hostileSnap = hostile.read();
  expect(hostileSnap.state).toBe("failed");
  expect(hostileSnap.failureReason).toMatch(/reachable registry/i);
  expect(JSON.stringify(hostileSnap)).not.toMatch(/synthetic-private|unit-private|etc\/passwd|constructor/);
});
