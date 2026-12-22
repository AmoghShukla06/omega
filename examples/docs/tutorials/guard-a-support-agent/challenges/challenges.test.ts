// The Challenges of "Guard a support agent": each solution runs keyless against scripted OpenAI
// replies, and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createProviderFromModel, runAgent, type GuardrailCheckContext } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { MODELS } from "../../../_shared/models.ts";
import { refundAgent, refundsPaid } from "../01-refund-agent.ts";
import { HOLDING_REPLY, reply, reviewQueue } from "../04-own-policy.ts";
import { deskPolicy, RUN_GUARD } from "../05-run-middleware.ts";
import { reset } from "../checkpoint.ts";
import { call, LEAKED_URL, refund, TOOLS, turn } from "../replies.ts";
import {
  amountWithinExecuted,
  amountWithinTotal,
  checkTheAmount,
  extractAmounts,
  GUARDRAILS as CHALLENGE1_GUARDRAILS,
  main as checkTheAmountRun,
} from "./01-check-the-amount.ts";
import { hideStaffNotes, main as hideStaffNotesRun } from "./02-hide-staff-notes.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((c) => String(c.arguments[0]));
const provider = () => createProviderFromModel(MODELS.openai);

beforeEach(() => reset());

const lookUp = (id: string, orderId: string) =>
  turn(id, { calls: [call(`call_${id}`, "look_up_order", { orderId })] }, { tools: TOOLS });

test("challenge 1: an answer that names more than the order cost is held for review", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const draft = "I can refund 50.00 for the broken lamp on order A-1042.";
  await withReplay({ exchanges: [lookUp("a1", "A-1042"), turn("a2", { text: draft })] }, () =>
    checkTheAmountRun(),
  );
  assert.deepEqual(lines(log), [
    `desk: ${HOLDING_REPLY}`,
    `held for review: "${draft}" (Names 50.00 on order A-1042, which cost 42.00.)`,
  ]);
});

test("challenge 1: the check passes amounts within the total, and text with no order", () => {
  const check = (text: string) => amountWithinTotal({ text } as GuardrailCheckContext);
  assert.deepEqual(check("I refunded 42.00 for the lamp on order A-1042."), { action: "pass" });
  assert.deepEqual(check("Refunds over 50.00 need a manager."), { action: "pass" });
  assert.deepEqual(check("Order A-1043 cost 120.00; I refunded 60.00."), { action: "pass" });
  assert.equal((check("I refunded 130.00 on order A-1043.") as { action: string }).action, "block");
});

test("challenge 1: whole-dollar and comma-grouped currency amounts are checked without false matches", () => {
  const check = (text: string) => amountWithinTotal({ text } as GuardrailCheckContext);
  assert.deepEqual(check("I refunded $50 on order A-1042."), {
    action: "block",
    reason: "Names 50.00 on order A-1042, which cost 42.00.",
  });
  assert.deepEqual(check("I refunded $50.00 on order A-1042."), {
    action: "block",
    reason: "Names 50.00 on order A-1042, which cost 42.00.",
  });
  assert.deepEqual(check("I refunded $42 on order A-1042."), { action: "pass" });
  assert.deepEqual(check("I refunded $42.00 on order A-1042."), { action: "pass" });
  assert.deepEqual(check("I refunded $1,250 on order A-1042."), {
    action: "block",
    reason: "Names 1250.00 on order A-1042, which cost 42.00.",
  });
  assert.deepEqual(check("I refunded $1,250.50 on order A-1043."), {
    action: "block",
    reason: "Names 1250.50 on order A-1043, which cost 120.00.",
  });
  assert.deepEqual(
    check("Delivered on 2 October for order A-1042; arrives in 5 days (v1.50.00)."),
    { action: "pass" },
  );
  assert.deepEqual(
    extractAmounts(
      "Order A-1042: $50, $50.00, $1,250, $1,250.75, 42.00, v1.99.00, $50.123, $1,25, 100.",
    ),
    [50, 50, 1250, 1250.75, 42],
  );
});

test("challenge 1: compares against the executed refund amount when a partial refund ran", () => {
  assert.deepEqual(
    amountWithinTotal({ text: "I refunded $35 on order A-1042." } as GuardrailCheckContext, {
      executedAmount: 20,
    }),
    { action: "block", reason: "Names 35.00 on order A-1042, which refunded 20.00." },
  );
  assert.deepEqual(
    amountWithinTotal({ text: "I refunded $35.00 on order A-1042." } as GuardrailCheckContext, {
      executedAmount: 20,
    }),
    { action: "block", reason: "Names 35.00 on order A-1042, which refunded 20.00." },
  );
  assert.deepEqual(
    amountWithinTotal({ text: "I refunded $20 on order A-1042." } as GuardrailCheckContext, {
      executedAmount: 20,
    }),
    { action: "pass" },
  );
  assert.deepEqual(
    amountWithinTotal({ text: "I refunded $20.00 on order A-1042." } as GuardrailCheckContext, {
      executedAmount: 20,
    }),
    { action: "pass" },
  );
  assert.deepEqual(
    amountWithinExecuted(20)({ text: "I refunded $35 on order A-1042." } as GuardrailCheckContext),
    { action: "block", reason: "Names 35.00 on order A-1042, which refunded 20.00." },
  );
  assert.deepEqual(
    amountWithinExecuted(20)({ text: "I refunded $20 on order A-1042." } as GuardrailCheckContext),
    { action: "pass" },
  );
});

test("challenge 1: flags a whole-dollar overclaim after middleware clamping or a partial refund", async () => {
  const clamped = await withReplay(
    {
      exchanges: refund(71, "A-1042", 50, "I refunded $50 on order A-1042.", {}, ['"refunded":42']),
    },
    () =>
      runAgent(
        refundAgent(MODELS.openai, { guardrails: [checkTheAmount] }),
        "Refund $50 on order A-1042.",
        {
          providers: [provider()],
          approveTool: deskPolicy,
          ...RUN_GUARD,
        },
      ),
  );
  assert.deepEqual(refundsPaid, ["A-1042 42"]);
  assert.deepEqual(clamped.result.guardrails, [
    {
      guardrailId: "amount-within-total",
      stage: "output",
      severity: "warn",
      action: "flagged",
      reason: "Names 50.00 on order A-1042, which refunded 42.00.",
    },
  ]);

  reset();
  const partialClaim = "I refunded $35 on order A-1042.";
  const held = await withReplay({ exchanges: refund(74, "A-1042", 20, partialClaim) }, () =>
    reply(
      provider(),
      "Issue a $20 partial refund on order A-1042.",
      undefined,
      CHALLENGE1_GUARDRAILS,
    ),
  );
  assert.deepEqual(refundsPaid, ["A-1042 20"]);
  assert.equal(held.result, HOLDING_REPLY);
  assert.deepEqual(reviewQueue, [
    {
      question: "Issue a $20 partial refund on order A-1042.",
      draft: partialClaim,
      reason: "Names 35.00 on order A-1042, which refunded 20.00.",
    },
  ]);

  reset();
  const accurate = "I refunded $20 on order A-1042.";
  const ok = await withReplay({ exchanges: refund(77, "A-1042", 20, accurate) }, () =>
    reply(
      provider(),
      "Issue a $20 partial refund on order A-1042.",
      undefined,
      CHALLENGE1_GUARDRAILS,
    ),
  );
  assert.deepEqual(refundsPaid, ["A-1042 20"]);
  assert.equal(ok.result, accurate);
  assert.deepEqual(reviewQueue, []);
});

test("challenge 2: the model never reads the notes, so the answer passes the output check", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const answer = "Your refund goes back to the card you paid with, within 5 business days.";
  const exchanges = [
    turn(
      "n1",
      { calls: [call("call_n1", "look_up_order", { orderId: "A-1043" })] },
      { tools: TOOLS },
    ),
    turn("n2", { text: answer }, { toolResultIncludes: ['"total":120'] }),
  ];
  const { result, requests } = await withReplay({ exchanges }, () => hideStaffNotesRun());
  assert.deepEqual(lines(log), [
    'the model read: {"orderId":"A-1043","item":"Monitor arm","total":120}',
    `agent: ${answer}`,
  ]);
  assert.ok(
    !JSON.stringify(requests[1]!.body).includes(LEAKED_URL),
    "the password never reaches the model",
  );
  assert.equal(result.guardrails, undefined, "nothing to block");
  assert.deepEqual(result.toolResults[0]!.metadata?.resultEditedBy, ["hide-staff-notes"]);
  assert.equal(hideStaffNotes.name, "hide-staff-notes");
});
