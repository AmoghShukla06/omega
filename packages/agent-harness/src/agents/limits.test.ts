import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalSandbox } from "@omega/core";
import { scriptedModel, functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { createAgentWorkspace } from "./workspace.js";
import { applicationApprovals } from "./approvals.js";
import type { ToolApprovalRequest, OmegaPreActionAuthorizationInput } from "@omega/core";
const dirs: string[] = [];
async function fixture() { const dir = await mkdtemp(path.join(tmpdir(), "omega-agents-limits-")); dirs.push(dir); await writeFile(path.join(dir, "input.txt"), "original"); return dir; }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

/** A run deadline for tests that decide when it passes. No other timer in those tests has this length. */
const RUN_DEADLINE_MS = 61_007;
/**
 * Returns a function that fires the run's own deadline timer, so a test can pass the deadline exactly when the run has
 * reached the model or an approval. A short real deadline can pass before that on a slow machine, and the test then waits for a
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

it.each([false, true])("enforces hard model cap including finalization (stream=%s)", async (stream) => {
  const provider = functionModel({ stream, respond: (_req, { call }) => ({ toolCalls: [{ id: String(call), name: "file_read", arguments: { path: "input.txt" } }] }) });
  const handle = await createOmegaAgent({ provider, workspaceRoot: await fixture(), maxModelCalls: 2, maxTurns: 1 });
  const result = await handle.run("read forever");
  expect(result.status).toBe("budget_exhausted"); expect(provider.calls).toBe(2);
  expect(result.modelCalls).toBe(2); expect(result.toolsUsed).toEqual(["file_read"]);
  expect(provider.requests[1]?.toolChoice).toBe("none"); await handle.close();
});
it("an unresponsive explicitly supplied trace sink cannot defeat the run deadline", async () => {
  let entered!: () => void; const sinkEntered = new Promise<void>((resolve) => { entered = resolve; });
  const provider = scriptedModel({ turns: ["never"] });
  // The sink signals its first record() call and then hangs, so the deadline must fire while the run is blocked on it.
  const handle = await createOmegaAgent({ provider, workspaceRoot: await fixture(), maxDurationMs: 1000, trace: { record: () => { entered(); return new Promise(() => undefined); } } });
  const running = handle.run("wait"); await sinkEntered;
  const result = await running; expect(result.status).toBe("timed_out");
  expect(provider.calls).toBe(0); expect(result.traceEvents.length).toBeGreaterThan(0); await handle.close();
});
it("turn cap permits only one tool-bearing turn then a bounded final answer", async () => {
  const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "a", name: "file_read", arguments: { path: "input.txt" } }] }, (req) => { expect(req.toolChoice).toBe("none"); return "done"; }] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: await fixture(), maxTurns: 1 });
  expect((await handle.run("read")).status).toBe("completed"); expect(provider.calls).toBe(2); await handle.close();
});
it.each([0, 2])("reserves hard tool caps atomically before concurrent dispatch (cap=%s)", async (maxToolCalls) => {
  const provider = scriptedModel({ turns: [{ toolCalls: [0, 1, 2].map((i) => ({ id: String(i), name: "file_read", arguments: { path: "input.txt" } })) }, "should not be reached"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: await fixture(), maxToolCalls, toolConcurrency: 3 });
  const result = await handle.run("three reads"); expect(result.status).toBe("budget_exhausted");
  expect(provider.calls).toBe(1); expect(result.toolsUsed).toEqual([]);
  expect(result.traceEvents.some((e) => e.kind === "tool.started")).toBe(false); await handle.close();
});
it("propagates pre-abort without calling the provider", async () => {
  const provider = scriptedModel({ turns: ["never"] }); const handle = await createOmegaAgent({ provider, workspaceRoot: await fixture() });
  const result = await handle.run({ task: "go", signal: AbortSignal.abort(new Error("pre-abort")) });
  expect(result.status).toBe("canceled"); expect(provider.calls).toBe(0); await handle.close();
});
it.each(["abort", "deadline", "close"] as const)("cancels in-flight provider and forwards signal (%s)", async (mode) => {
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; }); let providerSignal: AbortSignal | undefined;
  const provider = functionModel({ respond: (request) => { providerSignal = request.signal; entered(); return new Promise(() => undefined); } });
  const passDeadline = controlRunDeadline();
  const handle = await createOmegaAgent({ provider, workspaceRoot: await fixture(), maxDurationMs: RUN_DEADLINE_MS });
  const stop = new AbortController(); const running = handle.run({ task: "wait", signal: stop.signal }); await started;
  if (mode === "abort") stop.abort(new Error("canceled by test")); if (mode === "close") await handle.close(); if (mode === "deadline") passDeadline();
  const result = await running; expect(result.status).toBe(mode === "deadline" ? "timed_out" : "canceled");
  expect(providerSignal?.aborted).toBe(true); expect(provider.calls).toBe(1); await handle.close();
}, 20_000);
it("a late approval cannot mutate after deadline; concurrent runs are refused", async () => {
  const root = await fixture(); let allow!: (value: boolean) => void; let entered!: () => void;
  const asked = new Promise<void>((resolve) => { entered = resolve; });
  const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "w", name: "file_write", arguments: { path: "input.txt", content: "bad" } }] }, "never"] });
  const passDeadline = controlRunDeadline();
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxDurationMs: RUN_DEADLINE_MS, approval: () => { entered(); return new Promise((resolve) => { allow = resolve; }); } });
  const running = handle.run("write"); await asked;
  await expect(handle.run("other")).rejects.toThrow(/active/);
  passDeadline(); expect((await running).status).toBe("timed_out"); allow(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await readFile(path.join(root, "input.txt"), "utf8")).toBe("original"); expect(provider.calls).toBe(1); await handle.close();
});
it("breaking the event consumer cancels before a pending write can execute", async () => {
  const root = await fixture(); const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "w", name: "file_write", arguments: { path: "new.txt", content: "bad" } }] }, "done"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => new Promise(() => undefined) });
  for await (const event of handle.stream("write")) { if (event.type === "approval") break; }
  expect(await readdir(root)).toEqual([".omega", "input.txt"]); await handle.close();
});
it("return cancels even while next waits on a silent provider", async () => {
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; }); let signal: AbortSignal | undefined;
  const provider = functionModel({ respond: (request) => { signal = request.signal; entered(); return new Promise(() => undefined); } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: await fixture(), maxDurationMs: 1000 });
  const iterator = handle.stream("wait")[Symbol.asyncIterator]();
  await iterator.next(); await started;
  // Drain the synthetic model.started event, then park another next with no response.
  await iterator.next(); const waiting = iterator.next();
  await iterator.return?.(); await waiting;
  expect(signal?.aborted).toBe(true); await handle.close();
});
it("approvals authorize only the exact requested call, not a broad name allowlist", async () => {
  const root = await fixture(); const stop = new AbortController();
  const gates = applicationApprovals({ signal: stop.signal, sessionId: "test", emit: () => undefined, approval: (request) => { request.arguments.path = "changed.txt"; return true; } });
  const request = { id: "approval", callId: "call", toolName: "file_write", arguments: { path: "input.txt", content: "requested" }, reason: "write" } as ToolApprovalRequest;
  expect((await gates.approveTool(request, {} as never)).approved).toBe(true);
  const changed = { toolName: "file_write", toolCallId: "call", arguments: { path: "changed.txt", content: "requested" }, context: {} } as OmegaPreActionAuthorizationInput;
  expect((await gates.preActionAuthorizer.authorize(changed)).allowed).toBe(false);
  expect((await gates.preActionAuthorizer.authorize({ ...changed, toolName: "new_allowlisted_tool" })).allowed).toBe(false);
  expect(await readFile(path.join(root, "input.txt"), "utf8")).toBe("original");
});
it("a tool timeout during a real read prevents its late edit from writing", async () => {
  const root = await fixture(); const original = LocalSandbox.prototype.readFileBytes;
  let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(LocalSandbox.prototype, "readFileBytes").mockImplementation(async function (file, max) {
    const result = await original.call(this, file, max); await held; return result;
  });
  const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "edit", name: "workspace_edit", arguments: { path: "input.txt", oldText: "original", newText: "bad" } }] }, "Timed out, no edit."] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, toolTimeoutMs: 20, approval: () => true });
  const result = await handle.run("edit");
  expect(result.traceEvents.some((e) => e.kind === "tool.finished" && JSON.stringify(e).includes("timed out"))).toBe(true);
  release(); await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await readFile(path.join(root, "input.txt"), "utf8")).toBe("original"); await handle.close();
});
it("the file-only sandbox never launches a process, and canceled writes leave no mutation", async () => {
  const root = await fixture(); const stop = new AbortController(); const sandbox = createAgentWorkspace(root, stop.signal);
  await expect(sandbox.run({ command: process.execPath, args: ["-e", "throw 1"] })).rejects.toThrow(/Shell execution is unavailable/);
  stop.abort(new Error("tool timeout")); await expect(sandbox.writeFile("new/sub/file", "bad")).rejects.toThrow(/timeout/);
  expect(await readdir(root)).toEqual(["input.txt"]);
});
