// Keyless test for cookbook 45. Run: node --test examples/cookbook/45-triage-handoff-desk/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { agent, createOmega, OMEGA_HANDOFF_TOOL_NAME, tool } from "@omega/core";
import { scriptedModel, withCallBudget } from "@omega/core/testing";
import { BILLING_INSTRUCTIONS, createDeskAgents, createModel, deskTurn, runDesk, SECURITY_INSTRUCTIONS } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const REFUND = "I was charged twice for my May invoice. Can I get a refund?";
const HACKED = "Someone hacked my account and changed the login email.";
const toolNames = (request) => request.tools.map((schema) => schema.name);
const roles = (messages) => messages.map((message) => message.role);

test("a refund question is routed triage -> billing, and billing is shown the whole conversation", async () => {
  const model = createModel();
  const { result } = await runDesk({ question: REFUND, model });

  assert.equal(model.calls, 2);
  const [triageCall, billingCall] = model.requests;

  // Triage declares handoffs, so it is offered omega_handoff (limited to its two targets) alongside
  // the multi-agent app's default ask_agent / ask_agent_result tools.
  assert.equal(triageCall.agent.id, "triage");
  assert.deepEqual(toolNames(triageCall), ["ask_agent", "ask_agent_result", OMEGA_HANDOFF_TOOL_NAME]);
  const handoffSchema = triageCall.tools.find((schema) => schema.name === OMEGA_HANDOFF_TOOL_NAME).inputSchema;
  assert.deepEqual(handoffSchema.properties.agent.enum, ["billing", "security"]);
  assert.deepEqual(handoffSchema.required, ["agent", "reason"]);

  // The hop is a fresh run of billing: its own system prompt, no handoff tool, and triage's turns carried over.
  assert.equal(billingCall.agent.id, "billing");
  assert.deepEqual(toolNames(billingCall), ["ask_agent", "ask_agent_result"]);
  assert.deepEqual(roles(billingCall.messages), ["system", "user", "assistant", "tool", "user"]);
  assert.equal(billingCall.messages[0].content, BILLING_INSTRUCTIONS);
  assert.equal(billingCall.messages[1].content, REFUND);
  assert.deepEqual(billingCall.messages[2].toolCalls.map((call) => [call.name, call.arguments]), [
    [OMEGA_HANDOFF_TOOL_NAME, { agent: "billing", reason: "customer reports a duplicate charge" }]
  ]);
  assert.deepEqual(JSON.parse(billingCall.messages[3].content), {
    ok: true,
    handoff: { toAgentId: "billing", reason: "customer reports a duplicate charge" }
  });
  assert.equal(billingCall.messages[4].content, `Continue this task. Handoff context: customer reports a duplicate charge\n\nOriginal request: ${REFUND}`);

  // The result is billing's run, with the route recorded on metadata.handoffChain.
  assert.equal(result.agentId, "billing");
  assert.deepEqual(result.metadata.handoffChain, ["triage", "billing"]);
  assert.equal(result.handoff, undefined);
  assert.equal(result.content, "A duplicate charge is refunded in full: you will see the money back within 5 business days.");
  // Only the last hop's tool results come back. Triage's omega_handoff result survives in messages.
  assert.deepEqual(result.toolResults, []);
  assert.ok(result.messages.some((message) => message.role === "tool" && message.name === OMEGA_HANDOFF_TOOL_NAME));
});

test("with the default maxHandoffs (0) the handoff is only reported, and billing never runs", async () => {
  const model = createModel();
  const { result } = await runDesk({ question: REFUND, model, maxHandoffs: 0 });

  assert.equal(model.calls, 1);
  assert.equal(result.agentId, "triage");
  assert.deepEqual(result.handoff, { toAgentId: "billing", reason: "customer reports a duplicate charge" });
  assert.equal(result.metadata?.handoffChain, undefined);
  assert.equal(result.content, "Let me pass you to the right team.");
  assert.deepEqual(result.toolResults.map((item) => [item.name, item.ok]), [[OMEGA_HANDOFF_TOOL_NAME, true]]);
});

test("the approval-gated security route is refused by app.run, even with maxHandoffs to spare", async () => {
  const model = createModel();
  const { result, blocked } = await runDesk({ question: HACKED, model, maxHandoffs: 3 });

  assert.equal(model.calls, 1);
  assert.deepEqual(model.requests.map((request) => request.agent.id), ["triage"]);
  assert.equal(result.agentId, "triage");
  assert.deepEqual(result.handoff, { toAgentId: "security", reason: "possible account takeover" });
  assert.deepEqual(result.metadata.handoffBlocked, blocked);
  assert.equal(blocked.toAgentId, "security");
  assert.equal(
    blocked.reason,
    "Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }."
  );
  assert.equal(result.metadata.handoffChain, undefined);
});

test("an operator who says no keeps the conversation at triage; security's model is never called", async () => {
  const model = createModel();
  const asked = [];
  const outcome = await runDesk({ question: HACKED, model, approveEscalation: (request) => (asked.push(request), false) });

  assert.deepEqual(asked, [{ question: HACKED, toAgentId: "security", reason: outcome.blocked.reason }]);
  assert.equal(outcome.approved, false);
  assert.equal(outcome.result.agentId, "triage");
  assert.equal(model.calls, 1);
});

test("an operator who says yes gets security, run with the same transcript a routed hop would carry", async () => {
  const model = createModel();
  const outcome = await runDesk({ question: HACKED, model, approveEscalation: () => true });

  assert.equal(outcome.approved, true);
  assert.equal(model.calls, 2);
  const securityCall = model.requests[1];
  assert.equal(securityCall.agent.id, "security");
  assert.deepEqual(roles(securityCall.messages), ["system", "user", "assistant", "tool", "user"]);
  assert.equal(securityCall.messages[0].content, SECURITY_INSTRUCTIONS);
  assert.equal(securityCall.messages[1].content, HACKED);
  assert.equal(securityCall.messages[4].content, "Continue this task. Approved handoff: possible account takeover");
  assert.equal(outcome.result.agentId, "security");
  assert.equal(outcome.result.content, "Your account is locked. Reset your password from the email we just sent you.");
  assert.equal(outcome.blockedRun.agentId, "triage");
});

test("a handoff to an agent outside the allowlist fails as a tool result, and triage has to answer", async () => {
  const model = scriptedModel({
    id: "scripted-desk",
    turns: [
      { content: "", toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "admin", reason: "wants an admin" } }] },
      (request) => {
        assert.equal(request.agent.id, "triage");
        return { content: "I can't reach an admin; billing or security can help you." };
      }
    ]
  });
  const { result } = await runDesk({ question: "Get me an admin.", model });

  assert.equal(model.calls, 2);
  assert.equal(result.agentId, "triage");
  assert.equal(result.handoff, undefined);
  assert.equal(result.metadata?.handoffChain, undefined);
  const [rejected] = result.toolResults;
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, "Handoff target is missing or not in the agent's handoffs allowlist, or payload is not a plain JSON object within 16 KiB and eight container levels.");
  // The model was shown the refusal before it answered.
  const shown = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.deepEqual(shown, [{ ok: false, error: "Handoff target is missing or not in the agent's handoffs allowlist, or payload is not a plain JSON object within 16 KiB and eight container levels." }]);
});

test("the caller's AbortSignal reaches the routed hop's model call (fix F-063)", async () => {
  const controller = new AbortController();
  const model = createModel();
  await runDesk({ question: REFUND, model, signal: controller.signal });

  assert.deepEqual(model.requests.map((request) => [request.agent.id, request.signal === controller.signal]), [
    ["triage", true],
    ["billing", true]
  ]);
});

test("maxHandoffs is the loop guard: two agents that keep handing off stop after that many hops", async () => {
  const pingPong = (request) => {
    const other = request.agent.id === "ping" ? "pong" : "ping";
    return { content: "", toolCalls: [{ id: `h-${request.agent.id}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: other, reason: "your turn" } }] };
  };
  const model = scriptedModel({ id: "scripted-loop", turns: [pingPong, pingPong, pingPong] });
  const app = createOmega({
    providers: [model],
    agents: [
      agent({ id: "ping", name: "Ping", instructions: "Hand off to pong.", model: model.id, handoffs: ["pong"] }),
      agent({ id: "pong", name: "Pong", instructions: "Hand off to ping.", model: model.id, handoffs: ["ping"] })
    ]
  });
  const result = await app.run("ping", "start", { maxHandoffs: 2 });

  assert.equal(model.calls, 3);
  assert.deepEqual(result.metadata.handoffChain, ["ping", "pong", "ping"]);
  // The third handoff was requested but not routed: it is still on the result.
  assert.deepEqual(result.handoff, { toAgentId: "pong", reason: "your turn" });
});

test("in an app of several agents, an agent with no tools key is offered only its handoff tool, and tools: \"all\" offers every registered tool", async () => {
  // Give billing a refund tool. Triage has no `tools` key, and the app has more than one agent, so
  // the runtime offers triage no registered tool, only `omega_handoff`. `tools: "all"` opts it into
  // every registered tool, billing's included; see "Limits" in the README.
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an order in full.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }) => ({ refunded: orderId })
  });
  const model = scriptedModel({ id: "scripted-desk", turns: [deskTurn] });
  const desk = createDeskAgents(model);
  assert.equal(desk.triage.spec.tools, undefined);
  const billing = agent({ id: "billing", name: "Billing", instructions: BILLING_INSTRUCTIONS, model: model.id, tools: [issueRefund] });
  const app = createOmega({ providers: [model], agents: [desk.triage, billing, desk.security] });
  await app.run("triage", REFUND, { maxHandoffs: 0 });

  assert.deepEqual(toolNames(model.requests[0]), ["ask_agent", "ask_agent_result", OMEGA_HANDOFF_TOOL_NAME]);

  const openModel = scriptedModel({ id: "scripted-desk", turns: [deskTurn] });
  const openDesk = createDeskAgents(openModel);
  const openTriage = agent({ ...openDesk.triage.spec, tools: "all" });
  const openBilling = agent({ id: "billing", name: "Billing", instructions: BILLING_INSTRUCTIONS, model: openModel.id, tools: [issueRefund] });
  const openApp = createOmega({ providers: [openModel], agents: [openTriage, openBilling, openDesk.security] });
  await openApp.run("triage", REFUND, { maxHandoffs: 0 });

  assert.deepEqual(toolNames(openModel.requests[0]), ["issue_refund", "ask_agent", "ask_agent_result", OMEGA_HANDOFF_TOOL_NAME]);
});

test("an agent built with tools: [] is offered only its handoff tool, and a forced call to billing's tool is refused (W-004)", async () => {
  const refunds = [];
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an order in full.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }) => {
      refunds.push(orderId);
      return { refunded: orderId };
    }
  });
  // The model tries the refund tool from triage, whether it was offered or not, then answers.
  const forced = { content: "", toolCalls: [{ id: "refund_1", name: "issue_refund", arguments: { orderId: "INV-5" } }] };
  const model = scriptedModel({ id: "scripted-desk", turns: [forced, "I cannot refund that myself."] });
  const desk = createDeskAgents(model);
  const triage = agent({ ...desk.triage.spec, tools: [] });
  assert.deepEqual(triage.spec.tools, []);
  const billing = agent({ id: "billing", name: "Billing", instructions: BILLING_INSTRUCTIONS, model: model.id, tools: [issueRefund] });
  const app = createOmega({ providers: [model], agents: [triage, billing, desk.security] });
  const result = await app.run("triage", REFUND, { maxHandoffs: 1 });

  assert.deepEqual(toolNames(model.requests[0]), ["ask_agent", "ask_agent_result", OMEGA_HANDOFF_TOOL_NAME]);
  assert.deepEqual(result.toolResults.map((item) => [item.name, item.ok, item.error]), [
    ["issue_refund", false, "tool 'issue_refund' is not permitted for agent 'triage' (not in its runtime tool allowlist)."]
  ]);
  assert.deepEqual(refunds, []);
});

test("a handoff to an allowlisted agent the app does not have is reported on metadata.handoffBlocked (W-036)", async () => {
  // Security is in triage's allowlist but not registered on this app.
  const model = createModel();
  const desk = createDeskAgents(model);
  const app = createOmega({ providers: [model], agents: [desk.triage, desk.billing] });
  const result = await app.run("triage", HACKED, { maxHandoffs: 2 });

  assert.equal(model.calls, 1);
  assert.equal(result.agentId, "triage");
  assert.deepEqual(result.handoff, { toAgentId: "security", reason: "possible account takeover" });
  assert.deepEqual(result.metadata.handoffBlocked, {
    toAgentId: "security",
    reason: "Handoff target security is not registered on this app; app.run does not route it. Register security in createOmega({ agents: [...] }) before rerunning."
  });
  assert.equal(result.metadata.handoffChain, undefined);
});

test("live-mode wiring: the refund route fits the live budget of two calls, and a third call is refused", async () => {
  // In live mode createModel() returns withCallBudget(<Vertex provider>, { maxCalls: 2 }). This wraps the
  // scripted model the same way, with no model call.
  delete process.env.OMEGA_LIVE_SPEND_LOG;
  const model = withCallBudget(scriptedModel({ id: "scripted-desk", turns: [deskTurn, deskTurn, deskTurn] }), { maxCalls: 2 });
  const { result } = await runDesk({ question: REFUND, model });
  assert.equal(model.calls, 2);
  assert.deepEqual(result.metadata.handoffChain, ["triage", "billing"]);
  // The escalation needs two more calls, which is why the live run skips it.
  await assert.rejects(runDesk({ question: HACKED, model, approveEscalation: () => true }), /Live call budget: .* may make at most 2 model call\(s\); refusing call 3\./);
});

test("live-mode wiring: triage consulting billing via ask_agent before handing off fits within maxCalls 6, and a 7th call is refused", async () => {
  delete process.env.OMEGA_LIVE_SPEND_LOG;
  // Simulate a live model (such as qwen3-coder) making two ask_agent consultations (ask + billing answer x2 = 4 calls) plus handoff + billing reply (2 calls) = 6 total calls.
  let step = 0;
  const askThenHandoffTurn = (request) => {
    step += 1;
    if (request.agent.id === "triage") {
      if (step === 1 || step === 3) {
        return {
          content: "",
          toolCalls: [{ id: `ask_${step}`, name: "ask_agent", arguments: { agent: "billing", request: "Does a duplicate invoice qualify for a full refund?" } }]
        };
      }
      return {
        content: "Passing to billing now.",
        toolCalls: [{ id: "handoff_1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "customer reports a duplicate charge" } }]
      };
    }
    if (request.agent.id === "billing") {
      return { content: "A duplicate charge is refunded in full: you will see the money back within 5 business days." };
    }
    throw new Error(`Unexpected agent ${request.agent.id}`);
  };
  const budgeted = withCallBudget(
    scriptedModel({ id: "scripted-qwen-desk", turns: [askThenHandoffTurn, askThenHandoffTurn, askThenHandoffTurn, askThenHandoffTurn, askThenHandoffTurn, askThenHandoffTurn, askThenHandoffTurn] }),
    { maxCalls: 6 }
  );
  const { result } = await runDesk({ question: REFUND, model: budgeted });
  assert.equal(budgeted.calls, 6);
  assert.deepEqual(result.metadata.handoffChain, ["triage", "billing"]);
  await assert.rejects(
    runDesk({ question: HACKED, model: budgeted, approveEscalation: () => true }),
    /Live call budget: .* may make at most 6 model call\(s\); refusing call 7\./
  );
});

test("node examples/cookbook/45-triage-handoff-desk/index.mjs prints the three conversations", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^refund: triage -> billing$/m);
  assert.match(run.stdout, /^ {2}billing: A duplicate charge is refunded in full/m);
  assert.match(run.stdout, /^escalation, operator says no: triage$/m);
  assert.match(run.stdout, /^ {2}triage: Let me pass you to the right team\.$/m);
  assert.match(run.stdout, /^escalation, operator says yes: triage -> security \(routed by the recipe\)$/m);
  assert.match(run.stdout, /^ {2}security: Your account is locked\./m);
});
