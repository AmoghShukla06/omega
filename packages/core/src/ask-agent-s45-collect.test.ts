import { describe, expect, it } from "vitest";
import {
  ASK_AGENT_RESULT_TOOL_NAME,
  ASK_AGENT_TOOL_NAME,
  InMemoryAskAgentHandleStore,
  agent,
  askAgentHandleScopesMatch,
  createAskAgentTools,
  createOmega,
  withAskAgentHandleScope,
  type AskAgentDirectory,
  type AskAgentHandleRecord,
  type AskAgentHandleScope,
  type AskAgentHandleStore,
  type AskAgentTarget,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ToolExecutionContext
} from "./index.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
const context = (sessionId = "s45-session", runId = "caller-run", toolCallId?: string): ToolExecutionContext => ({
  agent: { id: "trip-planner", name: "Trip Planner" }, runId, traceId: `trace-${runId}`, sessionId,
  ...(toolCallId === undefined ? {} : { toolCallId })
}) as ToolExecutionContext;

function directBench(delayMs = 50, handles: AskAgentHandleStore = new InMemoryAskAgentHandleStore()) {
  const targets: AskAgentTarget[] = [{ id: "travel-desk", name: "Travel Desk" }, { id: "archive", name: "Archive" }];
  const directory: AskAgentDirectory = {
    resolve: (ref) => targets.filter((target) => target.id === ref || target.name === ref),
    run: async (asked) => { await sleep(delayMs); return { status: "done", answer: `${asked.name} answer`, runId: `run-${asked.id}` }; }
  };
  const [ask, collect] = createAskAgentTools({ directory, handles, limits: { timeoutMs: 5, maxPerRun: 10 } });
  return { ask: ask!, collect: collect! };
}

const toolCall = (id: string, name: string, arguments_: JsonObject) => ({ content: "", toolCalls: [{ id, name, arguments: arguments_ }] });

const scriptedModel: ModelProvider = {
  id: "s45-scripted-model", supports: ["text"],
  async generate(request: ModelRequest) {
    if (request.agent.id === "travel-desk") { await sleep(40); return { content: "Travel Desk's answer" }; }
    const lastUser = request.messages.map((message) => message.role).lastIndexOf("user");
    const user = request.messages[lastUser]?.content;
    const hasToolAfterUser = lastUser >= 0 && request.messages.slice(lastUser + 1).some((message) => message.role === "tool");
    if (user === "turn 1: ask Travel Desk" && !hasToolAfterUser) return toolCall("ask-1", ASK_AGENT_TOOL_NAME, { agent: "travel-desk", request: "Which train?" });
    if (user === "turn 2: collect by name" && !hasToolAfterUser) return toolCall("collect-1", ASK_AGENT_RESULT_TOOL_NAME, { agent: "Travel Desk", timeoutMs: 500 });
    return { content: "done" };
  }
};

describe("S4/S5 ask_agent_result collection by agent", () => {
  it("C1: makes askId optional and adds an agent string to the result schema", () => {
    const result = createAskAgentTools({ directory: { resolve: () => [], run: async () => ({ status: "done", answer: "never" }) } })
      .find((tool) => tool.name === ASK_AGENT_RESULT_TOOL_NAME)!;
    expect.soft(result.inputSchema.properties).toMatchObject({ agent: { type: "string" } });
    expect.soft(result.inputSchema.required ?? []).not.toContain("askId");
    expect(result.inputSchema.required ?? []).not.toContain("agent");
  });

  it("C2: a later createOmega call collects a timed-out ask by the known peer name in the same scope", async () => {
    const handles = new InMemoryAskAgentHandleStore();
    const app = createOmega({
      providers: [scriptedModel], autoTracing: false, askAgents: { timeoutMs: 5, maxPerRun: 4, handles },
      agents: [agent({ id: "trip-planner", name: "Trip Planner", instructions: "Plan.", model: scriptedModel.id }),
        agent({ id: "travel-desk", name: "Travel Desk", instructions: "Answer.", model: scriptedModel.id })]
    });
    const first = await app.run("trip-planner", "turn 1: ask Travel Desk", { sessionId: "s45-create-omega" });
    const timedOut = first.toolResults.find((result) => result.name === ASK_AGENT_TOOL_NAME)?.content as JsonObject;
    expect(timedOut).toMatchObject({ status: "timed_out", open: true });
    const second = await app.run("trip-planner", "turn 2: collect by name", { sessionId: "s45-create-omega" });
    const collected = second.toolResults.find((result) => result.name === ASK_AGENT_RESULT_TOOL_NAME);
    expect(collected?.content, collected?.error ?? "collection must return an answer").toMatchObject({
      status: "done", askId: timedOut.askId, agent: { id: "travel-desk", name: "Travel Desk" }, answer: "Travel Desk's answer"
    });
  }, 10_000);

  it("C2: without either selector, collects only the remaining ask in the same thread and caller scope", async () => {
    const handles = new InMemoryAskAgentHandleStore();
    const lab = directBench(50, handles);
    const scope = { sessionId: "s45-thread", userId: "user", workspaceId: "workspace" };
    const current = <T>(run: () => T) => withAskAgentHandleScope(() => scope, run);
    const args = { agent: "archive", request: "Search the archive", wait: "handle" };
    const send = (request: JsonObject, runId: string, caller = context("caller-session", runId)) => lab.ask.execute(request, caller);
    const settled = json(await current(() => send(args, "settled-run")));
    const explicit = await current(() => lab.collect.execute({ askId: settled.askId!, timeoutMs: 500 }, context("caller-session", "explicit-run", "explicit-collect")));
    expect(explicit).toMatchObject({ status: "done", askId: settled.askId });
    const remaining = json(await current(() => send({ ...args, agent: "travel-desk" }, "remaining-run")));
    await withAskAgentHandleScope(() => ({ ...scope, sessionId: "other-thread" }), () => send(args, "other-thread-run"));
    await current(() => send(args, "other-caller-run", {
      ...context("caller-session", "other-caller-run"), agent: { id: "other-planner", name: "Other Planner" }
    } as ToolExecutionContext));

    const exactScope: AskAgentHandleScope = { ...scope, agentId: "trip-planner", server: true };
    await expect.poll(async () => (await handles.get(String(remaining.askId), exactScope))?.status).toBe("done");
    const result = await current(() => lab.collect.execute({}, context("caller-session", "collect-run", "collect")));
    expect(result).toMatchObject({ status: "done", askId: remaining.askId, agent: { id: "travel-desk", name: "Travel Desk" }, answer: "Travel Desk answer" });
  });

  it("C3: several open asks to one peer refuse as ambiguous and list each id and quoted question", async () => {
    const lab = directBench(100);
    const first = json(await lab.ask.execute({ agent: "travel-desk", request: "First travel question", wait: "handle" }, context("ambiguous", "run-1", "call-1")));
    const second = json(await lab.ask.execute({ agent: "travel-desk", request: "Second travel question", wait: "handle" }, context("ambiguous", "run-1", "call-2")));
    const result = json(await lab.collect.execute({ agent: "Travel Desk" }, context("ambiguous", "run-2", "collect")));
    expect(first.status).toBe("running");
    expect(second.status).toBe("running");
    expect(result).toMatchObject({ status: "refused", code: "ask_ambiguous_handle", agent: { id: "travel-desk", name: "Travel Desk" } });
    expect(String(result.message)).toContain(String(first.askId));
    expect(String(result.message)).toContain(String(second.askId));
    expect(String(result.message)).toMatch(/"First travel question"|“First travel question”/);
    expect(String(result.message)).toMatch(/"Second travel question"|“Second travel question”/);
    expect(String(result.message)).toMatch(/ask_agent_result[\s\S]*askId/i);
  });

  it("C4: a known peer with no open ask is refused as that peer, with an exact next step", async () => {
    const lab = directBench();
    const other = json(await lab.ask.execute({ agent: "archive", request: "Other open question", wait: "handle" }, context("known-empty", "send-archive")));
    const result = json(await lab.collect.execute({ agent: "Travel Desk" }, context("known-empty")));
    expect(result).toMatchObject({ status: "refused", code: "ask_unknown_handle", agent: { id: "travel-desk", name: "Travel Desk" } });
    expect(String(result.message)).toContain("No open ask to Travel Desk");
    expect(String(result.message)).toMatch(/ask again with ask_agent and agent "travel-desk"/i);
    expect(String(result.message)).toContain(String(other.askId));
    expect(String(result.message)).not.toContain("unknown agent");
  });

  it("C5: an askId from another thread lists only this thread's open asks and the next step", async () => {
    const lab = directBench(100);
    const open = json(await lab.ask.execute({ agent: "travel-desk", request: "Open question" }, context("missing-id", "run-1", "call-1")));
    const elsewhere = json(await lab.ask.execute({ agent: "archive", request: "Elsewhere question", wait: "handle" }, context("other-thread", "run-3", "call-3")));
    const result = json(await lab.collect.execute({ askId: elsewhere.askId! }, context("missing-id", "run-2", "collect")));
    expect(open).toMatchObject({ status: "timed_out", open: true });
    expect(result).toMatchObject({ status: "refused", code: "ask_unknown_handle" });
    expect(String(result.message)).toContain(String(open.askId));
    expect(String(result.message)).not.toContain("Elsewhere question");
    expect(String(result.message)).toMatch(/ask_agent_result|ask again/i);
  });

  it("C6: an agent name that does not resolve keeps ask_unknown_agent", async () => {
    const lab = directBench();
    const result = json(await lab.collect.execute({ agent: "No Such Desk" }, context("unknown-agent")));
    expect(result).toMatchObject({ status: "refused", code: "ask_unknown_agent" });
  });

  it("C7: in-memory list returns records only for the exact scope", async () => {
    const store = new InMemoryAskAgentHandleStore();
    const scope: AskAgentHandleScope = { agentId: "trip-planner", sessionId: "s45-session", userId: "user", orgId: "org", workspaceId: "workspace", server: true };
    const timestamp = "2026-01-01T00:00:00.000Z";
    const record: AskAgentHandleRecord = {
      askId: "exact", scope, agent: { id: "travel-desk", name: "Travel Desk" }, status: "running", createdAt: timestamp, updatedAt: timestamp
    };
    await store.put(record);
    await store.put({ ...record, askId: "other-session", scope: { ...scope, sessionId: "elsewhere" } });
    await store.put({ ...record, askId: "other-agent", scope: { ...scope, agentId: "someone-else" } });
    const { server: _server, ...libraryScope } = scope;
    await store.put({ ...record, askId: "library", scope: libraryScope });
    const listed = store as AskAgentHandleStore & { list?: (scope: AskAgentHandleScope) => Promise<readonly AskAgentHandleRecord[]> };
    expect(listed.list).toBeTypeOf("function");
    expect(await listed.list?.({ ...scope })).toEqual([record]);
  });

  it("C7: a store without list() saves the question and still collects by agent across tool pairs", async () => {
    const records = new Map<string, AskAgentHandleRecord>();
    const store: AskAgentHandleStore = {
      async put(record) {
        if (records.has(record.askId)) throw new Error("duplicate askId");
        records.set(record.askId, structuredClone(record));
      },
      async get(askId, scope) {
        const record = records.get(askId);
        return record !== undefined && askAgentHandleScopesMatch(record.scope, scope) ? structuredClone(record) : undefined;
      },
      async update(askId, scope, change) {
        const record = await store.get(askId, scope);
        if (record === undefined || record.status !== "running") return undefined;
        const updated = { ...record, ...change, updatedAt: new Date().toISOString() };
        records.set(askId, structuredClone(updated));
        return updated;
      }
    };
    const lab = directBench(30, store);
    const handle = json(await lab.ask.execute({ agent: "travel-desk", request: "Store this question", wait: "handle" }, context("no-list", "run-1", "ask")));
    expect(handle).toMatchObject({ status: "running" });
    const stored = records.get(String(handle.askId));
    expect.soft(stored).toHaveProperty("question", "Store this question");
    const { collect } = directBench(30, store);
    const result = json(await collect.execute({ agent: "travel-desk", timeoutMs: 500 }, context("no-list", "run-2", "collect")));
    expect(result).toMatchObject({ status: "done", askId: handle.askId, agent: { id: "travel-desk" } });
  });
});
