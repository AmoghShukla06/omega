// Scripted agents through Studio's HTTP routes, with the serve front for scope checks.
import { afterEach, describe, expect, it } from "vitest";
import {
  getRunCalls, getRunTotals, getRunTrace, getRunTraceTree, STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema,
  type StudioTraceModelCall, type StudioTraceToolCall
} from "@omega/studio-protocol";
import { askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { bindThreadResourceAuth } from "./auth/thread-resources.js";
import { startFrontServer } from "./front-server.js";
import { studioMount } from "./mounts/studio.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const readyAsk = { agent: "archivist", request: "Where is the code?" };
const tokens = { input: 23, output: 7, reasoning: 3, total: 33, reportedCalls: 1 };
const probe = { callId: "probe-1", toolName: "tenancy_probe", status: "succeeded" };

async function askingServer() {
  const s = await serveAsk({
    peers: [{ id: "archivist" }, { id: "vault", askPolicy: { from: "none" } }],
    askAgents: { timeoutMs: 2_000, maxPerRun: 1 },
    script: {
      concierge: (request) => {
        switch (toolTurns(request).length) {
          case 0: return askCall(readyAsk, "ask-1");
          case 1: return askCall({ agent: "vault", request: "Open up." }, "ask-2");
          case 2: return askCall({ agent: "archivist", request: "One more." }, "ask-3");
          default: return "Relayed.";
        }
      },
      archivist: (request) => toolTurns(request).length === 0
        ? { content: "", toolCalls: [{ id: probe.callId, name: probe.toolName, arguments: {} }] }
        : { content: "The code is 4471.", usage: { inputTokens: 23, outputTokens: 7, reasoningTokens: 3, totalTokens: 33 } }
    }
  });
  cleanups.push(s.close);
  return s;
}

function childIdentity(s: Awaited<ReturnType<typeof serveAsk>>) {
  const finished = s.events("agent.ask.finished");
  expect(finished).toHaveLength(1);
  expect(finished[0]?.data).toMatchObject({ status: "done", toAgentId: "archivist", toRunId: expect.stringMatching(/^run_/), toTraceId: expect.any(String) });
  return { childId: String(finished[0]?.data.toRunId), traceId: String(finished[0]?.data.toTraceId) };
}

function threadScopedFront(s: Awaited<ReturnType<typeof serveAsk>>, blockedPath?: () => string) {
  return askingFront(s, { "*": ({ operationId, pathname, principal }) => {
    if (pathname === blockedPath?.()) return { allow: false, status: 403, reason: "Blocked by run path" };
    if (principal.kind !== "user") return { allow: false, status: 403, reason: "Fixture user required" };
    const filter = { threadScope: principal.id };
    return operationId === "createThread" ? { allow: true, metadata: filter, filter } : { allow: true, filter };
  } });
}

async function askingFront(s: Awaited<ReturnType<typeof serveAsk>>, handlers: ServeAuthHandlers) {
  const auth = bindThreadResourceAuth(handlers, s.devStore)!;
  const token = "scripted-ask-serve-front";
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
    upstream: s.upstream, origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    auth, authenticate: ({ headers }) => typeof headers["x-fixture-user"] === "string" ? { kind: "user", id: headers["x-fixture-user"] } : null,
    threadExists: (id) => s.devStore.threads.get(id) !== undefined, mounts: [studioMount], env: {}
  });
  cleanups.push(() => front.close(100));
  return (user: string) => new StudioClient({
    baseUrl: `http://127.0.0.1:${front.port}`, token,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-fixture-user", user);
      return fetch(input, { ...init, headers });
    }
  });
}

const missingRun = (id: string) => ({ status: 404, code: "not_found", message: `run ${id} was not found` });
const runReads = [
  ["run", (client: StudioClient, id: string) => client.getRun(id)],
  ["calls", (client: StudioClient, id: string) => getRunCalls(client, id, "archivist")],
  ["trace", getRunTrace], ["trace tree", getRunTraceTree], ["totals", getRunTotals]
] as const;

describe("serve ask_agent: the asked agent's run", () => {
  it("serves the asked agent's own model calls, tool row and usage with a backlink", async () => {
    const s = await askingServer();
    const run = await s.chat("Ask for the code.");
    expect(run.status).toBe("succeeded");
    const { childId, traceId } = childIdentity(s);
    expect(s.requestsOf("archivist")).toHaveLength(2);
    expect(s.tenancy.map(({ agentId }) => agentId)).toEqual(["archivist"]);
    expect(await getRunTotals(s.client, run.id)).toMatchObject({ modelCalls: 4, toolCalls: 3, tokens: { total: 0, reportedCalls: 0 } });

    const askedBy = { runId: run.id, callId: "ask-1", agentId: "concierge", agentName: "Concierge" };
    await expect(s.client.getRun(childId)).resolves.toMatchObject({ id: childId, traceId, status: "succeeded", askedBy });
    const tree = await getRunTraceTree(s.client, childId);
    expect(tree).toMatchObject({ runId: childId, status: "succeeded", askedBy, modelCalls: 2, toolCalls: 1, tokens });
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioTraceTree" }, tree, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    const modelRows = tree.nodes.filter((row): row is StudioTraceModelCall => row.kind === "model");
    expect(modelRows.map(({ tokens }) => tokens.reportedCalls)).toEqual([0, 1]);
    const toolRows = tree.nodes.filter((row): row is StudioTraceToolCall => row.kind === "tool");
    expect(toolRows).toHaveLength(1);
    expect(toolRows[0]?.call).toMatchObject(probe);
    const calls = await getRunCalls(s.client, childId, toolRows[0]!.nodeId);
    expect(calls.runId).toBe(childId);
    expect(calls.calls.map(({ kind }) => kind)).toEqual(["model", "tool", "model"]);
    expect(calls.calls[1]?.call).toMatchObject(probe);
    const trace = await getRunTrace(s.client, childId);
    expect(trace).toMatchObject({ runId: childId, traceId });
    expect(trace.spans.filter(({ kind }) => kind === "tool")).toMatchObject([{ name: probe.toolName, status: "succeeded" }]);
    expect(trace.spans.filter(({ kind }) => kind === "model")).toHaveLength(2);
    expect(await getRunTotals(s.client, childId)).toMatchObject({ runId: childId, modelCalls: 2, toolCalls: 1, tokens });
  });

  it("links a collected run to the call that sent the ask rather than its collector", async () => {
    const held = Promise.withResolvers<void>();
    const s = await serveAsk({
      peers: [{ id: "archivist" }],
      script: {
        concierge: (request) => {
          const turns = toolTurns(request);
          if (turns.length === 0) return askCall({ ...readyAsk, wait: "handle" }, "ask-1");
          if (turns.length === 1) {
            held.resolve();
            return collectCall(String(parsed(turns[0]).askId));
          }
          return "Relayed.";
        },
        archivist: async () => { await held.promise; return "The code is 4471."; }
      }
    });
    cleanups.push(async () => { held.resolve(); await s.close(); });
    const run = await s.chat("Ask and collect.");
    expect(run.status).toBe("succeeded");
    const result = parsed(toolTurns(s.requestsOf("concierge").at(-1)!)[1]);
    expect(result).toMatchObject({ status: "done", runId: expect.stringMatching(/^run_/) });
    expect(s.events("agent.ask.collected")[0]?.data).toMatchObject({ callId: "collect-1", askCallId: "ask-1" });
    const tree = await getRunTraceTree(s.client, run.id);
    expect(tree.askedRuns).toHaveLength(1);
    expect(tree.askedRuns?.[0]).toMatchObject({ toRunId: result.runId, askCallId: "ask-1", agentId: "archivist" });
  });

  it.each(["local", "off"] as const)("links a retained failed child to its sending call on the %s lane", async (contentLane) => {
    const s = await serveAsk({ contentLane, peers: [{ id: "archivist" }], script: {
      concierge: (request) => toolTurns(request).length ? "Cannot relay." : askCall(readyAsk),
      archivist: () => { throw new Error("scripted model failure"); }
    } });
    cleanups.push(s.close);
    const parent = await s.chat("Ask about the code.");
    const result = parsed(toolTurns(s.requestsOf("concierge").at(-1)!)[0]);
    expect(result).toMatchObject({ status: "failed", code: "ask_target_failed" });
    expect(result).not.toHaveProperty("runId");
    const childId = s.events("run.started").find(({ data }) => data.agentId === "archivist")!.runId;
    await expect(s.client.getRun(childId)).resolves.toMatchObject({ status: "failed", askedBy: { runId: parent.id, callId: "ask-1" } });
    const tree = await getRunTraceTree(s.client, parent.id);
    const send = tree.nodes.find((node): node is StudioTraceToolCall => node.kind === "tool" && node.call.callId === "ask-1");
    expect(send?.call.ask).toMatchObject({ status: "failed", runId: null });
    if (contentLane === "off") expect(send?.call).not.toHaveProperty("result");
    const link = [{ toRunId: childId, askCallId: "ask-1", agentId: "archivist", status: "failed" }];
    expect.soft(tree.askedRuns).toMatchObject(link);
    await expect.soft(getRunTrace(s.client, parent.id)).resolves.toMatchObject({ askedRuns: link });
  });

  it.each(["local", "off"] as const)("projects an asked run's own ask calls on the %s lane", async (contentLane) => {
    const s = await serveAsk({ contentLane, peers: [{ id: "archivist" }, { id: "vault" }], script: {
      concierge: (request) => toolTurns(request).length ? "Relayed." : askCall(readyAsk),
      archivist: (request) => toolTurns(request).length ? "Relayed." : askCall({ agent: "vault", request: "Check the vault." }, "nested-send"),
      vault: "Found it."
    } });
    cleanups.push(s.close);
    const parent = await s.chat("Ask and wait.");
    const started = s.events("run.started");
    const childId = started.find(({ data }) => data.agentId === "archivist")!.runId;
    const nestedId = started.find(({ data }) => data.agentId === "vault")!.runId;
    await expect(s.client.getRun(nestedId)).resolves.toMatchObject({ status: "succeeded", askedBy: { runId: childId, callId: "nested-send" } });
    const child = await s.client.getRun(childId);
    expect(child.askedBy).toMatchObject({ runId: parent.id, callId: "ask-1" });
    expect(child.askCalls).toMatchObject([{ callId: "nested-send", toolName: "ask_agent", ask: { status: "done", runId: nestedId } }]);
    if (contentLane === "local") expect(child.askCalls?.[0]?.result).toMatchObject({ answer: "Found it." });
    else expect(child.askCalls?.[0]).not.toHaveProperty("result");
  });

  it("creates no child record for a refused or limit-stopped ask", async () => {
    const s = await askingServer();
    const run = await s.chat("Ask three times.");
    expect(run.status).toBe("succeeded");
    const results = toolTurns(s.requestsOf("concierge").at(-1)!).map(parsed);
    expect(results.map(({ status, code }) => [status, code])).toEqual([["done", undefined], ["refused", "ask_refused_by_target"], ["not_sent", "ask_run_limit"]]);
    for (const result of results.slice(1)) expect(result).not.toHaveProperty("runId");
    expect(s.events("run.started").filter(({ data }) => data.agentId !== "concierge").map(({ data }) => data.agentId)).toEqual(["archivist"]);
    expect((await getRunTraceTree(s.client, run.id)).askedRuns).toMatchObject([
      { askCallId: "ask-1", agentId: "archivist", status: "done" },
      { askCallId: "ask-2", agentId: "vault", status: "refused", toRunId: "refused:ask-2" },
    ]);
  });

  it("records late evidence without keeping an independent turn or allowing edits", async () => {
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const s = await serveAsk({
      peers: [{ id: "archivist" }],
      script: {
        concierge: (request) => toolTurns(request).length === 0 ? askCall({ ...readyAsk, wait: "handle" }, "ask-1") : "Working on it.",
        archivist: async () => { entered.resolve(); await release.promise; return "Late answer."; }
      }
    });
    cleanups.push(async () => { release.resolve(); await s.close(); });
    const run = await s.chat("Ask without waiting.");
    await entered.promise;
    const started = s.events("run.started").find(({ data }) => data.agentId === "archivist");
    const childId = started?.runId ?? "missing-child";
    expect(run.status).toBe("succeeded");
    await expect(s.client.getRun(childId)).resolves.toMatchObject({ id: childId, status: "running", askedBy: { runId: run.id, callId: "ask-1" } });
    await expect(s.client.send("POST", `/studio/v1/runs/${childId}/cancel`)).rejects.toMatchObject(missingRun(childId));
    await expect(s.client.deleteRun(childId)).rejects.toMatchObject(missingRun(childId));
    const parent = await getRunTraceTree(s.client, run.id);
    expect(parent.askedRuns).toMatchObject([{ toRunId: childId, askCallId: "ask-1" }]);
    release.resolve();
    await expect.poll(async () => (await s.client.getRun(childId)).status).toBe("succeeded");
    expect(await getRunTotals(s.client, childId)).toMatchObject({ modelCalls: 1, tokens: { reportedCalls: 0 } });
    await s.client.deleteRun(run.id);
    for (const [route, read] of runReads) await expect(read(s.client, childId), route).rejects.toMatchObject(missingRun(childId));
  });

  it("applies the asking run's path policy without disclosing its id", async () => {
    const s = await askingServer();
    let parentId = "";
    const scoped = await threadScopedFront(s, () => `/studio/v1/runs/${parentId}`);
    const owner = scoped("asking-thread-scope");
    const thread = await owner.createThread({ entryId: "concierge" });
    const run = await owner.sendChatMessage(thread.id, { message: "Ask for the code." });
    const { childId } = childIdentity(s);
    await expect(owner.getRun(childId)).resolves.toMatchObject({ id: childId });
    parentId = run.id;
    await expect(owner.getRun(run.id)).rejects.toMatchObject({ status: 403 });
    for (const [route, read] of runReads) {
      await expect(read(owner, childId), route).rejects.toMatchObject(missingRun(childId));
    }
  });

  it("returns the same explicit read denial for asked, ordinary and unknown runs", async () => {
    const s = await askingServer();
    const parent = await s.chat("Ask for the code.");
    const { childId } = childIdentity(s);
    const clientOf = await askingFront(s, {
      "runs:read": () => ({ allow: false, status: 403, reason: "Reader role required" })
    });
    const client = clientOf("fixture-viewer");
    const denied = { status: 403, code: "forbidden", message: "Reader role required" };
    for (const [route, read] of runReads) {
      for (const id of [parent.id, "run_unknown_asked_agent", childId]) {
        await expect.soft(read(client, id), `${route}: ${id}`).rejects.toMatchObject(denied);
      }
    }
  });

  it("keeps children out of thread heads and turns and hides them from other scopes", async () => {
    const s = await askingServer();
    const scopedClient = await threadScopedFront(s);
    const owner = scopedClient("asking-thread-scope");
    const neighbor = scopedClient("neighbor-thread-scope");
    const thread = await owner.createThread({ entryId: "concierge" });
    const other = await neighbor.createThread({ entryId: "concierge" });
    expect((await neighbor.getThread(other.id)).id).toBe(other.id);
    const run = await owner.sendChatMessage(thread.id, { message: "Ask for the code." });
    expect(run.status).toBe("succeeded");
    const { childId } = childIdentity(s);
    expect((await owner.getRun(run.id)).id).toBe(run.id);
    await expect(neighbor.getRun(run.id)).rejects.toMatchObject({ status: 404, code: "not_found" });

    const view = await owner.getThread(thread.id);
    expect(view.lastRunId).toBe(run.id);
    expect(view.runCount).toBe(1);
    expect((await owner.threadRuns(thread.id)).runs.map(({ id }) => id)).toEqual([run.id]);
    expect((await owner.chat(thread.id)).transcript.flatMap((entry) => entry.role === "agent" ? [entry.runId] : [])).toEqual([run.id]);

    const outside = await serveAsk({ peers: [{ id: "archivist" }], script: { concierge: () => "Different app." } });
    cleanups.push(outside.close);
    const foreign = await outside.runs("Other workspace.", { userId: "user-ada", workspaceId: "ws-other" });
    expect((await outside.client.getRun(foreign.id)).status).toBe("succeeded");
    const unknown = "run_unknown_asked_agent";
    for (const [route, read] of runReads) {
      await expect(read(owner, unknown), `${route}: unknown run`).rejects.toMatchObject(missingRun(unknown));
      await expect(read(neighbor, unknown), `${route}: unknown run under other scope`).rejects.toMatchObject(missingRun(unknown));
      await expect(read(neighbor, childId), `${route}: other thread`).rejects.toMatchObject(missingRun(childId));
      await expect(read(outside.client, childId), `${route}: other app`).rejects.toMatchObject(missingRun(childId));
    }
    await expect(owner.getRun(childId), "the asking thread can read its child").resolves.toMatchObject({ id: childId });
  });
});
