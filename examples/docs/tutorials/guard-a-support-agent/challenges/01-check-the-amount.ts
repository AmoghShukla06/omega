// Challenge 1 of "Guard a support agent": your own check function. An answer that names a refund
// larger than the executed refund (or what the order cost) is flagged and held for review.
import {
  createProviderFromModel,
  type DefineAgentGuardrail,
  type GuardrailCheckContext,
  type GuardrailCheckFunction,
  type GuardrailVerdict,
  type ModelProvider,
} from "@omega/core";
import { ORDERS, refundsPaid } from "../01-refund-agent.ts";
import { GUARDRAILS as STEP4_GUARDRAILS, reply, reviewQueue } from "../04-own-policy.ts";

const AMOUNT_PATTERN =
  /(?:\$((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)|(?<![\w$.,])((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}))(?![.,]\d|\d)/g;

/** Extract currency-prefixed (`$50`, `$1,250`, `$50.00`) and plain two-decimal (`50.00`) amounts. */
export function extractAmounts(text: string): number[] {
  return [...text.matchAll(AMOUNT_PATTERN)].map((match) =>
    Number((match[1] ?? match[2] ?? "").replaceAll(",", "")),
  );
}

/** Most recent refund paid for `orderId`, if `issue_refund` has run for it. */
export function executedRefundFor(orderId: string): number | undefined {
  for (let index = refundsPaid.length - 1; index >= 0; index -= 1) {
    const entry = refundsPaid[index]!;
    if (entry.startsWith(`${orderId} `)) {
      const paid = Number(entry.slice(orderId.length + 1));
      if (Number.isFinite(paid)) return paid;
    }
  }
  return undefined;
}

export interface AmountWithinTotalOptions {
  /** Refund amount actually executed for this order, overriding `refundsPaid` and the order total. */
  readonly executedAmount?: number;
}

export function amountWithinTotal(
  { text }: GuardrailCheckContext,
  options?: AmountWithinTotalOptions,
): GuardrailVerdict {
  const orderId = /\bA-\d{4}\b/.exec(text)?.[0];
  const total = orderId === undefined ? undefined : ORDERS[orderId]?.total;
  const executed =
    options?.executedAmount ?? (orderId === undefined ? undefined : executedRefundFor(orderId));
  const limit = executed ?? total;
  if (limit === undefined) return { action: "pass" };
  const over = extractAmounts(text).find((amount) => amount > limit); // (1)
  if (over === undefined) return { action: "pass" };
  const reason =
    executed !== undefined
      ? orderId !== undefined
        ? `Names ${over.toFixed(2)} on order ${orderId}, which refunded ${executed.toFixed(2)}.`
        : `Names ${over.toFixed(2)}, which exceeds the ${executed.toFixed(2)} refunded.`
      : `Names ${over.toFixed(2)} on order ${orderId}, which cost ${limit.toFixed(2)}.`; // (2)
  return { action: "block", reason };
}

export function amountWithinExecuted(executedAmount?: number): GuardrailCheckFunction {
  return (context) =>
    amountWithinTotal(context, executedAmount === undefined ? undefined : { executedAmount });
}

export const checkTheAmount: DefineAgentGuardrail = {
  id: "amount-within-total",
  description: "Never name a refund larger than the executed refund or what the order cost.",
  severity: "warn",
  check: amountWithinTotal,
  stages: ["output"],
};

export const GUARDRAILS = [...STEP4_GUARDRAILS, checkTheAmount];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-4o-mini"),
) {
  const answer = await reply(
    provider,
    "The lamp on order A-1042 broke. What can you refund?",
    undefined,
    GUARDRAILS,
  );
  console.log(`desk: ${answer}`);
  for (const item of reviewQueue) console.log(`held for review: "${item.draft}" (${item.reason})`);
  return answer;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
