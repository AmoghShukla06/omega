import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, ModelProviderHttpError, OmegaFinalResponseRequiredError, OmegaRuntime,
  ProviderRegistry, ToolRegistry, modelCallLimitMiddleware, type AgentSpec, type CallLimitStore
} from "./index.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";

const toolName = "set_owner";
const draft = "I can do that.";
const paused = { content: "One moment.", metadata: { omegaPausedTurn: [{ type: "text", text: "One moment." }] } };
const write = { toolCalls: [{ id: "write", name: toolName, arguments: {} }] };
const answer = "Owner set.";

type Options = Partial<ConstructorParameters<typeof OmegaRuntime>[0]>;

function fixture(turns: readonly ScriptedTurn[], options: Options) {
  let writes = 0;
  const trace = new InMemoryTraceSink();
  const model = scriptedModel({ id: "action-follow-through-answer-room", turns });
  const tools = new ToolRegistry().register({
    name: toolName, description: "Set a record's owner.", inputSchema: { type: "object" },
    mutating: true, annotations: { approval: { mode: "never" } },
    execute() { writes++; return "ok"; }
  });
  const runtime = new OmegaRuntime({ maxTurns: 8, ...options, trace, providers: new ProviderRegistry().register(model), tools });
  const agent: AgentSpec = { id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: [toolName], sandbox: { mode: "none" } };
  const run = (sessionId?: string) => runtime.run(agent, { sessionId, input: "Sure, please do.", history: [
    { role: "user", content: "Look at record 12." }, { role: "assistant", content: "Shall I run set_owner on record 12?" }
  ] });
  const events = (kind: string) => trace.events.filter((event) => event.kind === kind).map((event) => event.data);
  const counts = () => ({ requests: model.calls, notes: events("model.action_follow_through.continued").length, writes });
  return { run, runtime, agent, requests: model.requests, events, counts };
}

type Fixture = ReturnType<typeof fixture>;

function expectNote(f: Fixture) {
  expect(f.requests[1]?.messages.findLast((message) => message.role !== "system")?.metadata?.runtimeContinuation)
    .toBe("action_follow_through");
}

function expectPauseContinuation(f: Fixture) {
  expectNote(f);
  expect(f.requests[2]?.messages.findLast((message) => message.role !== "system")?.metadata?.omegaPausedTurn)
    .toEqual(paused.metadata.omegaPausedTurn);
}

function expectFinalResponseRequired(outcome: unknown, turn: number) {
  expect(outcome).toBeInstanceOf(OmegaFinalResponseRequiredError);
  expect(outcome).toMatchObject({ code: "OMEGA_FINAL_RESPONSE_REQUIRED", reason: "tool_call_during_finalization", turn });
}

function expectAnswered(f: Fixture, outcome: unknown, requests: number) {
  expect(f.counts()).toEqual({ requests, notes: 1, writes: 1 });
  expect(f.requests.at(-1)?.messages.findLast((message) => message.role !== "system")).toMatchObject({ role: "tool", name: toolName, toolCallId: "write" });
  expect(outcome).toMatchObject({ content: answer });
}

function refitScript(): ScriptedTurn[] {
  return [
    // The provider rejection can only refit if there is earlier run content to trim.
    "Working on the record. ".repeat(400), paused,
    new ModelProviderHttpError("This model's maximum context length is 2048 tokens.", 400), write, answer
  ];
}

function expectRefit(f: Fixture) {
  expectPauseContinuation(f);
  // The resumed request and its refit were both tool-capable; the write is denied after the refit replies.
  for (const request of f.requests.slice(2, 4)) {
    expect(request.toolChoice).not.toBe("none");
    expect(request.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: toolName })]));
  }
  expect(f.events("model.context_overflow.trimmed")).toMatchObject([{ turn: 2, trigger: "provider_rejection" }]);
  expect(f.events("model.requested")[3]).toMatchObject({ turn: 2, refit: "context_overflow" });
}

describe("answer room for writes prompted by action follow-through", () => {
  it.each<[string, Options]>([
    ["maxModelCalls 4", { maxModelCalls: 4 }],
    ["middleware runLimit 4", { middleware: [modelCallLimitMiddleware({ runLimit: 4, exitBehavior: "end" })] }]
  ])("denies the write when a refit consumes the last call: %s", async (_limit, options) => {
    const f = fixture(refitScript(), options);
    const outcome = await f.run().catch((error: unknown) => error);
    expect.soft(f.counts()).toEqual({ requests: 4, notes: 1, writes: 0 });
    expectRefit(f);
    expectFinalResponseRequired(outcome, 2);
  });

  it.each<[string, Options]>([
    ["maxModelCalls 3", { maxModelCalls: 3 }],
    ["maxTurns 3 with onTurnLimit error", { maxTurns: 3, onTurnLimit: "error" }]
  ])("does not retry when the provider ignores toolChoice none on the last continuation: %s", async (_limit, options) => {
    const f = fixture([draft, paused, write, answer], options);
    const outcome = await f.run().catch((error: unknown) => error);
    expect.soft(f.counts()).toEqual({ requests: 3, notes: 1, writes: 0 });
    expectPauseContinuation(f);
    expect(f.requests[2]?.toolChoice).toBe("none");
    expectFinalResponseRequired(outcome, 2);
  });

  it.each([3, 4])("rechecks answer room after another runtime spends a call during the note reply (threadLimit %i)", async (threadLimit) => {
    const counts = new Map<string, number>();
    const store: CallLimitStore = {
      async get(key) { return counts.get(key); },
      async set(key, count) { counts.set(key, count); }
    };
    const options = () => ({ middleware: [modelCallLimitMiddleware({ store, threadLimit, exitBehavior: "end" })] });
    const sessionId = "shared-answer-room";
    const other = fixture(["Record inspected."], options());
    const first = fixture([draft, async () => {
      // A's note request has been admitted, but the provider has not yet returned its tool call.
      expect([...counts.values()]).toEqual([2]);
      await other.runtime.run(other.agent, { sessionId, input: "Inspect the record." });
      expect([...counts.values()]).toEqual([3]);
      return write;
    }, answer], options());
    const outcome = await first.run(sessionId).catch((error: unknown) => error);
    expect(other.counts()).toEqual({ requests: 1, notes: 0, writes: 0 });
    expectNote(first);
    expect(first.requests[1]?.toolChoice).not.toBe("none");
    if (threadLimit === 3) {
      expect.soft(first.counts()).toEqual({ requests: 2, notes: 1, writes: 0 });
      expectFinalResponseRequired(outcome, 1);
    } else {
      expectAnswered(first, outcome, 3);
    }
  });

  it("writes once and answers when the note leaves one call", async () => {
    const f = fixture([draft, write, answer], { maxModelCalls: 3 });
    const outcome = await f.run();
    expectNote(f);
    expectAnswered(f, outcome, 3);
  });

  it("writes once and answers when the pause continuation leaves one call", async () => {
    const f = fixture([draft, paused, write, answer], { maxModelCalls: 4 });
    const outcome = await f.run();
    expectPauseContinuation(f);
    expectAnswered(f, outcome, 4);
  });

  it("writes once and answers when the refit leaves one call", async () => {
    const f = fixture(refitScript(), { maxModelCalls: 5 });
    const outcome = await f.run();
    expectRefit(f);
    expectAnswered(f, outcome, 5);
  });
});

describe("a read after the note does not end the answer-room check (r6 verifier)", () => {
  function readThenWrite(options: Options) {
    let writes = 0;
    const trace = new InMemoryTraceSink();
    const model = scriptedModel({ id: "aft-read-then-write", turns: [
      draft, { toolCalls: [{ id: "read", name: "lookup_record", arguments: {} }] }, write, answer] });
    const tools = new ToolRegistry()
      .register({ name: toolName, description: "Set a record's owner.", inputSchema: { type: "object" }, mutating: true,
        annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } })
      .register({ name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" }, mutating: false,
        annotations: { approval: { mode: "never" } }, execute() { return "record 12"; } });
    const runtime = new OmegaRuntime({ maxTurns: 8, ...options, trace, providers: new ProviderRegistry().register(model), tools });
    const run = runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
      tools: [toolName, "lookup_record"], sandbox: { mode: "none" } }, { input: "Sure, please do.", history: [
      { role: "user", content: "Look at record 12." }, { role: "assistant", content: "Shall I run set_owner on record 12?" }] });
    return { run, counts: () => ({ requests: model.calls, writes }) };
  }

  it.each<[string, Options]>([
    ["maxModelCalls 3", { maxModelCalls: 3 }],
    ["maxTurns 3", { maxTurns: 3, onTurnLimit: "error" }]
  ])("%s: the write after a read is denied, not run unanswered", async (_label, options) => {
    const f = readThenWrite(options);
    const outcome = await f.run.catch((error: unknown) => error);
    expect(f.counts()).toEqual({ requests: 3, writes: 0 });
    expectFinalResponseRequired(outcome, 2);
  });

  it("control: with a fourth call the write runs and is answered", async () => {
    const f = readThenWrite({ maxModelCalls: 4 });
    await expect(f.run).resolves.toMatchObject({ content: answer });
    expect(f.counts()).toEqual({ requests: 4, writes: 1 });
  });
});
