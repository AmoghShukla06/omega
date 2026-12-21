// step 3: a refusal by the asked agent's settings names who manages them (askPolicy.contact), on a line of its own
// before the Detail line, and the result and the agent.ask.refused event carry the same text.
import { describe, expect, it } from "vitest";
import {
  askAgentAdmission,
  createAskAgentTools,
  type AskAgentCaller,
  type AskAgentDirectory,
  type AskAgentTarget,
  type JsonObject,
  type ToolExecutionContext
} from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";

const caller = (): AskAgentCaller => ({ agentId: "trip-planner", agentName: "Trip Planner", runId: "run_x", traceId: "trace_x", sessionId: "s", depth: 0, chain: ["trip-planner"] });
const payroll = (policy: JsonObject): AskAgentTarget => ({ id: "payroll", name: "Payroll", askPolicy: policy as unknown as AskAgentTarget["askPolicy"] });
const DANA = "Dana Okafor (Finance)";

describe("ask_refused_by_target names askPolicy.contact", () => {
  it("a list with a contact: the contact manages who can ask Payroll and can add the caller", () => {
    expect(askAgentAdmission(caller(), payroll({ from: ["finance-lead"], contact: DANA }), { made: 1, maxPerRun: 2 })?.message).toBe(
      "Payroll's settings refused this ask: they don't list Trip Planner, so Payroll didn't run or see the question.\n" +
      "Dana Okafor (Finance) manages who can ask Payroll and can add Trip Planner.\n" +
      "Detail: ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner)."
    );
  });

  it("from none with a contact: the contact manages who can ask Payroll, with no offer to add the caller", () => {
    expect(askAgentAdmission(caller(), payroll({ from: "none", contact: DANA }), { made: 0, maxPerRun: 2 })?.message).toBe(
      "Payroll's settings refused this ask: they take no asks from other agents, so Payroll didn't run or see the question.\n" +
      "Dana Okafor (Finance) manages who can ask Payroll.\n" +
      "Detail: ask_refused_by_target; not counted, asks sent for this request: still 0 of 2; setting: Payroll's askPolicy.from."
    );
  });

  it("REGRESSION GUARD: without a usable contact there is no 'manages' line", () => {
    for (const contact of [undefined, "", "D".repeat(201), 42]) {
      const message = askAgentAdmission(caller(), payroll({ from: ["finance-lead"], ...(contact !== undefined ? { contact } : {}) }))?.message;
      expect(message, JSON.stringify(contact)).toBe(
        "Payroll's settings refused this ask: they don't list Trip Planner, so Payroll didn't run or see the question.\nDetail: ask_refused_by_target; setting: Payroll's askPolicy.from (add trip-planner)."
      );
    }
  });

  it("the tool's result and the agent.ask.refused event carry the same message, and the event names the contact", async () => {
    const trace = new InMemoryTraceSink();
    const targets = [payroll({ from: ["finance-lead"], contact: DANA })];
    const directory: AskAgentDirectory = { resolve: (ref) => targets.filter((target) => target.id === ref), run: async () => ({ status: "done", answer: "unused" }) };
    const [ask] = createAskAgentTools({ directory, trace, limits: { maxPerRun: 2 } });
    const context = { agent: { id: "trip-planner", name: "Trip Planner" }, runId: "run_refusal_contact", traceId: "trace_rc", sessionId: "s" } as unknown as ToolExecutionContext;
    const result = await ask!.execute({ agent: "payroll", request: "What is the travel allowance?" }, context) as JsonObject;
    expect(result).toMatchObject({ status: "refused", code: "ask_refused_by_target", agent: { id: "payroll", name: "Payroll" } });
    expect(String(result.message).split("\n")[1]).toBe("Dana Okafor (Finance) manages who can ask Payroll and can add Trip Planner.");
    const [event] = trace.events.filter((entry) => entry.kind === "agent.ask.refused");
    expect(event!.data).toMatchObject({ reason: result.message, toContact: DANA });
  });
});

describe("refusalSummary: one line for a person on why a policy refusal was not sent and whom to contact", () => {
  const SAM = "Sam Ito (Platform)";
  const ask = async (policy: JsonObject, appContact?: string): Promise<JsonObject> => {
    const targets = [payroll(policy)];
    const directory: AskAgentDirectory = { resolve: (ref) => targets.filter((target) => target.id === ref), run: async () => ({ status: "done", answer: "unused" }) };
    const [tool] = createAskAgentTools({ directory, limits: { maxPerRun: 2 }, ...(appContact === undefined ? {} : { contact: appContact }) });
    const context = { agent: { id: "trip-planner", name: "Trip Planner" }, runId: "run_refusal_summary", traceId: "trace_rs", sessionId: "s" } as unknown as ToolExecutionContext;
    return await tool!.execute({ agent: "payroll", request: "What is the travel allowance?" }, context) as JsonObject;
  };

  it.each([
    ["the target's contact over the app's", { from: ["finance-lead"], contact: DANA }, SAM, DANA],
    ["the app's contact when the target names none", { from: ["finance-lead"] }, SAM, SAM],
    ["the app owner when neither names one", { from: "none" }, undefined, "the app owner"]
  ] as const)("names %s", async (_name, policy, appContact, contact) => {
    const result = await ask(policy as unknown as JsonObject, appContact);
    expect(result).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
    expect(result.refusalSummary).toBe(`Not sent · Payroll's settings don't allow Trip Planner to ask. Contact ${contact} to request access.`);
    // The detailed message keeps its words.
    expect(String(result.message)).toMatch(/^Payroll's settings refused this ask: /);
  });

  it("the model's copy of the result leaves the summary out: it reads the message and the next step", async () => {
    const targets = [payroll({ from: ["finance-lead"], contact: DANA })];
    const directory: AskAgentDirectory = { resolve: (ref) => targets.filter((target) => target.id === ref), run: async () => ({ status: "done", answer: "unused" }) };
    const [tool] = createAskAgentTools({ directory, limits: { maxPerRun: 2 } });
    const context = { agent: { id: "trip-planner", name: "Trip Planner" }, runId: "run_refusal_model", traceId: "trace_rm", sessionId: "s" } as unknown as ToolExecutionContext;
    const result = await tool!.execute({ agent: "payroll", request: "What is the travel allowance?" }, context) as JsonObject;
    expect(typeof result.refusalSummary).toBe("string");
    const forModel = tool!.projectResultForModel!(result) as JsonObject;
    expect(forModel).not.toHaveProperty("refusalSummary");
    expect(forModel).toHaveProperty("nextStep");
  });

  it("other refusals carry no summary", async () => {
    const targets = [payroll({ from: "workspace" })];
    const directory: AskAgentDirectory = { resolve: (ref) => targets.filter((target) => target.id === ref), run: async () => ({ status: "done", answer: "unused" }) };
    const [tool] = createAskAgentTools({ directory, limits: { maxPerRun: 2 } });
    const context = { agent: { id: "trip-planner", name: "Trip Planner" }, runId: "run_refusal_other", traceId: "trace_ro", sessionId: "s" } as unknown as ToolExecutionContext;
    const unknown = await tool!.execute({ agent: "nobody", request: "Hello?" }, context) as JsonObject;
    expect(unknown).toMatchObject({ status: "refused", code: "ask_unknown_agent" });
    expect(unknown).not.toHaveProperty("refusalSummary");
  });
});
