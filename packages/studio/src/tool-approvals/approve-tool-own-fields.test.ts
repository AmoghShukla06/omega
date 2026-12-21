// No-proto-reads: Studio's approveTool asks with the request's OWN risk and annotations.
// A request whose risk or annotations are only inherited, as from a polluted prototype, asks with none.
import { expect, it } from "vitest";
import type { RuntimeContext, ToolApprovalPolicy } from "@omega/core";
import { runInStudioAttempt, studioApproveTool, takeToolCallApproval, type StudioToolAnswer } from "./attempt-scope.js";
import { toolAnswer } from "./decide.js";

const context: RuntimeContext = {
  runId: "r", traceId: "t", sessionId: "s",
  agent: { id: "a", name: "Agent", model: "unused", instructions: "Unused", tools: [] }
};
const request = { id: "a1", toolName: "write_file", callId: "c1", arguments: {}, reason: "why" };
const answerInAttempt = (answer: StudioToolAnswer) => runInStudioAttempt({ askTool: async () => answer }, () => undefined, async () => {
  const decision = await studioApproveTool(request as never, context);
  const approval = takeToolCallApproval(request.callId);
  const consumed = takeToolCallApproval(request.callId);
  return { decision, approval, consumed };
});

it("asks with the request's own risk and annotations only", async () => {
  const asks: unknown[] = [];
  const calls = { askTool: async (ask: unknown) => { asks.push(ask); return { approved: false, reason: "no" }; } };
  const inherited = Object.create({ risk: "high", annotations: { destructive: true } });
  const request = Object.assign(inherited, { id: "a1", toolName: "write_file", callId: "c1", arguments: {}, reason: "why" });
  await runInStudioAttempt(calls as never, () => undefined, () => studioApproveTool(request as never, context));
  const own = { id: "a2", toolName: "write_file", callId: "c2", arguments: {}, reason: "why", risk: "high", annotations: Object.create({ destructive: true }) };
  await runInStudioAttempt(calls as never, () => undefined, () => studioApproveTool(own as never, context));
  expect(asks).toMatchObject([{ risk: null, tag: null }, { risk: "high", tag: null }]);
});

it.each([true, false])("does not attribute an answer (%s) using inherited reason/reviewerId getters", async (approved) => {
  let reads = 0;
  const answer = Object.assign(Object.create({
    get reason(): string { reads += 1; throw new Error("inherited reason"); },
    get reviewerId(): string { reads += 1; throw new Error("inherited reviewer"); }
  }), { approved }) as StudioToolAnswer;
  const result = await answerInAttempt(answer);
  expect(result).toStrictEqual({ decision: { approved }, approval: undefined, consumed: undefined });
  expect(reads).toBe(0);
});

it.each([true, false])("captures own answer getters once for the decision (%s) and any approval receipt", async (approved) => {
  let reasons = 0;
  let reviewers = 0;
  const result = await answerInAttempt({
    approved,
    get reason() { reasons += 1; return `reason-${reasons}`; },
    get reviewerId() { reviewers += 1; return `reviewer-${reviewers}`; },
    arguments: { edited: true }
  });
  expect(result).toStrictEqual({
    decision: { approved, reason: "reason-1", reviewerId: "reviewer-1", arguments: { edited: true } },
    approval: approved ? { reason: "reason-1", reviewerId: "reviewer-1" } : undefined,
    consumed: undefined
  });
  expect([reasons, reviewers]).toEqual([1, 1]);
});

it("keeps own empty and undefined metadata semantics without falling back to a prototype", async () => {
  expect(await answerInAttempt({ approved: true, reason: "", reviewerId: "local" })).toStrictEqual({
    decision: { approved: true, reason: "", reviewerId: "local" },
    approval: { reason: "", reviewerId: "local" }, consumed: undefined
  });
  expect(await answerInAttempt({ approved: true, reason: "checked", reviewerId: "" })).toStrictEqual({
    decision: { approved: true, reason: "checked", reviewerId: "" }, approval: undefined, consumed: undefined
  });
  const shadowed = Object.create({ reason: "inherited", reviewerId: "inherited" }, {
    approved: { value: true }, reason: { value: undefined }, reviewerId: { value: undefined }
  }) as StudioToolAnswer;
  expect(await answerInAttempt(shadowed)).toStrictEqual({ decision: { approved: true }, approval: undefined, consumed: undefined });
});

it("does not add prototype provenance to a no-reason human approval or a deserialized nobody refusal", async () => {
  const human = toolAnswer({ input: {} }, { decision: "approve" }, "local");
  const nobody = JSON.parse('{"approved":false,"reason":"Nobody can approve tool calls in this run."}') as StudioToolAnswer;
  expect(Object.hasOwn(human, "reason")).toBe(false);
  expect(Object.hasOwn(nobody, "reviewerId")).toBe(false);
  const saved = ["reason", "reviewerId"].map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
  const results: Awaited<ReturnType<typeof answerInAttempt>>[] = [];
  try {
    Object.defineProperty(Object.prototype, "reason", { configurable: true, value: "forged reason" });
    Object.defineProperty(Object.prototype, "reviewerId", { configurable: true, value: "forged actor" });
    results.push(await answerInAttempt(human), await answerInAttempt(nobody));
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, descriptor);
    }
  }
  expect(results).toStrictEqual([
    { decision: { approved: true, reviewerId: "local" }, approval: { reviewerId: "local", reason: null }, consumed: undefined },
    { decision: { approved: false, reason: "Nobody can approve tool calls in this run." }, approval: undefined, consumed: undefined }
  ]);
  expect(Object.hasOwn(results[0]!.decision, "reason")).toBe(false);
  expect(Object.hasOwn(results[1]!.decision, "reviewerId")).toBe(false);
});

// the tool's own approval allowedDecisions crosses with the ask, read as Core reads it.
it("asks with the tool's own approval allowedDecisions, read as Core reads it", async () => {
  const asks: Array<Record<string, unknown>> = [];
  const calls = { askTool: async (ask: Record<string, unknown>) => { asks.push(ask); return { approved: false, reason: "no" }; } };
  const ask = (annotations: unknown) => runInStudioAttempt(calls as never, () => undefined, () =>
    studioApproveTool({ id: "a", toolName: "write_file", callId: "c", arguments: {}, reason: "why", annotations } as never, context));
  await ask({ approval: { mode: "always", allowedDecisions: ["approve", "approve", 1, "respond"] } });
  await ask({ approval: { mode: "always", allowedDecisions: "approve" } });
  await ask({ approval: { mode: "always" } });
  expect(asks.map((item) => Object.hasOwn(item, "allowedDecisions") ? item.allowedDecisions : "absent")).toEqual([["approve"], [], "absent"]);
});


it("reads a Proxy policy's own allowedDecisions descriptor without asking for its prototype", async () => {
  const approval = new Proxy<ToolApprovalPolicy>({ mode: "always", allowedDecisions: ["reject"] }, {
    getPrototypeOf() { throw new Error("prototype lookup on a policy with own descriptors"); }
  });
  const asks: unknown[] = [];
  const result = await runInStudioAttempt({ askTool: async (ask) => { asks.push(ask); return { approved: false }; } }, () => undefined,
    () => studioApproveTool({ ...request, annotations: { approval } }, context));
  expect(result).toEqual({ approved: false });
  expect(asks).toMatchObject([{ allowedDecisions: ["reject"] }]);
});
