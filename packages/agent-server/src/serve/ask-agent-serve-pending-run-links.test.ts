// A served chat using a non-streaming scripted model and a child held at a gate.
import { expect, it } from "vitest";
import { getRunTraceTree, STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema } from "@omega/studio-protocol";
import { askCall, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

it.each(["local", "off"] as const)("run detail names the retained child in flight and after the timeout on the %s lane", async (contentLane) => {
  const parentContinued = Promise.withResolvers<void>();
  const childEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const s = await serveAsk({
    contentLane,
    peers: [{ id: "archivist" }, { id: "vault", askPolicy: { from: "none" } }],
    askAgents: { timeoutMs: 1_000, maxPerRun: 1 },
    script: {
      concierge: async (request) => {
        switch (toolTurns(request).length) {
          case 0: return askCall({ agent: "archivist", request: "Look up the booking." }, "ask-1");
          case 1: return askCall({ agent: "vault", request: "Look up the rate." }, "ask-2");
          case 2: return askCall({ agent: "archivist", request: "Look up the seat." }, "ask-3");
          default: parentContinued.resolve(); await release.promise; return "Relayed.";
        }
      },
      archivist: async () => { childEntered.resolve(); await release.promise; return "Found it."; }
    }
  });
  try {
    const thread = await s.client.createThread({ entryId: "concierge" });
    const parent = await s.client.sendChatMessage(thread.id, { message: "Ask about the booking." }, { background: true });
    await childEntered.promise;
    const childId = s.events("run.started").find(({ data }) => data.agentId === "archivist")!.runId;
    const [live, liveChat] = await Promise.all([s.client.getRun(parent.id), s.client.chat(thread.id)]);
    expect.soft(liveChat.transcript.at(-1)).toMatchObject({ role: "agent", status: "running", toolCalls: [{ id: "ask-1", ok: null }] });
    expect.soft(live).toMatchObject({ status: "running", pendingAsks: [{ callId: "ask-1", agentId: "archivist", runId: childId }] });
    expect.soft(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunView" }, live, { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    await expect(s.client.getRun(childId)).resolves.toMatchObject({ status: "running", askedBy: { runId: parent.id, callId: "ask-1" } });

    await parentContinued.promise;
    const tree = await getRunTraceTree(s.client, parent.id);
    expect(tree.askedRuns).toMatchObject([
      { askCallId: "ask-1", toRunId: childId, status: "timed_out" },
      { askCallId: "ask-2", toRunId: "refused:ask-2", status: "refused" },
    ]);
    const [detail, laterChat] = await Promise.all([s.client.getRun(parent.id), s.client.chat(thread.id)]);
    expect(laterChat.transcript.at(-1)).toMatchObject({ role: "agent", status: "running", toolCalls: [
      { id: "ask-1", ok: true, ask: { status: "timed_out" } }, { id: "ask-2", ok: false, error: null, ask: { status: "refused" } },
      { id: "ask-3", ok: false, error: null, ask: { status: "not_sent" } }
    ] });
    expect(detail).not.toHaveProperty("pendingAsks");
    expect(detail).toMatchObject({ status: "running", askCalls: [
      { callId: "ask-1", ask: { status: "timed_out", open: true, runId: childId } },
      { callId: "ask-2", ask: { status: "refused", runId: null } },
      { callId: "ask-3", ask: { status: "not_sent", runId: null } }
    ] });
    if (contentLane === "local") expect(detail.askCalls?.[0]?.result).not.toHaveProperty("runId");
    else expect(detail.askCalls?.[0]).not.toHaveProperty("result");
  } finally {
    release.resolve();
    await s.close();
  }
}, 10_000);
