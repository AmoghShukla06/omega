// serve ask_agent (step 5 words): one status per state on a served chat turn. A limit stop (ask_run_limit) is
// `not_sent` in the tool's result the model reads, the trace event (agent.ask.not_sent), the calls route and the trace
// tree; a refusal by the asked agent's settings is `refused` in all four (agent.ask.refused). Deterministic:
// functionModel scripted per agent id, in-process Studio serve, in-memory trace sink.
import { afterEach, describe, expect, it } from "vitest";
import { getRunCalls, getRunTraceTree, type StudioNodeToolCall, type StudioTraceToolCall } from "@omega/studio-protocol";
import { askCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

describe("serve ask_agent: a limit stop says not_sent everywhere, a refusal says refused", () => {
  it("serve ask_agent: the result, the trace event, the calls route and the trace tree agree per state", async () => {
    const s = await serveAsk({
      peers: [{ id: "archivist" }, { id: "vault", askPolicy: { from: "none" } }],
      askAgents: { timeoutMs: 2_000, maxPerRun: 1 },
      script: {
        concierge: (request) => {
          switch (toolTurns(request).length) {
            case 0: return askCall({ agent: "archivist", request: "Where is the code?" }, "a1");
            case 1: return askCall({ agent: "vault", request: "Open up." }, "a2");
            case 2: return askCall({ agent: "archivist", request: "One more." }, "a3");
            default: return "all asked";
          }
        },
        archivist: "The code is 4471."
      }
    });
    cleanups.push(s.close);
    const run = await s.chat("Do the rounds.");
    expect(run.status).toBe("succeeded");

    // The tool results the model read.
    const read = toolTurns(s.requestsOf("concierge").at(-1)!).map((text) => parsed(text));
    expect(read.map((result) => [result.status, result.code])).toEqual([["done", undefined], ["refused", "ask_refused_by_target"], ["not_sent", "ask_run_limit"]]);

    // The trace events.
    expect(s.events("agent.ask.refused").map((event) => [event.data.status, event.data.code])).toEqual([["refused", "ask_refused_by_target"]]);
    expect(s.events("agent.ask.not_sent").map((event) => [event.data.status, event.data.code])).toEqual([["not_sent", "ask_run_limit"]]);

    // The trace tree and the calls route.
    const tree = await getRunTraceTree(s.client, run.id);
    const nodes = tree.nodes.filter((node): node is StudioTraceToolCall => node.kind === "tool");
    expect(nodes.map((node) => [node.call.callId, node.call.ask?.status, node.call.ask?.code])).toEqual([
      ["a1", "done", null], ["a2", "refused", "ask_refused_by_target"], ["a3", "not_sent", "ask_run_limit"]
    ]);
    const page = await getRunCalls(s.client, run.id, nodes[0]!.nodeId);
    const calls = page.calls.filter((row) => row.kind === "tool").map((row) => row.call as StudioNodeToolCall);
    expect(calls.map((call) => [call.callId, call.ask?.status, call.ask?.code])).toEqual([
      ["a1", "done", null], ["a2", "refused", "ask_refused_by_target"], ["a3", "not_sent", "ask_run_limit"]
    ]);
    // The calls route keeps the raw result on the local content lane: it says not_sent too.
    expect(calls.find((call) => call.callId === "a3")?.result).toMatchObject({ status: "not_sent", code: "ask_run_limit" });
  });
});
