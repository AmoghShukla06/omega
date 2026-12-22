/**
 * Cookbook 45: a triage desk that hands each conversation to the right specialist.
 *
 * A front-desk agent reads the customer's message and hands the conversation to a billing or a
 * security specialist with the reserved `omega_handoff` tool. `app.run(..., { maxHandoffs })` routes
 * the handoff: the specialist runs next, with the conversation so far. The security route is marked
 * `requireApproval`, so the app refuses to route it and says why; the recipe then asks an operator
 * and, only on a yes, runs the specialist itself with the same transcript.
 *
 * Keyless by default: one scripted model plays all three agents. With OMEGA_LIVE_MODEL=<vendor>:<model> (or
 * OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) the refund conversation runs on that model: triage hands off to billing (with headroom for ask_agent consultation).
 *
 *     node examples/cookbook/45-triage-handoff-desk/index.mjs
 */
import { agent, createOmega, OMEGA_HANDOFF_TOOL_NAME } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted } from "@omega/core/testing";

// 1. Three agents. Only triage declares `handoffs`, so only triage is offered omega_handoff, and
//    only with these two targets. The policy on the security route makes app.run refuse to route it.
export const TRIAGE_INSTRUCTIONS =
  "You are the front desk of a software company. Never solve the problem yourself. " +
  "Hand billing questions (charges, refunds, invoices) to billing and account-security problems " +
  "(hacked accounts, unknown logins) to security with omega_handoff, giving a one-line reason.";
export const BILLING_INSTRUCTIONS =
  "You are the billing specialist. Policy: a duplicate charge is refunded in full within 5 business days; " +
  "any other refund needs a manager. Answer the customer in two sentences.";
export const SECURITY_INSTRUCTIONS =
  "You are the account-security specialist. Lock the account, tell the customer it is locked, " +
  "and tell them to reset their password from the email we sent. Answer in two sentences.";

export function createDeskAgents(model) {
  return {
    triage: agent({
      id: "triage",
      name: "Triage desk",
      instructions: TRIAGE_INSTRUCTIONS,
      model: model.id,
      handoffs: ["billing", "security"],
      handoffPolicies: [{ toAgentId: "security", requireApproval: true, purpose: "account takeover" }]
    }),
    billing: agent({ id: "billing", name: "Billing", instructions: BILLING_INSTRUCTIONS, model: model.id }),
    security: agent({ id: "security", name: "Security", instructions: SECURITY_INSTRUCTIONS, model: model.id })
  };
}

// 2. The scripted model. All three agents share one provider, so each turn reads request.agent.id
//    to know who is asking. Triage picks a target from the customer's words. The specialists'
//    replies are fixed; the test checks what each of them was shown.
const SPECIALIST_REPLIES = {
  billing: "A duplicate charge is refunded in full: you will see the money back within 5 business days.",
  security: "Your account is locked. Reset your password from the email we just sent you."
};

export function deskTurn(request) {
  const { id } = request.agent;
  if (id === "triage") {
    const question = request.messages.find((message) => message.role === "user")?.content ?? "";
    const target = /hack|login|password/i.test(question) ? "security" : "billing";
    const reason = target === "security" ? "possible account takeover" : "customer reports a duplicate charge";
    const toolCalls = [{ id: "handoff_1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: target, reason } }];
    return { content: "Let me pass you to the right team.", toolCalls };
  }
  const reply = SPECIALIST_REPLIES[id];
  if (reply === undefined) throw new Error(`No scripted turn for agent ${id}`);
  return { content: reply };
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-desk", turns: [deskTurn, deskTurn] }, maxCalls: 6 });
}

// 3. Run the desk. maxHandoffs is how many hops app.run may route in one call (unset: one per
//    registered agent; 0 only reports a requested handoff on result.handoff). One hop is enough for a desk.
export async function runDesk({ question, model = createModel(), maxHandoffs = 1, approveEscalation, signal } = {}) {
  const agents = createDeskAgents(model);
  const app = createOmega({ providers: [model], agents: [agents.triage, agents.billing, agents.security] });
  const first = await app.run("triage", question, { maxHandoffs, ...(signal !== undefined ? { signal } : {}) });

  // 4. This run passes no approveHandoff, so the requireApproval route is not routed: it returns
  //    triage's run with metadata.handoffBlocked, and your code owns the approval. On a yes, run the
  //    target yourself with the transcript so far, the way app.run builds a routed hop.
  const blocked = first.metadata?.handoffBlocked;
  if (blocked === undefined || approveEscalation === undefined) return { result: first, blocked };
  const approved = (await approveEscalation({ question, ...blocked })) === true;
  if (!approved) return { result: first, blocked, approved };
  const escalated = await app.run(blocked.toAgentId, `Continue this task. Approved handoff: ${first.handoff.reason}`, {
    history: first.messages.filter((message) => message.role !== "system"),
    ...(signal !== undefined ? { signal } : {})
  });
  return { result: escalated, blocked, approved, blockedRun: first };
}

function printRun(label, { result, blocked, approved, blockedRun }) {
  const chain = result.metadata?.handoffChain ?? [result.agentId];
  const route = blockedRun !== undefined ? `${blockedRun.agentId} -> ${result.agentId} (routed by the recipe)` : chain.join(" -> ");
  console.log(`${label}: ${route}`);
  if (blocked !== undefined) console.log(`  blocked: ${blocked.reason}`);
  if (approved !== undefined) console.log(`  operator approved: ${approved}`);
  console.log(`  ${result.agentId}: ${result.content}`);
}

if (isMain(import.meta.url)) {
  printRun("refund", await runDesk({ question: "I was charged twice for my May invoice. Can I get a refund?" }));
  if (isLive()) {
    console.log("(live mode stops here: the escalation below needs two more model calls)");
  } else {
    const question = "Someone hacked my account and changed the login email.";
    printRun("escalation, operator says no", await runDesk({ question, approveEscalation: () => false }));
    printRun("escalation, operator says yes", await runDesk({ question, approveEscalation: () => true }));
  }
}
