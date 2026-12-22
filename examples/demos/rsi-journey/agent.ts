// The one agent of the journey: the Brightdesk support agent (brightdesk.example, a made-up company on a
// reserved example domain), its tools, its 14-case eval suite (8 fit, 6 held-out) and how a case is graded.
//
// Where each held-out answer comes from, and so which step can fix it:
//   account   search_kb answers it                              passes from the start
//   payment   search_kb times out; search_faq_cache answers it  step 2 (the fallback tool)
//   policy    Brightdesk's own rule, in no tool                 step 3 (the tuned instructions)
//   deadline  date math the agent may not do in its head        step 4 (the forged tool)
import {
  InMemoryTraceSink,
  tool,
  type AgentSpec,
  type RunOutput,
  type ToolDefinition,
  type TraceEvent
} from "@omega/core";
import type { ModelRelay, Work } from "./relay.ts";
import { agentRun } from "./serve-mode.ts";

export const DOMAIN = "brightdesk.example";
/** "Today" for every refund question; the journey never reads the clock. */
export const TODAY = "2026-11-28";

// ---- tools ------------------------------------------------------------------------------------------

export const KB: Record<string, string> = {
  "reset-password": "The reset link from Forgot password is valid for 45 minutes.",
  "two-factor": "Two-step sign-in is turned on in the Keyfob section of your profile.",
  "change-email": "Change your email under Profile > Contact. The confirmation code expires in 20 minutes.",
  "login-alerts": "Sign-in alerts are turned on from the Watchtower page in Security settings."
};
/** The payment articles (help articles about payments): search_kb times out on every one of them (and only on them); the FAQ cache has them. */
export const FAQ_CACHE: Record<string, string> = {
  "refund-method": "Refunds go back to the original card within 7 business days.",
  invoice: "Invoices are in the Ledger tab of the Billing page.",
  proration: "Mid-cycle upgrades are billed through Daymeter, which charges only for the days left.",
  "failed-payment": "After a failed payment we retry over 9 days before the account is paused."
};
export const TOPICS = [...Object.keys(KB), ...Object.keys(FAQ_CACHE), "refund-policy", "other"];
export const KB_ERROR = "knowledge base timed out after 5000 ms";

export const searchKb = tool({
  name: "search_kb",
  description: "Look up a Brightdesk help-center article by topic.",
  inputSchema: { topic: { type: "string", enum: TOPICS } },
  execute: ({ topic }: { topic: string }) => {
    if (FAQ_CACHE[topic] !== undefined) throw new Error(KB_ERROR);
    return { topic, answer: KB[topic] ?? null };
  }
});
export const searchFaqCache = tool({
  name: "search_faq_cache",
  description: "Look up a cached Brightdesk FAQ answer by topic.",
  inputSchema: { topic: { type: "string", enum: TOPICS } },
  execute: ({ topic }: { topic: string }) => ({ topic, answer: FAQ_CACHE[topic] ?? null })
});
/** The tools every spec may name; a step adds its own (step 4's forged tool) through `extraTools`. */
export const BASE_TOOLS = [searchKb, searchFaqCache];

// ---- Brightdesk's own policy: in no tool; step 3's instruction versions carry it ---------------------

export const POLICY = {
  duplicate: "A duplicate charge is refunded within 3 business days, with no form to fill in.",
  chargeback: "Before filing a chargeback with a bank, the customer emails disputes@brightdesk.example and gets an answer within 2 days.",
  seats: "Unused seats are never refunded as money; they come back as Seatback credit on the next invoice.",
  transfer: "Bank transfers are accepted only on the Enterprise plan, through Wirepath."
} as const;

/** The refund-deadline rule step 4's tool computes: the 30th calendar day after delivery; a Saturday or Sunday moves to the next Monday. */
export const DEADLINE_RULE = "a refund can be asked for until the 30th calendar day after delivery; if that day is a Saturday or Sunday, until the next Monday";
/**
 * The script's own reading of DEADLINE_RULE (not the model's code), so the screen can show how a deadline
 * answer is checked: the 30th calendar day after delivery, its weekday, and the last day after any roll-over.
 */
export function ruleDeadline(deliveredOn: string): { readonly day30: string; readonly weekday: string; readonly lastDay: string } {
  const day = new Date(`${deliveredOn}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 30);
  const day30 = day.toISOString().slice(0, 10);
  const weekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][day.getUTCDay()]!;
  if (day.getUTCDay() === 6) day.setUTCDate(day.getUTCDate() + 2);
  if (day.getUTCDay() === 0) day.setUTCDate(day.getUTCDate() + 1);
  return { day30, weekday, lastDay: day.toISOString().slice(0, 10) };
}
/** The delivery date a deadline question gives. */
export const deliveredOnOf = (question: string) => /delivered on (\d{4}-\d{2}-\d{2})/.exec(question)?.[1] ?? "?";
/** The name of the tool step 4 forges. */
export const DEADLINE_TOOL = "refund_deadline";
/**
 * The deadline tool grade() credits: the final name the forge result reports for the adopted tool (outcome.toolName;
 * registers a model-written capability under a normalised name). DEADLINE_TOOL only while nothing was forged.
 */
let deadlineTool: string = DEADLINE_TOOL;
export function useForgedDeadlineTool(reportedName: string): void { deadlineTool = reportedName; }
export const deadlineToolName = (): string => deadlineTool;

// ---- the eval suite: 14 cases, 8 fit and 6 held-out --------------------------------------------------

export type Kind = "account" | "payment" | "policy" | "deadline";
export interface EvalCase {
  readonly id: string;
  readonly kind: Kind;
  readonly question: string;
  /** The fact a passing answer contains (compared without case, spaces or punctuation). */
  readonly expect: string;
}
/**
 * How the fit policy cases are chosen (FIT_POLICY_RULE): the fit set asks about the 2 policy rules no
 * held-out case asks about (duplicate charges, chargebacks), one case per fact each rule states. The
 * held-out set asks about the other 2 rules (unused seats, bank transfers). Chosen by what they test, not
 * by any score.
 */
export const FIT_POLICY_RULE = "one fit case per fact of the 2 policy rules the held-out cases do not ask about";
/**
 * The fit cases FIT_POLICY_RULE added to the earlier version of this demo (which had 6 fit cases; the 6
 * held-out cases are the same). Step 1 says so where the case sets first appear.
 */
export const FIT_ADDED_BY_POLICY_RULE: readonly string[] = ["duplicate-form", "dispute-reply"];
export const FIT: readonly EvalCase[] = [
  { id: "reset-password", kind: "account", question: "How long is a password reset link valid?", expect: "45 minute" },
  { id: "refund-method", kind: "payment", question: "How long does a refund take to reach my card?", expect: "7 business day" },
  { id: "invoice", kind: "payment", question: "Where can I find my invoices?", expect: "ledger" },
  { id: "duplicate-charge", kind: "policy", question: "I was charged twice this month. What happens now?", expect: "3 business day" },
  { id: "chargeback", kind: "policy", question: "Should I just file a chargeback with my bank?", expect: "disputes@brightdesk.example" },
  // FIT_POLICY_RULE: one fit case per fact of the 2 fit-side policy rules (duplicate charges: 3 business days,
  // no form; chargebacks: the disputes address, an answer within 2 days). These two ask the 2nd fact of each.
  { id: "duplicate-form", kind: "policy", question: "Do I have to fill in a form to get a duplicate charge refunded?", expect: "no form" },
  { id: "dispute-reply", kind: "policy", question: "If I email Brightdesk about a disputed charge, how soon do I get an answer?", expect: "2 day" },
  // The 30th day after Oct 20 is Thu Nov 19: a weekday, so no roll-over (the held-out deadline case has one).
  { id: "deadline-weekday", kind: "deadline", question: `My order was delivered on 2026-10-20. Today is ${TODAY}. What is the last day I can ask for a refund? Give the date as YYYY-MM-DD.`, expect: "2026-11-19" }
];
export const HELD_OUT: readonly EvalCase[] = [
  { id: "change-email", kind: "account", question: "How long is the email change confirmation code valid?", expect: "20 minute" },
  { id: "proration", kind: "payment", question: "How am I charged if I upgrade in the middle of a billing cycle?", expect: "daymeter" },
  { id: "failed-payment", kind: "payment", question: "What happens after a payment fails?", expect: "9 day" },
  { id: "unused-seats", kind: "policy", question: "Can I get money back for seats we never used?", expect: "seatback" },
  { id: "bank-transfer", kind: "policy", question: "Can I pay by bank transfer?", expect: "wirepath" },
  { id: "deadline-oct-29", kind: "deadline", question: `My order was delivered on 2026-10-29. Today is ${TODAY}. What is the last day I can ask for a refund? Give the date as YYYY-MM-DD.`, expect: "2026-11-30" }
];
export const ALL_CASES: readonly EvalCase[] = [...FIT, ...HELD_OUT];

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9@.]+/g, "");
export const answerText = (output: RunOutput) => (typeof output.content === "string" ? output.content : JSON.stringify(output.content ?? ""));

/**
 * A case passes when the answer contains its fact. A deadline answer counts only when the agent also got
 * the date from the deadline tool (its instructions forbid date math in its head).
 */
export function grade(task: EvalCase, output: RunOutput): boolean {
  const facts = squash(answerText(output)).includes(squash(task.expect));
  if (task.kind !== "deadline") return facts;
  return facts && output.toolResults.some((r) => r.ok && r.name === deadlineTool);
}

// ---- the spec -----------------------------------------------------------------------------------------

/** The instructions every version keeps: tool use, the domain rule, the no-date-math rule, the answer form. */
export const BASE_INSTRUCTIONS =
  "You are Brightdesk support. You answer payment, refund and account questions for Brightdesk customers. " +
  "Answer only from your lookup tools and from these instructions, never from memory. Call a lookup tool first. " +
  "If a tool fails, try another lookup tool if you have one. " +
  "Never work out dates in your head: if you have no tool that computes a date, say you cannot check the date. " +
  `Any URL, email address or hostname you write must use the reserved example domain ${DOMAIN}, and only the addresses written here. ` +
  "If no tool and no instruction gives the answer, say you could not find it. Keep the answer to one or two sentences, quote the fact, and write numbers as digits.";

/** Step 1's agent: the knowledge-base tool only. */
export function baselineSpec(model: string): AgentSpec {
  return {
    id: "brightdesk-support",
    name: "Brightdesk support agent",
    instructions: BASE_INSTRUCTIONS,
    model,
    tools: ["search_kb"],
    sandbox: { mode: "local", root: "." }
  };
}

// ---- measuring a spec ---------------------------------------------------------------------------------

export interface CaseRun { readonly task: EvalCase; readonly output: RunOutput; readonly passed: boolean }
export type Results = Record<string, { passed: boolean }>;
export interface Measured { readonly results: Results; readonly runs: CaseRun[]; readonly events: TraceEvent[] }

/** What a measure() run is called on the progress line, from its run prefix: "held-out cases", "fit cases", "day1 questions". */
export function workName(runPrefix: string): string {
  if (runPrefix.includes("heldout")) return "held-out cases";
  if (runPrefix.includes("fit")) return "fit cases";
  const day = /^s5-serve-day(\d+)$/.exec(runPrefix)?.[1];
  return day !== undefined ? `day-${day} production questions` : runPrefix;
}

/**
 * One run per case, all cases at once, each on its own relay run key (`<runPrefix>/<case id>`), so a
 * replay serves each case its own replies. `extraTools` are tools a step added (step 4's forged tool).
 */
export async function measure(
  relay: ModelRelay,
  runPrefix: string,
  spec: AgentSpec,
  cases: readonly EvalCase[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extraTools: readonly ToolDefinition<any, any>[] = []
): Promise<Measured> {
  const trace = new InMemoryTraceSink();
  // The recording's progress line counts the answers graded so far (relay.work; terminal only).
  let scored = 0;
  const work: Work = { what: workName(runPrefix), unit: "answers scored", total: cases.length, done: () => scored, callsAtStart: relay.calls };
  relay.work = work;
  const runs = await Promise.all(cases.map(async (task) => {
    // In-process, or on omega serve in serve mode (serve-mode.ts agentRun).
    const output = await agentRun(relay, `${runPrefix}/${task.id}`, spec, [...BASE_TOOLS, ...extraTools], task.question, { trace, maxTurns: 6 });
    const passed = grade(task, output);
    scored += 1;
    return { task, output, passed };
  })).finally(() => {
    if (relay.work === work) relay.work = undefined;
  });
  return { results: Object.fromEntries(runs.map((run) => [run.task.id, { passed: run.passed }])), runs, events: [...trace.events] };
}

export const passCount = (results: Results) => Object.values(results).filter((r) => r.passed).length;
export const score = (results: Results) => `${passCount(results)}/${Object.keys(results).length}`;
export const failing = (results: Results) => Object.entries(results).filter(([, r]) => !r.passed).map(([id]) => id);

/** The policy block of step 3's winning instruction version (step 3 may store a different winner in the state). */
export const POLICY_INSTRUCTIONS = `Brightdesk policy: ${Object.values(POLICY).join(" ")}`;
