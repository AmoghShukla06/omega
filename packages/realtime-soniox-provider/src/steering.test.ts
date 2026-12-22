// The steering tools against a real Omega app: an in-process model, a tool that waits on a gate, and the run tracker
// as the app's trace sink. No network.
import { agent, createOmega, defineTool, InMemoryTraceSink } from "@omega/core";
import type { Message, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { describe, expect, it } from "vitest";

import { createOmegaRunTracker, createOmegaSonioxOmnioSteeringTools } from "./steering.js";
import type {
  OmegaSonioxOmnioEvent,
  OmegaSonioxOmnioSession,
  OmegaSonioxOmnioToolContext,
} from "./session.js";

const textOf = (content: Message["content"]): string =>
  typeof content === "string" ? content : JSON.stringify(content);
const hasTool = (request: ModelRequest): boolean => request.messages.some((m) => m.role === "tool");

function gate() {
  let open!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  return { open, opened, reached, entered };
}

function researcherApp(trace: ReturnType<typeof createOmegaRunTracker>) {
  const g = gate();
  const research = defineTool({
    name: "search_market",
    description: "Search the market.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      g.entered();
      await g.opened;
      return "three vendors found";
    },
  });
  const model = functionModel({
    id: "m",
    respond: (request) =>
      hasTool(request)
        ? "Report done."
        : { content: "", toolCalls: [{ id: "t1", name: "search_market", arguments: {} }] },
  });
  const app = createOmega({
    providers: [model],
    trace,
    autoTracing: false,
    agents: [
      agent({
        id: "researcher",
        name: "Researcher",
        instructions: "Research the market.",
        model: "m",
        tools: [research],
      }),
    ],
  });
  return { app, model, gate: g };
}

function toolContext(events: OmegaSonioxOmnioEvent[]): OmegaSonioxOmnioToolContext {
  const session = {
    sendEvent: (event: OmegaSonioxOmnioEvent) => {
      events.push(event);
    },
  } as unknown as OmegaSonioxOmnioSession;
  return { callId: "call_steer_1", signal: new AbortController().signal, session };
}

describe("steering tools", () => {
  it("queue a steer at once, the run folds it into its next model request, and the outcome arrives as a system event", async () => {
    const recorded = new InMemoryTraceSink();
    const tracker = createOmegaRunTracker(recorded);
    const { app, model, gate: g } = researcherApp(tracker);
    const [list, steer] = createOmegaSonioxOmnioSteeringTools({ runs: tracker.runs });
    const running = app.run("researcher", "Compare the vendors.");
    await g.reached;

    const runs = JSON.parse(await list!.run({}, toolContext([]))) as {
      runs: Array<{ run_id: string; agent_id: string; agent_name: string }>;
    };
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]).toMatchObject({ agent_id: "researcher", agent_name: "Researcher" });
    const runId = runs.runs[0]!.run_id;

    const events: OmegaSonioxOmnioEvent[] = [];
    const answer = JSON.parse(
      await steer!.run({ message: "Focus on pricing, skip the history." }, toolContext(events)),
    ) as Record<string, string>;
    expect(answer).toMatchObject({ status: "queued", run_id: runId, agent_id: "researcher" });
    expect(events).toEqual([]);

    g.open();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = model.requests[1]!;
    expect(second.messages.map((m) => textOf(m.content)).join("\n")).toContain(
      "[steer from user via Soniox Omnio] Focus on pricing, skip the history.",
    );
    expect(events).toEqual([
      {
        source: "system",
        content: `Omega steer delivered: run ${runId} (Researcher) read the message before model step 2, after tool search_market.`,
      },
    ]);
    expect(tracker.runs()).toEqual([]);
    expect(recorded.events.some((e) => e.kind === "run.steer.delivered")).toBe(true);
  });

  it("refuses an empty message, an unknown run, and an unnamed run when none or several are working", async () => {
    const [, steer] = createOmegaSonioxOmnioSteeringTools({
      runs: () => [
        { runId: "run_a", agentId: "researcher" },
        { runId: "run_b", agentId: "writer", agentName: "Writer" },
      ],
      from: "user:ada",
    });
    const context = toolContext([]);
    await expect(async () => steer!.run({ message: "  " }, context)).rejects.toThrow(
      "message is empty.",
    );
    await expect(async () =>
      steer!.run({ message: "Stop.", run_id: "run_x" }, context),
    ).rejects.toThrow("Run run_x is not working now.");
    await expect(async () => steer!.run({ message: "Stop." }, context)).rejects.toThrow(
      "Name the run: 2 runs are working",
    );
    const [, none] = createOmegaSonioxOmnioSteeringTools({ runs: () => [] });
    await expect(async () => none!.run({ message: "Stop." }, context)).rejects.toThrow(
      "Name the run: 0 runs are working",
    );
  });

  it("reports not running when the run ended between the list and the steer", async () => {
    const events: OmegaSonioxOmnioEvent[] = [];
    const [, steer] = createOmegaSonioxOmnioSteeringTools({
      runs: () => [{ runId: "run_gone", agentId: "researcher" }],
    });
    await steer!.run({ message: "Stop." }, toolContext(events));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual([
      { source: "system", content: "Omega steer not delivered: run run_gone is not running." },
    ]);
  });
});
