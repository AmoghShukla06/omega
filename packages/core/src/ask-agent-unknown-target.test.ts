// fi-sec P3 F2: an ask result's agent is run state, so it holds only an agent the directory resolved. An ask whose
// target did not resolve to one agent records the fixed marker { id: "unknown", name: "unknown agent" }; the text the model
// passed is content, cut at 200 characters, and appears only in the message.
import { describe, expect, it } from "vitest";
import {
  askOutcome,
  createAskAgentTools,
  type AskAgentDirectory,
  type AskAgentTarget,
  type JsonObject,
  type ToolExecutionContext
} from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";

const MARKER = { id: "unknown", name: "unknown agent" };
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;

function bench(targets: readonly AskAgentTarget[]) {
  const trace = new InMemoryTraceSink();
  const directory: AskAgentDirectory = {
    resolve: (ref) => targets.filter((target) => target.id === ref || target.name === ref),
    run: async (asked) => ({ status: "done", answer: `${asked.name} answers.` })
  };
  const [ask, collect] = createAskAgentTools({ directory, trace });
  const context = { agent: { id: "concierge", name: "Concierge" }, runId: `run_unknown_${Math.random().toString(36).slice(2, 8)}`, traceId: "trace_u", sessionId: "s" } as unknown as ToolExecutionContext;
  return {
    trace,
    send: async (args: JsonObject) => json(await ask!.execute(args, context)),
    collectOf: async (args: JsonObject) => json(await collect!.execute(args, context))
  };
}

describe("an ask's agent holds only a resolved agent", () => {
  it("an ask to a 10k-character agent name records the marker, not the raw text", async () => {
    const lab = bench([{ id: "archivist", name: "Archivist" }]);
    const raw = "Z".repeat(10_000);
    const result = await lab.send({ agent: raw, request: "Hello?" });
    expect(result).toMatchObject({ status: "refused", agent: MARKER });
    const outcome = askOutcome("ask_agent", result);
    expect(outcome).toMatchObject({ agentId: "unknown", agentName: "unknown agent" });
    expect(JSON.stringify(result)).not.toContain("Z".repeat(201));
    expect(String(result.message)).toContain("Z".repeat(200));
    for (const event of lab.trace.events) expect(JSON.stringify(event.data), event.kind).not.toContain("Z".repeat(201));
    const [refused] = lab.trace.events.filter((event) => event.kind === "agent.ask.refused");
    expect(refused!.data).toMatchObject({ toAgentId: "unknown", toAgentName: "unknown agent" });
  });

  it("an unknown agent of a short name records the marker, and the message names what was asked for", async () => {
    const lab = bench([{ id: "archivist", name: "Archivist" }]);
    const result = await lab.send({ agent: "Nobody Here", request: "Hello?" });
    expect(result).toMatchObject({ status: "refused", code: "ask_unknown_agent", agent: MARKER });
    expect(String(result.message)).toContain("No agent of this workspace is called Nobody Here.");
  });

  it("a name two agents share records the marker; the message lists their ids", async () => {
    const lab = bench([{ id: "scribe-a", name: "Scribe" }, { id: "scribe-b", name: "Scribe" }]);
    const result = await lab.send({ agent: "Scribe", request: "Hello?" });
    expect(result).toMatchObject({ status: "refused", code: "ask_ambiguous_agent", agent: MARKER });
    expect(String(result.message)).toBe("More than one agent is called Scribe: scribe-a, scribe-b. Ask by id.");
  });

  it("an invalid request records the marker even when the agent argument names a real agent", async () => {
    const lab = bench([{ id: "archivist", name: "Archivist" }]);
    const result = await lab.send({ agent: "archivist", request: "" });
    expect(result).toMatchObject({ status: "refused", code: "ask_invalid_request", agent: MARKER });
  });

  it("ask_agent_result of an unknown 10k-character askId records the marker and cuts the askId at 200 characters", async () => {
    const lab = bench([{ id: "archivist", name: "Archivist" }]);
    const raw = "ask_" + "Q".repeat(10_000);
    const result = await lab.collectOf({ askId: raw });
    expect(result).toMatchObject({ status: "refused", code: "ask_unknown_handle", agent: MARKER });
    expect(String(result.askId)).toHaveLength(200);
    expect(askOutcome("ask_agent_result", result)).toMatchObject({ agentId: "unknown", agentName: "unknown agent" });
  });

  it("askOutcome keeps at most 200 characters of a result's agent id and name (a host's own ask_agent tool can return any text)", () => {
    const outcome = askOutcome("ask_agent", { askId: "ask_1", status: "refused", code: "ask_unknown_agent", agent: { id: "I".repeat(10_000), name: "N".repeat(10_000) } });
    expect(outcome).toMatchObject({ status: "refused", agentId: "I".repeat(200), agentName: "N".repeat(200) });
    expect(askOutcome("ask_agent", { askId: "ask_2", status: "done", agent: { id: "archivist", name: "Archivist" } })).toMatchObject({ agentId: "archivist", agentName: "Archivist" });
  });
});
