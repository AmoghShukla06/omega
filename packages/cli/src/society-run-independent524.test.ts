/** Independent ruling-524 outcomes. SAME-CALLS: route usage is input/output only; the stop also
 * counts reasoning, or estimates paid calls with missing/zero usage. Neither is vendor-billed spend.
 * A deaf late response and an abandoned stream are recorded separately, never added to the stop.
 * Real fixed/elastic/tree runners are used; only providers are scripted. No live provider calls.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { estimateRequestTokens, modelListPrice, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent, type ModelUsage } from "@omega/core";
import { priceChatTurn } from "./chat/turn-cost.js";
import { societyCommand } from "./society-command.js";
import { declareRouteBilling } from "./providers/resolve-selection.js";
import { createSocietyRunBudget, SocietyRunBudgetSpentError, societyRunBudgetStopText, type SocietyRunBudget, type SocietyRunBudgetStop } from "./society/run-budget.js";

/** What `--json` prints on stdout for a usage error: the message on stderr, without its command prefix. */
const usageJson = (err: string): unknown => ({ deliverable: false, error: err.replace(/^society run: /u, "").trimEnd() });

// Transparent synchronous observation only: constructors and every provider promise/iterator remain real.
const observation = vi.hoisted(() => ({ budget: undefined as unknown, calls: [] as Array<{ usage: unknown; request: unknown }> }));
vi.mock("./society/run-budget.js", async (original) => {
  const real = await original<typeof import("./society/run-budget.js")>();
  return { ...real, createSocietyRunBudget: (...args: Parameters<typeof real.createSocietyRunBudget>) => {
    const budget = real.createSocietyRunBudget(...args); observation.budget = budget; return budget;
  } };
});
vi.mock("./society/usage-counter.js", async (original) => {
  const real = await original<typeof import("./society/usage-counter.js")>();
  return { ...real, createUsageCountingProvider: (inner: ModelProvider, onCall?: import("./society/usage-counter.js").UsageCallObserver,
    beforeCall?: (request: ModelRequest) => void) => real.createUsageCountingProvider(inner, (usage, request) => {
      observation.calls.push({ usage, request }); onCall?.(usage, request);
    }, beforeCall) };
});

type Route = "fixed" | "elastic" | "tree";
type Mode = "generate" | "stream";
type Row = "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8" | "R9";
type Kind = "tokens" | "cost";
interface Call {
  id: number; request: ModelRequest; method: Mode; role?: "A" | "B"; start: number;
  settled?: number; response?: ModelResponse; inputAtSettle?: number;
}
const routes: Route[] = ["fixed", "elastic", "tree"];
const modes: Mode[] = ["generate", "stream"];
const VERTEX = { providerId: "vertex", endpointId: "generate-content", modelId: "gemini-3.5-flash" };
const BASE: ModelUsage = { inputTokens: 100, outputTokens: 50, reasoningTokens: 10 };
const BIG: ModelUsage = { inputTokens: 1_200, outputTokens: 300, reasoningTokens: 450 };
const CACHED: ModelUsage = { inputTokens: 100_000, outputTokens: 2_000, reasoningTokens: 1_000, cacheReadInputTokens: 70_000 };
const A_TEXT = "ALPHA_ACCEPTED_EVIDENCE";
const B_TEXT = "BETA_SEPARATE_EVIDENCE";
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function prompt(request: ModelRequest): string {
  return [request.agent.instructions, ...request.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content))].join("\n");
}
function text(response: ModelResponse): string { return typeof response.content === "string" ? response.content : JSON.stringify(response.content); }
function estimate(call: Call): number {
  // runAgent appends the answer to its mutable messages after admission; do not estimate that later transcript.
  return call.inputAtSettle! + Math.ceil(text(call.response!).length / 4);
}
function tokens(call: Call): number {
  const u = call.response!.usage;
  const total = u?.totalTokens ?? (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0) + (u?.reasoningTokens ?? 0);
  return total > 0 ? total : estimate(call);
}
// Independent arithmetic over the CANONICAL vendor row, not the function under test or a prefix table.
function cost(call: Call): number {
  const u = call.response!.usage!;
  const p = modelListPrice("vertex:gemini-3.5-flash")!;
  return (((u.inputTokens ?? 0) - (u.cacheReadInputTokens ?? 0)) * p.inputPerMillionUsd
    + (u.cacheReadInputTokens ?? 0) * p.cacheReadPerMillionUsd!
    + ((u.outputTokens ?? 0) + (u.reasoningTokens ?? 0)) * p.outputPerMillionUsd) / 1_000_000;
}
function usageOf(calls: Call[]) { return calls.reduce((sum, call) => ({
  inputTokens: sum.inputTokens + (call.response?.usage?.inputTokens ?? 0),
  outputTokens: sum.outputTokens + (call.response?.usage?.outputTokens ?? 0)
}), { inputTokens: 0, outputTokens: 0 }); }
let receipt: unknown;
afterEach(() => {
  if (receipt !== undefined) {
    const dir = path.resolve("../../.omega/spend524/output"); mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, "rows.jsonl"), JSON.stringify(receipt) + "\n");
  }
  receipt = undefined; observation.budget = undefined; observation.calls = [];
});

function fixture(route: Route, mode: Mode, row: Row, kind: Kind, zero = false) {
  let tick = 0, members = 0, stopAt: number | undefined, stop: SocietyRunBudgetStop | undefined;
  let stopValue: SocietyRunBudgetStop | undefined, signalStop: SocietyRunBudgetStop | undefined, bothHeld = false, auxiliaryStarts = 0;
  const calls: Call[] = [], gates = new Map<string, () => void>(), timers: Array<ReturnType<typeof setTimeout>> = [];
  const abandoned: string[] = [];
  const late = deferred<void>();
  const concurrent = ["R4", "R5", "R6", "R8"].includes(row);
  const budget = () => observation.budget as SocietyRunBudget;
  const hold = (role: "A" | "B") => new Promise<void>((resolve) => {
    gates.set(role, resolve);
    if (gates.size === 2) {
      bothHeld = true;
      timers.push(setTimeout(() => {
        if (row === "R5") { gates.get("B")!(); gates.get("A")!(); }
        else {
          gates.get("A")!();
          if (row === "R6" || row === "R8") timers.push(setTimeout(() => gates.get("B")!(), 200));
          else gates.get("B")!();
        }
      }, 0));
    }
    // A malformed fixture fails bothHeld rather than waiting out the real runner's deadline.
    timers.push(setTimeout(resolve, 1_000));
  });
  async function abandonOne() {
    if (row !== "R9" || abandoned.length > 0) return;
    abandoned.push("created");
    const auxiliary: ModelProvider = {
      id: "gemini-3.5-flash", supports: ["text"], route: VERTEX,
      async generate() { throw new Error("abandonment fixture is stream-only"); },
      async *stream() {
        auxiliaryStarts += 1;
        try { yield { kind: "model.stream.delta", content: "unfinished auxiliary stream" } as ModelStreamEvent;
          abandoned.push("completed-unexpectedly");
          yield { kind: "model.stream.completed", response: { content: "unconsumed", usage: BIG } } as ModelStreamEvent;
        } finally { abandoned.push("inner-return"); }
      }
    };
    const iterator = budget().wrap(auxiliary).stream!(calls[0]!.request)[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    expect(budget().stopped()).toBeUndefined();
    await iterator.return?.();
    expect(budget().stopped()).toBeUndefined();
    abandoned.push("abandoned-before-completed");
  }
  const begin = (request: ModelRequest, method: Mode) => {
    const p = prompt(request);
    const member = /Complete subtask|You are one member of a team working in parallel/u.test(p)
      && !/Respond to peer negotiation/u.test(p);
    const role = member ? (++members === 1 ? "A" as const : members === 2 ? "B" as const : undefined) : undefined;
    const call: Call = { id: calls.length + 1, request, method, ...(role ? { role } : {}), start: ++tick };
    calls.push(call);
    request.signal?.addEventListener("abort", () => {
      if (!(request.signal?.reason instanceof SocietyRunBudgetSpentError) || stopAt !== undefined) return;
      stopAt = ++tick; stop = budget().stopped(); stopValue = { ...stop! };
      signalStop = request.signal.reason.stop;
    }, { once: true });
    return call;
  };
  function answer(call: Call): ModelResponse {
    const p = prompt(call.request);
    let content: string;
    if (/Propose the specialist roster/u.test(p)) content = "analyst, critic";
    else if (call.request.agent.id === "society-goal-planner" || /You are the planner for a society of agents/u.test(p)) {
      const owners = [...p.matchAll(/- id=([^ |\n]+)/gu)].map((m) => m[1]!);
      content = JSON.stringify({ mode: "society", rationale: "separate factual analysis and risk review", subtasks: [
        { id: "subtask-1", objective: "Analyse token bucket burst handling", role: "explore", owner: owners[0], dependsOn: [], successCriterion: A_TEXT },
        { id: "subtask-2", objective: "Review sliding window boundary risks", role: "review", owner: owners[1], dependsOn: [], successCriterion: B_TEXT },
        { id: "subtask-3", objective: "Assemble the recommendation", role: "package", owner: owners[0], dependsOn: ["subtask-1", "subtask-2"], successCriterion: A_TEXT }
      ] });
    } else if (/Return the JSON array of independent sub-tasks/u.test(p)) {
      content = JSON.stringify(["Analyse token bucket burst handling", "Review sliding window boundary risks"]);
    } else content = `${call.role === "B" ? B_TEXT : A_TEXT}: prefer a token bucket for bursts; a sliding window gives precise boundaries.`;
    let usage: ModelUsage | undefined = { ...BASE };
    if (call.role === "A" || row === "R7") usage = kind === "cost" ? { ...CACHED } : { ...BIG };
    if (row === "R2") {
      usage = zero ? { inputTokens: 0, outputTokens: 0, totalTokens: 0 } : undefined;
      if (call.role === "A") content += " estimate-only".repeat(10_000);
    }
    return { content, ...(usage !== undefined ? { usage } : {}) };
  }
  async function settle(call: Call, prepared?: ModelResponse) {
    await abandonOne();
    if (concurrent && call.role !== undefined) await hold(call.role);
    const response = prepared ?? answer(call);
    call.inputAtSettle = estimateRequestTokens(call.request.messages, 0, call.request.tools ?? []).inputTokens;
    call.settled = ++tick; call.response = response;
    if (call.role === "B" && ["R6", "R8"].includes(row)) late.resolve();
    return response; // deliberately deaf to abort: physical settlement is not admission/accounting.
  }
  const provider: ModelProvider = { id: "gemini-3.5-flash", supports: ["text"], route: VERTEX,
    generate: async (request) => await settle(begin(request, "generate")),
    ...(mode === "stream" ? { stream: async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const call = begin(request, "stream");
      // runAgent assembles streamed text from deltas, including the elastic decomposer's JSON.
      const prepared = answer(call);
      yield { kind: "model.stream.delta", content: prepared.content } as ModelStreamEvent;
      const response = await settle(call, prepared);
      yield { kind: "model.stream.completed", response } as ModelStreamEvent;
    } } : {})
  };
  return { provider, calls, budget, abandoned,
    bothHeld: () => bothHeld, auxiliaryStarts: () => auxiliaryStarts,
    snapshot: () => ({ stopAt, stop, stopValue, signalStop }),
    late: async () => { await late.promise; await pause(0); },
    clean: () => { for (const timer of timers) clearTimeout(timer); }
  };
}

async function command(route: Route, provider: ModelProvider, flag: string, limit: string) {
  const home = await mkdtemp(path.join(tmpdir(), "omega-independent524-"));
  await mkdir(path.join(home, ".omega"));
  let out = "", err = "";
  try {
    const code = await societyCommand(["run", "--goal", "Compare token bucket burst handling with sliding window boundary risks", "--route", route,
      "--max-agents", "2", "--model", "vertex:gemini-3.5-flash", flag, limit, "--json"], {
      stdout: { write: (chunk: string) => { out += chunk; return true; } },
      stderr: { write: (chunk: string) => { err += chunk; return true; } },
      env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: path.join(home, "brain") },
      resolveModel: async () => ({ ok: true, provider })
    });
    return { code, out, err, report: out ? JSON.parse(out) as { usage: { inputTokens: number; outputTokens: number }; terminatedBy: string; result: string } : undefined };
  } finally { await rm(home, { recursive: true, force: true }); }
}

async function outcome(route: Route, mode: Mode, row: Row, kind: Kind, zero = false) {
  observation.calls = []; observation.budget = undefined;
  const f = fixture(route, mode, row, kind, zero);
  const flag = kind === "tokens" ? "--token-budget" : "--cost-budget-usd";
  const limit = row === "R7" ? (kind === "tokens" ? 1 : 0.000001) : row === "R2" ? 10_000 : kind === "tokens" ? 1_000 : 0.02;
  try {
    const result = await command(route, f.provider, flag, String(limit));
    const atReturn = observation.calls.slice();
    const captured = f.snapshot();
    const stop = f.budget().stopped();
    if (["R6", "R8"].includes(row) && f.bothHeld()) await f.late();
    const eligible = f.calls.filter((c) => c.settled !== undefined && c.settled < (captured.stopAt ?? Infinity)
      && !(c.role === "B" && row !== "R5"));
    const seen = atReturn.map(({ request }) => {
      const req = request as ModelRequest;
      return f.calls.find((c) => c.request.messages === req.messages || c.request.agent === req.agent && prompt(c.request) === prompt(req))?.id ?? -1;
    });
    const expectedUsed = eligible.reduce((sum, c) => sum + (kind === "tokens" ? tokens(c) : cost(c)), 0);
    receipt = { row, route, mode, kind, zero, code: result.code, err: result.err, stop, captured: captured.stopValue,
      expectedUsed, expectedIds: eligible.map((c) => c.id), usageIds: seen, usage: result.report?.usage,
      expectedUsage: usageOf(eligible), bothHeld: f.bothHeld(), abandoned: f.abandoned,
      calls: f.calls.map((c) => ({ id: c.id, method: c.method, role: c.role, start: c.start, settled: c.settled, usage: c.response?.usage,
        estimated: c.response ? estimate(c) : undefined, agent: c.request.agent.id, instructions: c.request.agent.instructions.slice(0, 160) })),
      stopAt: captured.stopAt, lateIds: f.calls.filter((c) => (c.settled ?? 0) > (captured.stopAt ?? Infinity)).map((c) => c.id) };
    expect.soft(result.code, result.err).toBe(3);
    expect.soft(stop).toBeDefined();
    expect.soft(captured.stopAt, "a synchronous physical signal observed STOP").toBeDefined();
    expect.soft(captured.signalStop, "the aborted request receives the same stop snapshot").toBe(captured.stop);
    expect.soft(seen.slice().sort((a, b) => a - b), "SAME-CALLS: every admitted call is counted exactly once by route usage").toEqual(eligible.map((c) => c.id).sort((a, b) => a - b));
    expect.soft(result.report?.usage, "SAME-CALLS: route input/output projection, not total/reasoning or estimates").toEqual(usageOf(eligible));
    expect.soft(stop?.used, "the stop amount equals the independent admitted-call counter at STOP").toBeCloseTo(expectedUsed, 12);
    expect.soft(result.report?.terminatedBy).toBe(societyRunBudgetStopText({ flag, used: expectedUsed, limit }));
    expect.soft(f.calls.filter((c) => c.start > (captured.stopAt ?? Infinity)), "no new physical call starts after STOP").toEqual([]);
    expect.soft(f.budget().stopped(), "snapshot identity survives route return and deaf settlements").toBe(captured.stop);
    expect.soft(f.budget().stopped()).toEqual(captured.stopValue);
    if (row !== "R7") {
      expect.soft(f.calls.some((c) => c.role === "A"), "the spending member actually ran").toBe(true);
      if (mode === "stream") expect.soft(f.calls.some((c) => c.role === "A" && c.method === "stream")).toBe(true);
    }
    if (["R4", "R5", "R6", "R8"].includes(row)) {
      expect.soft(f.bothHeld(), "two independent real-route member calls were concurrently held").toBe(true);
      const b = f.calls.find((c) => c.role === "B");
      expect.soft(seen.includes(b?.id ?? -1), "B is admitted only in the B-then-A order").toBe(row === "R5");
      if (row === "R5") expect.soft(eligible.filter((c) => c.role).sort((a, b) => a.settled! - b.settled!).map((c) => c.role)).toEqual(["B", "A"]);
      else expect.soft(result.out).not.toContain(B_TEXT);
    }
    if (row === "R2") expect.soft(result.report?.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    if (row === "R3") expect.soft(modelListPrice("vertex:gemini-3.5-flash")).toMatchObject({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 });
    if (["R6", "R8"].includes(row)) {
      expect.soft(f.calls.find((c) => c.role === "B")?.settled).toBeGreaterThan(captured.stopAt!);
      expect.soft(observation.calls, "late settlement does not enter route usage").toEqual(atReturn);
    }
    if (row === "R7") {
      expect.soft(f.calls.filter((c) => c.role !== undefined), "no member model was dispatched after planning spent the budget").toEqual([]);
      expect.soft(f.budget().blockReason()).toBe(result.report?.terminatedBy);
      // A new wrapper shares the already-spent budget. Stream creation is lazy, iteration must refuse.
      let newStarts = 0;
      const inner: ModelProvider = { id: "probe", supports: ["text"], async generate() { newStarts++; return { content: "forbidden" }; },
        stream() { newStarts++; return (async function* () { yield { kind: "model.stream.delta", content: "forbidden" } as ModelStreamEvent; })(); } };
      const wrapped = f.budget().wrap(inner);
      const request = f.calls[0]!.request;
      await expect(wrapped.generate(request)).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
      await expect(wrapped.stream!(request)[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(SocietyRunBudgetSpentError);
      expect(newStarts).toBe(0);
    }
    if (row === "R9") {
      expect(f.auxiliaryStarts()).toBe(1);
      expect(f.abandoned).toEqual(["created", "inner-return", "abandoned-before-completed"]);
      // Explicit disclosure: the abandoned physical stream has no completed event, so neither counter includes it.
    }
  } finally { f.clean(); }
}

// The elastic members' tool runtime is imported on the first elastic run: load it once, outside any test's time limit.
beforeAll(() => import("./society/member-copies-runtime.js"), 120_000);

describe("independent ruling 524 R1-R9 outcomes", () => {
  for (const route of routes) for (const mode of modes) {
    it(`R1 ${route} ${mode}: SAME-CALLS reasoning versus input/output`, () => outcome(route, mode, "R1", "tokens"), 15_000);
    for (const zero of [false, true]) it(`R2 ${route} ${mode} ${zero ? "zero" : "missing"}: estimated stop, zero reported usage`, () => outcome(route, mode, "R2", "tokens", zero), 15_000);
    it(`R3 ${route} ${mode}: cached/reasoning cost from the canonical Vertex row`, () => outcome(route, mode, "R3", "cost"), 15_000);
    for (const kind of ["tokens", "cost"] as const) {
      it(`R4 ${route} ${mode} ${kind}: A then B, only A admitted`, () => outcome(route, mode, "R4", kind), 15_000);
      it(`R5 ${route} ${mode} ${kind}: B then A, both admitted exactly once`, () => outcome(route, mode, "R5", kind), 15_000);
    }
    it(`R6 ${route} ${mode}: deaf B settles 200ms after STOP, distinct from snapshot`, () => outcome(route, mode, "R6", "tokens"), 15_000);
    it(`R7 ${route} ${mode}: no new physical model call after STOP`, () => outcome(route, mode, "R7", "tokens"), 15_000);
    it(`R8 ${route} ${mode}: cost snapshot identity and value after deaf settlement`, () => outcome(route, mode, "R8", "cost"), 15_000);
    it(`R9 ${route} ${mode}: abandoned side stream has no completed event and is in neither counter`, () => outcome(route, mode, "R9", "tokens"), 15_000);
  }
  for (const mode of modes) it(`R7 unit ${mode}: a stream created BEFORE STOP but iterated AFTER is refused before inner.stream`, async () => {
    const budget = createSocietyRunBudget({ tokens: 1 }, "gemini-3.5-flash");
    let starts = 0;
    const request = { agent: { id: "probe", name: "probe", instructions: "", model: "fixture", tools: [] }, messages: [{ role: "user", content: "probe" }], tools: [], modalities: ["text"] } as ModelRequest;
    const inner: ModelProvider = { id: "gemini-3.5-flash", supports: ["text"], route: VERTEX,
      async generate() { starts++; return { content: "spent", usage: BIG }; },
      stream() { starts++; return (async function* () { yield { kind: "model.stream.completed", response: { content: "spent", usage: BIG } } as ModelStreamEvent; })(); } };
    const wrapped = budget.wrap(inner);
    const precreated = wrapped.stream!(request);
    expect(starts).toBe(0);
    if (mode === "generate") await wrapped.generate(request);
    else for await (const _event of wrapped.stream!(request)) { /* consume spending call */ }
    const snapshot = budget.stopped();
    expect(snapshot).toEqual({ flag: "--token-budget", used: 1950, limit: 1 });
    await expect(precreated[Symbol.asyncIterator]().next()).rejects.toMatchObject({ stop: snapshot });
    expect(starts).toBe(1);
    expect(budget.stopped()).toBe(snapshot);
  });
  for (const route of routes) for (const mode of modes) for (const billing of ["plan", "gateway"] as const) {
    it(`REFUSAL ${route} ${mode} ${billing}: exit 2, canonical reason, zero calls`, async () => {
      let starts = 0;
      const identity = { providerId: "openai", endpointId: "chat-completions", modelId: "gpt-4o" };
      declareRouteBilling(identity, billing);
      const provider: ModelProvider = { id: "gpt-4o", supports: ["text"], route: identity,
        async generate() { starts++; throw new Error("refusal reached provider"); },
        ...(mode === "stream" ? { stream: async function* () { starts++; throw new Error("refusal reached stream"); } } : {}) };
      const reason = priceChatTurn({ providerId: provider.id, usage: { inputTokens: 1, outputTokens: 1 }, model: "gpt-4o", route: identity })?.unpricedReason;
      expect(reason).toBeTruthy();
      const result = await command(route, provider, "--cost-budget-usd", "0.01");
      receipt = { row: "REFUSAL", route, mode, billing, code: result.code, reason, starts, err: result.err };
      expect(result.code).toBe(2); expect(JSON.parse(result.out)).toEqual(usageJson(result.err)); expect(starts).toBe(0);
      expect(result.err).toContain(`has none (${reason})`);
    });
  }
});
