// round 5: a handle ask whose collect call ends in failure links the asked run with the collected outcome.
// The sending call keeps its historical outcome; the forward link (trace tree and trace askedRuns) reads "failed",
// even though the failed collect result carries no run ID of its own.
import { afterEach, expect, it } from "vitest";
import { getRunTrace, getRunTraceTree, isJsonObject } from "@omega/studio-protocol";
import { askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it.each(["local", "off"] as const)("links a collected failure on the %s lane", async (contentLane) => {
  const gate = Promise.withResolvers<void>();
  const s = await serveAsk({ contentLane, peers: [{ id: "records" }], script: {
    concierge: (request) => {
      const tools = toolTurns(request);
      if (tools.length === 0) return askCall({ agent: "records", request: "Find the record.", wait: "handle" }, "open-send");
      if (tools.length === 1) { gate.resolve(); return collectCall(String(parsed(tools[0]).askId), "failed-collect"); }
      return "I checked.";
    },
    records: async () => { await gate.promise; throw new Error("scripted model request failed"); }
  } });
  cleanups.push(async () => { gate.resolve(); await s.close(); });
  const root = await s.chat("Ask and collect.");
  const child = s.events("run.started").find(({ data }) => isJsonObject(data) && Object.hasOwn(data, "agentId") && data.agentId === "records")?.runId;
  expect(child).toMatch(/^run_/);
  expect(s.events("agent.ask.collected").map(({ data }) => data)).toMatchObject([{ status: "failed", askCallId: "open-send", callId: "failed-collect" }]);
  const [tree, trace] = await Promise.all([getRunTraceTree(s.client, root.id), getRunTrace(s.client, root.id)]);
  for (const [surface, list] of [["tree", tree.askedRuns], ["trace", trace.askedRuns]] as const) {
    expect.soft(list, `${surface}: the forward link reads the collected failure`).toMatchObject([{ askCallId: "open-send", toRunId: child, status: "failed" }]);
  }
});
