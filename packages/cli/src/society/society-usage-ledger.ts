/**
 * One usage ledger per society chat turn (SOC-S2, finding SURF-02).
 *
 * A society turn makes model calls on three paths: the provider it is handed (roster planner, task planner,
 * text-only members, peer replies, the synthesizer or joiner), a fixed society's `workerExecutor` and an
 * elastic society's `memberRunner` (tool-capable members, which run on the chat's own runtime). Counting only the
 * first path left `/cost`, `/tokens` and the budget sentinel short by every tool-capable member call. The ledger
 * receives all three: a counting provider (built on `usage-counter.ts`) records each call for the participant its
 * request names, and the member-runner wrappers record each member run's usage for that member.
 *
 * It also carries the session budget into the society: `blockReason()` asks the session (`SocietySpendSession`)
 * before each member call, and a society stops starting members once the session's spend passes
 * `--token-budget` or `--cost-budget-usd`, keeping the work its members finished.
 */
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "@omega/core";
import { ModelCallAccount } from "../chat/model-call-account.js";
import { createUsageCountingProvider, type UsageCountingProvider, type UsageTotals } from "./usage-counter.js";
import type { ElasticMemberRunner, ElasticMemberRunnerInput } from "./elastic-turn.js";
import type { FixedSocietyMemberRunner } from "./tool-member-runner.js";

/** How a member runner reports each model response of its run. */
type MemberUsageReport = NonNullable<ElasticMemberRunnerInput["onUsage"]>;

/** Which kind of call a ledger entry counts. */
export type SocietyUsageRole = "planner" | "member" | "peer" | "synthesizer";

/** One participant's calls of one kind in a society turn. */
export interface SocietyParticipantUsage {
  /** A member id (`agent-0-researcher`, `member 1`), or `planner` / `synthesizer`. */
  readonly participant: string;
  readonly role: SocietyUsageRole;
  /** Model calls (provider path) or member runs (runner path) recorded. */
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** The participant one society call counts under, with the provider and route that produced it when known. */
export interface SocietySpendAttribution {
  readonly id: string;
  readonly model?: string;
  readonly providerId?: string;
  readonly route?: ModelProvider["route"];
}

/**
 * The session a society spends in. The chat builds it from `--token-budget` and `--cost-budget-usd`
 * (`createChatSessionSpend` in `chat/turn-cost.ts`).
 */
export interface SocietySpendSession {
  /**
   * Told about each call's usage as it is recorded, so the session total moves while the society runs. Leave it
   * out when the caller adds the turn's `usage` to the session itself once the turn returns.
   */
  readonly add?: (usage: ModelUsage, child?: SocietySpendAttribution) => void;
  /**
   * Why no further member call may start, given this society's own usage so far (`session token budget`,
   * `session cost budget`), or `undefined` while the session is within its budgets.
   */
  readonly blockReason: (own: UsageTotals) => string | undefined;
  /** Told once when the society turn ended stopped by the budget, with the budget's reason (line mode prints it). */
  readonly stopped?: (reason: string) => void;
}

/** Thrown in place of a member call the session budget refused. The member's subtask fails with this message. */
export class SocietySpendBudgetError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`not started: the society stopped at the ${reason}`);
    this.name = "SocietySpendBudgetError";
    this.reason = reason;
  }
}

/** A counting provider whose `totals()` are the whole ledger's, with the ledger beside it. */
export type SocietyLedgerProvider = UsageCountingProvider & { readonly ledger: SocietyUsageLedger };

export interface SocietyUsageLedger {
  /** Wrap `inner`: each call is recorded for the participant its request names (see `attributeSocietyCall`). */
  provider(inner: ModelProvider): SocietyLedgerProvider;
  /** Wrap `inner`: each call is recorded for `participant` as `role`; a member call is refused past the budget. */
  providerFor(inner: ModelProvider, participant: string, role: SocietyUsageRole): ModelProvider;
  /** Record usage spent outside a provider this ledger wraps (one member run). */
  record(participant: string, role: SocietyUsageRole, usage: ModelUsage | undefined, child?: SocietySpendAttribution): void;
  /**
   * Wrap a fixed-society member runner: the budget is checked before each run, and each of the run's model
   * responses is recorded for the assignee (through the runner's `onUsage`).
   */
  fixedMemberRunner(runner: FixedSocietyMemberRunner): FixedSocietyMemberRunner;
  /** Wrap an elastic member runner for one member: the budget is checked before the run and each response recorded. */
  elasticMemberRunner(runner: ElasticMemberRunner, participant: string): ElasticMemberRunner;
  /** Everything recorded so far. */
  totals(): UsageTotals;
  /** Per participant and kind, in first-recorded order. */
  participants(): readonly SocietyParticipantUsage[];
  /** The session's reason no further member call may start, or `undefined`. */
  blockReason(): string | undefined;
  /** The first reason `blockReason` gave this turn (the budget the society ran into), or `undefined`. */
  stopReason(): string | undefined;
  /** True once a wrapped member runner reported a model response's usage (the execution diagnostic's `observed`). */
  memberRunnerReported(): boolean;
}

// Both peer protocols: explicit draft review and the in-lane ask/delegate addressee. Neither
// protocol is a fresh work item, even though core names both requests worker-<memberId>.
const PEER_INSTRUCTIONS = /\bRespond to peer negotiation\b| asks you a question\. Answer it directly from your expertise and your work in this society;| hands you a piece of that work\. Do it and reply with the result only\./;
const SYNTHESIZER_AGENT_IDS: ReadonlySet<string> = new Set(["society-synthesizer", "elastic-joiner"]);

/**
 * Who a society call was made for, read from its request's agent: the core runtime names a member's agent
 * `worker-<memberId>` (its peer reply says "Respond to peer negotiation"), the chat's synthesizer and elastic
 * joiner are `society-synthesizer` and `elastic-joiner`, and every other call (roster, task planner, bidding) is
 * the planner's.
 */
export function attributeSocietyCall(request: Pick<ModelRequest, "agent">): { readonly participant: string; readonly role: SocietyUsageRole } {
  const agent = request.agent as Partial<ModelRequest["agent"]> | undefined;
  const name = typeof agent?.name === "string" ? agent.name : "";
  if (name.startsWith("worker-") && name.length > "worker-".length) {
    const peer = typeof agent?.instructions === "string" && PEER_INSTRUCTIONS.test(agent.instructions);
    return { participant: name.slice("worker-".length), role: peer ? "peer" : "member" };
  }
  const id = typeof agent?.id === "string" ? agent.id : "";
  if (SYNTHESIZER_AGENT_IDS.has(id)) return { participant: "synthesizer", role: "synthesizer" };
  return { participant: "planner", role: "planner" };
}

/** The ledger of one society turn. `session` carries the session budget in and, with `add`, the spend out. */
export function createSocietyUsageLedger(options: { readonly session?: SocietySpendSession } = {}): SocietyUsageLedger {
  const entries = new Map<string, { participant: string; role: SocietyUsageRole; calls: number; inputTokens: number; outputTokens: number }>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let cacheWrite1hInputTokens = 0;
  let reasoningTokens = 0;
  const totals = (): UsageTotals & ModelUsage => ({ inputTokens, outputTokens,
    ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
    ...(cacheWriteInputTokens > 0 ? { cacheWriteInputTokens } : {}),
    ...(cacheWrite1hInputTokens > 0 ? { cacheWrite1hInputTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}) });
  const record: SocietyUsageLedger["record"] = (participant, role, usage, child) => {
    const input = finiteTokens(usage?.inputTokens);
    const output = finiteTokens(usage?.outputTokens);
    const key = `${role}\u0000${participant}`;
    const entry = entries.get(key) ?? { participant, role, calls: 0, inputTokens: 0, outputTokens: 0 };
    entry.calls += 1;
    entry.inputTokens += input;
    entry.outputTokens += output;
    entries.set(key, entry);
    inputTokens += input;
    outputTokens += output;
    cacheReadInputTokens += finiteTokens(usage?.cacheReadInputTokens);
    cacheWriteInputTokens += finiteTokens(usage?.cacheWriteInputTokens);
    cacheWrite1hInputTokens += finiteTokens(usage?.cacheWrite1hInputTokens);
    reasoningTokens += finiteTokens(usage?.reasoningTokens);
    // Preserve the usage object and its cache/thinking fields for route-aware pricing, including gateway identity.
    if (usage !== undefined && (input > 0 || output > 0 || finiteTokens(usage.reasoningTokens) > 0)) options.session?.add?.(usage, child);
  };
  let firstBlock: string | undefined;
  const blockReason = (): string | undefined => {
    const reason = options.session?.blockReason(totals());
    firstBlock ??= reason;
    return reason;
  };
  const refuseMemberPastBudget = (role: SocietyUsageRole): void => {
    if (role !== "member" && role !== "peer") return;
    const reason = blockReason();
    if (reason !== undefined) throw new SocietySpendBudgetError(reason);
  };
  // A member's run is counted call by call where the chat meters them, so an attempt that was sent again counts too. The
  // runner's own reports repeat those calls; they are the reading only for a runner whose provider is not metered.
  const countedMemberRun = async <T>(member: string, forward: MemberUsageReport | undefined, run: (onUsage: MemberUsageReport) => Promise<T>): Promise<T> => {
    const report: MemberUsageReport = (usage, route) => {
      runnerReported = true;
      record(member, "member", usage, { ...route, id: member, model: route?.model ?? "unknown" });
      forward?.(usage, route);
    };
    const calls = new ModelCallAccount((call) => report(call.usage, {
      providerId: call.providerId, model: call.model, ...(call.route !== undefined ? { route: call.route } : {})
    }));
    return await calls.run(() => run((usage, route) => { if (calls.calls.length === 0) report(usage, route); }));
  };
  let runnerReported = false; const memberOutputs = new Map<string, string>();
  const ledger: SocietyUsageLedger = { memberOutputs: () => memberOutputs,
    provider(inner) {
      const counted = createUsageCountingProvider(inner, (usage, request, response) => {
        const who = attributeSocietyCall(request);
        record(who.participant, who.role, usage, { id: who.participant, model: request.agent.model, ...routeOf(inner) }); const text = who.role === "member" ? responseText(response) : ""; if (text !== "") memberOutputs.set(who.participant, text);
      }, (request) => refuseMemberPastBudget(attributeSocietyCall(request).role));
      return Object.assign(counted, { totals, ledger });
    },
    providerFor(inner, participant, role) {
      return createUsageCountingProvider(inner, (usage, request) => record(participant, role, usage, { id: participant, model: request.agent.model, ...routeOf(inner) }), () => refuseMemberPastBudget(role));
    },
    record,
    fixedMemberRunner(runner) {
      return async (input) => {
        refuseMemberPastBudget("member");
        return await countedMemberRun(input.assignee, input.onUsage, (onUsage) => runner({ ...input, onUsage }));
      };
    },
    elasticMemberRunner(runner, participant) {
      return async (input) => {
        refuseMemberPastBudget("member");
        return await countedMemberRun(participant, input.onUsage, (onUsage) => runner({ ...input, onUsage }));
      };
    },
    totals,
    participants: () => [...entries.values()].map((entry) => ({ ...entry })),
    blockReason,
    stopReason: () => firstBlock,
    memberRunnerReported: () => runnerReported,
  };
  return ledger;
}

/** The provider id and route a wrapped provider's calls are priced on. */
function routeOf(provider: ModelProvider): { readonly providerId: string; readonly route?: ModelProvider["route"] } {
  return { providerId: provider.id, ...(provider.route !== undefined ? { route: provider.route } : {}) };
}

function finiteTokens(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The per-member token line for a society recap and `/society-mode last`: the turn's total, then each
 * participant's tokens in/out (a member's peer replies are added to that member and counted beside it).
 * `undefined` when nothing was recorded.
 */
export function formatSocietyParticipantUsage(participants: readonly SocietyParticipantUsage[]): string | undefined {
  if (participants.length === 0) return undefined;
  const byParticipant = new Map<string, { inputTokens: number; outputTokens: number; peerCalls: number }>();
  let inputTokens = 0;
  let outputTokens = 0;
  for (const entry of participants) {
    const row = byParticipant.get(entry.participant) ?? { inputTokens: 0, outputTokens: 0, peerCalls: 0 };
    row.inputTokens += entry.inputTokens;
    row.outputTokens += entry.outputTokens;
    if (entry.role === "peer") row.peerCalls += entry.calls;
    byParticipant.set(entry.participant, row);
    inputTokens += entry.inputTokens;
    outputTokens += entry.outputTokens;
  }
  const rows = [...byParticipant.entries()].map(([participant, row]) =>
    `${participant} ${row.inputTokens}/${row.outputTokens}${row.peerCalls > 0 ? ` (incl. ${row.peerCalls} peer repl${row.peerCalls === 1 ? "y" : "ies"})` : ""}`);
  return `tokens in/out ${inputTokens}/${outputTokens}: ${rows.join(" · ")}`;
}

/** A society recap (`summarizeSocietyRun`) with the per-member token line added under it, when there is one. */
export function withSocietyUsageRecap(recap: string | undefined, members: readonly SocietyParticipantUsage[] | undefined): string | undefined {
  const line = members === undefined ? undefined : formatSocietyParticipantUsage(members);
  return recap === undefined || line === undefined ? recap : `${recap}\n  ${line}`;
}

/** The text of a model response: its string content, or its text parts joined; empty for a tool-call-only turn. */
function responseText(response: ModelResponse | undefined): string {
  const content: unknown = response?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
      && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")
    .join("")
    .trim();
}

/** `memberOutputs`, merged into the `SocietyUsageLedger` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyUsageLedger {
  /**
   * Each member's latest non-empty answer text, by member id, from the calls made through `provider`. A run
   * stopped at its time limit prints the finished members' answers from it as its partial result.
   */
  memberOutputs(): ReadonlyMap<string, string>;
}
