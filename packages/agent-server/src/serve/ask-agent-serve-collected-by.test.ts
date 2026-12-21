// serve ask_agent (step 4): an ask that timed out (call-1) and that a later ask_agent_result call (call-2) of the
// same chat turn collects is not left "open for collect": the Calls list (GET /studio/v1/runs/{id}/calls), the trace
// tree and the chat poll show call-1's ask with open false and collectedBy { callId: "call-2", afterMs }, and the trace
// records agent.ask.collected on the ask. Deterministic: functionModel scripted per agent id, in-process Studio serve.
import { afterEach, describe, expect, it } from "vitest";
import { getRunCalls, getRunTraceTree, isJsonObject, type StudioNodeToolCall, type StudioRunView, type StudioTraceToolCall } from "@omega/studio-protocol";
import { ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function timedOutThenCollected(collect = true) {
  const s = await serveAsk({
    peers: [{ id: "slowpoke", slowMs: 400 }],
    askAgents: { timeoutMs: 100, maxPerRun: 2 },
    script: {
      concierge: (request) => {
        const turns = toolTurns(request);
        if (turns.length === 0) return askCall({ agent: "slowpoke", request: "Take your time." }, "call-1");
        if (turns.length === 1 && collect) return collectCall(String(parsed(turns[0]).askId), "call-2");
        return "all asked";
      },
      slowpoke: "Finally."
    }
  });
  cleanups.push(s.close);
  const thread = await s.client.createThread({ entryId: "concierge" });
  const run = await s.client.sendChatMessage(thread.id, { message: "Do the rounds." });
  expect(run.status).toBe("succeeded");
  const tree = await getRunTraceTree(s.client, run.id);
  const tools = tree.nodes.filter((node): node is StudioTraceToolCall => node.kind === "tool");
  return { s, run, thread, tree, tools, byId: Object.fromEntries(tools.map((node) => [node.call.callId, node.call])) };
}

describe("serve ask_agent: a collected ask is shown as collected on the call that asked", () => {
  it("the calls route returns collectedBy { callId: call-2, afterMs } and open false on call-1", async () => {
    const { s, run, tools } = await timedOutThenCollected();
    const nodeId = tools[0]!.nodeId;
    const page = await getRunCalls(s.client, run.id, nodeId);
    const calls = page.calls.filter((row) => row.kind === "tool").map((row) => row.call as StudioNodeToolCall);
    const first = calls.find((call) => call.callId === "call-1");
    expect(first?.ask).toMatchObject({ status: "timed_out", code: "ask_timeout", agentId: "slowpoke", open: false, collectedBy: { callId: "call-2", afterMs: expect.any(Number) } });
    // From call-1's start to the collection: past the 100 ms wait, and the slowpoke answered at about 400 ms.
    expect(first!.ask!.collectedBy!.afterMs).toBeGreaterThanOrEqual(100);
    expect(first!.ask!.collectedBy!.afterMs).toBeLessThan(10_000);
    // The collecting call keeps its own outcome: answered, with no collectedBy of its own.
    const second = calls.find((call) => call.callId === "call-2");
    expect(second?.ask).toMatchObject({ status: "done", agentId: "slowpoke", open: false });
    expect(second?.ask).not.toHaveProperty("collectedBy");
  });

  it("the trace tree shows call-1 collected by call-2", async () => {
    const { byId } = await timedOutThenCollected();
    expect(byId["call-1"]?.ask).toMatchObject({ status: "timed_out", open: false, collectedBy: { callId: "call-2" } });
  });

  it("the chat poll shows call-1 collected by call-2", async () => {
    const { s, run, thread } = await timedOutThenCollected();
    const view = await s.client.chat(thread.id);
    const message = view.transcript.find((item) => item.role === "agent" && item.runId === run.id) as { toolCalls: Array<{ id: string; ask?: unknown }> } | undefined;
    expect(message?.toolCalls.find((call) => call.id === "call-1")?.ask).toMatchObject({ status: "timed_out", open: false, collectedBy: { callId: "call-2" } });
  });

  it("step 4: the chat poll's result of call-1 agrees with its ask: open false and the same collectedBy; status and code as the model was told, the message collected", async () => {
    const { s, run, thread } = await timedOutThenCollected();
    const view = await s.client.chat(thread.id);
    const message = view.transcript.find((item) => item.role === "agent" && item.runId === run.id) as { toolCalls: Array<{ id: string; ask?: { collectedBy?: unknown }; result?: unknown }> } | undefined;
    const first = message?.toolCalls.find((call) => call.id === "call-1");
    expect(first?.ask).toMatchObject({ open: false, collectedBy: { callId: "call-2" } });
    expect(first?.result).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy: first!.ask!.collectedBy });
    expect((first?.result as { message?: string }).message).toMatch(/The ask stayed open after the timeout\. .+ collected the answer in call-2, \d+\.\d s after the ask\./);
    expect((first?.result as { message?: string }).message).not.toMatch(/stayed open for|replies before collecting it/);
    // The collecting call's own result is the answer it returned, with no collectedBy of its own.
    const second = message?.toolCalls.find((call) => call.id === "call-2");
    expect(second?.result).toMatchObject({ status: "done", answer: "Finally." });
    expect(second?.result).not.toHaveProperty("collectedBy");
  });

  it("the trace records agent.ask.collected on the ask: call-2 collected call-1's ask after afterMs", async () => {
    const { s } = await timedOutThenCollected();
    const collected = s.events("agent.ask.collected");
    expect(collected).toHaveLength(1);
    expect(collected[0]!.data).toMatchObject({ callId: "call-2", askCallId: "call-1", status: "done", toAgentId: "slowpoke", afterMs: expect.any(Number) });
  });

  it("REGRESSION GUARD: an ask no call collected stays timed out and open for collect, with no collectedBy", async () => {
    const { byId } = await timedOutThenCollected(false);
    expect(byId["call-1"]?.ask).toMatchObject({ status: "timed_out", open: true });
    expect(byId["call-1"]?.ask).not.toHaveProperty("collectedBy");
  });
});

/** Read the same call three ways, using only the served API. */
async function askSurfaces(s: Awaited<ReturnType<typeof serveAsk>>, threadId: string, runId: string, callId: string) {
  const trace = await getRunTraceTree(s.client, runId);
  const traceCall = trace.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.call.callId === callId);
  const page = await getRunCalls(s.client, runId, traceCall!.nodeId);
  const calls = page.calls.flatMap((node) => node.kind === "tool" ? [node.call] : []);
  const chat = await s.client.chat(threadId);
  const reply = chat.transcript.find((item) => item.role === "agent" && item.runId === runId);
  return {
    chat: reply?.role === "agent" ? reply.toolCalls?.find((call) => call.id === callId) : undefined,
    calls: calls.find((call) => call.callId === callId),
    traceTree: traceCall?.call
  };
}

it("the calls route and trace tree settle the same timed-out result as the chat poll", async () => {
  const { s, run, thread } = await timedOutThenCollected();
  const { chat, calls, traceTree } = await askSurfaces(s, thread.id, run.id, "call-1");
  expect(chat?.result).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy: chat?.ask?.collectedBy });
  expect(calls?.result).toEqual(chat?.result);
  expect(traceTree?.result).toEqual(chat?.result);
});

async function askAndPoll(collectInLaterTurn: boolean, wait: "handle" | "answer" = "handle") {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let askId: string | undefined;
  const s = await serveAsk({
    peers: [{ id: "slowpoke" }],
    askAgents: { timeoutMs: 25 },
    script: {
      concierge: (request) => {
        const turns = toolTurns(request);
        const collectingTurn = request.messages.some((message) => message.role === "user" && message.content === "Collect the answer.");
        if (!collectingTurn && turns.length === 0) return askCall({ agent: "slowpoke", request: "Take your time.", wait }, "ask-1");
        if (turns.length === 1 && askId === undefined) {
          askId = String(parsed(turns[0]).askId);
          return { content: "", toolCalls: [{ id: "poll-1", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId, wait: "status" } }] };
        }
        if ((!collectInLaterTurn && turns.length === 2) || (collectingTurn && !turns.some((turn) => parsed(turn).status === "done"))) {
          release();
          return collectCall(askId!, "collect-1");
        }
        return "All asked.";
      },
      slowpoke: async () => { await waiting; return "Finally."; }
    }
  });
  cleanups.push(async () => { release(); await s.close(); });
  const thread = await s.client.createThread({ entryId: "concierge" });
  const first = await s.client.sendChatMessage(thread.id, { message: "Start an ask and check its status." });
  expect(first.status).toBe("succeeded");
  return { s, first, thread };
}

it("a running status poll's ask and result are closed by a collect in the same turn", async () => {
  const { s, first, thread } = await askAndPoll(false);
  const surfaces = await askSurfaces(s, thread.id, first.id, "poll-1");
  for (const [surface, call] of Object.entries(surfaces)) {
    expect(call?.ask, surface).toMatchObject({ status: "open", code: null, open: false, collectedBy: { callId: "collect-1", afterMs: expect.any(Number) } });
    expect(call?.result, surface).toMatchObject({ status: "running", open: false, collectedBy: call?.ask?.collectedBy });
  }
});

it("a collect in a later turn closes the original ask and status poll on the earlier turn", async () => {
  const { s, first, thread } = await askAndPoll(true);
  const before = await askSurfaces(s, thread.id, first.id, "poll-1");
  for (const [surface, call] of Object.entries(before)) expect(call?.ask, surface).toMatchObject({ status: "open", open: true });
  const second = await s.client.sendChatMessage(thread.id, { message: "Collect the answer." });
  expect(second.status).toBe("succeeded");
  expect(s.events("agent.ask.collected")).toHaveLength(1);
  expect(s.events("agent.ask.collected")[0]?.data).toMatchObject({ askCallId: "ask-1", callId: "collect-1" });
  for (const id of ["ask-1", "poll-1"]) {
    const surfaces = await askSurfaces(s, thread.id, first.id, id);
    for (const [surface, call] of Object.entries(surfaces)) {
      expect(call?.ask, `${id}: ${surface}`).toMatchObject({ status: "open", open: false, collectedBy: { callId: "collect-1", afterMs: expect.any(Number) } });
      expect(call?.result, `${id}: ${surface}`).toMatchObject({ status: "running", open: false, collectedBy: call?.ask?.collectedBy });
    }
  }
});

const originalAskRows = (output: unknown) => !isJsonObject(output) || !Array.isArray(output.toolResults) ? []
  : output.toolResults.filter(isJsonObject).filter(({ id, name }) => id === "ask-1" && name === ASK_AGENT_TOOL_NAME);

/** The three stored run slots which can each contain multiple copies of the original ask. */
function originalAskCopies(run: StudioRunView) {
  return {
    "agent steps": run.steps.filter(({ kind }) => kind === "agent").flatMap(({ output }) => originalAskRows(output)),
    "checkpoint state.nodes": run.checkpoints.flatMap(({ state }) => isJsonObject(state.nodes) ? originalAskRows(state.nodes.concierge) : []),
    "checkpoint state.steps": run.checkpoints.flatMap(({ state }) => Array.isArray(state.steps)
      ? state.steps.filter(isJsonObject).filter(({ kind }) => kind === "agent").flatMap(({ output }) => originalAskRows(output)) : [])
  };
}

it("run GET reconciles every copy of an ask collected in a later turn to the chat result", async () => {
  const { s, first, thread } = await askAndPoll(true, "answer");
  const uncollected = originalAskCopies(await s.client.getRun(first.id));
  for (const [slot, copies] of Object.entries(uncollected)) {
    expect(copies.length, slot).toBeGreaterThan(0);
    for (const { content } of copies) {
      expect(content, slot).toMatchObject({ status: "timed_out", code: "ask_timeout", open: true });
      expect(content, slot).not.toHaveProperty("collectedBy");
    }
  }

  const second = await s.client.sendChatMessage(thread.id, { message: "Collect the answer." });
  expect(second.status).toBe("succeeded");
  const { chat } = await askSurfaces(s, thread.id, first.id, "ask-1");
  const collectedBy = chat?.ask?.collectedBy;
  expect(collectedBy).toEqual({ callId: "collect-1", afterMs: expect.any(Number), status: "done" });
  expect(chat?.result).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy });

  const reread = originalAskCopies(await s.client.getRun(first.id));
  for (const slot of Object.keys(uncollected) as Array<keyof typeof uncollected>) {
    const copies = reread[slot];
    expect(copies, slot).toHaveLength(uncollected[slot].length);
    for (const [index, { content }] of copies.entries()) {
      expect.soft(content, `${slot}[${index}]`).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy });
    }
  }
});

it("reconciles trace step outputs with the sending tool row without rewriting stored results", async () => {
  const { s, first, thread } = await askAndPoll(true, "answer");
  const before = await getRunTraceTree(s.client, first.id);
  const beforeCopies = before.nodes.flatMap((node) => node.kind === "step" ? originalAskRows(node.output) : []);
  expect(beforeCopies.length).toBeGreaterThan(0);
  for (const { content } of beforeCopies) expect(content).toMatchObject({ status: "timed_out", open: true });
  const storedBefore = (await s.devStore.runs.get(first.id))?.run.steps.flatMap(({ output }) => originalAskRows(output));
  expect(storedBefore).toEqual(beforeCopies);

  expect((await s.client.sendChatMessage(thread.id, { message: "Collect the answer." })).status).toBe("succeeded");
  const after = await getRunTraceTree(s.client, first.id);
  const afterCopies = after.nodes.flatMap((node) => node.kind === "step" ? originalAskRows(node.output) : []);
  const sender = after.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.call.callId === "ask-1");
  expect(sender?.call.result).toMatchObject({ status: "timed_out", open: false, collectedBy: { callId: "collect-1", afterMs: expect.any(Number) } });
  expect(afterCopies).toHaveLength(beforeCopies.length);
  for (const { content } of afterCopies) expect(content).toEqual(sender?.call.result);
  expect((await s.devStore.runs.get(first.id))?.run.steps.flatMap(({ output }) => originalAskRows(output))).toEqual(storedBefore);
});
