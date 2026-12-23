/**
 * `omega-society-emergence/v1` — provider-driven emergent role-market.
 *
 * Problem: existing society/negotiation code routes coordination through static config
 * (the orchestrator hard-codes roles, members, policy). That is not emergence — it is
 * appointment. Real emergence means the GOAL drives role-selection: given a goal and a
 * pool of candidate agents with capabilities, a model evaluates fit and bids surface the
 * highest-match agents into roles. The society FORMS around the goal, not around a
 * pre-defined org chart.
 *
 * Design:
 * - Each candidate submits a "bid prompt" (capability statement + goal context) to the
 *   injected `ModelProvider`; the provider responds with a structured fit score (0–100)
 *   and a rationale string.
 * - Bids are ranked; the top-N candidates (up to one per named role) are assigned.
 * - The formed plan carries the protocol constant, the assignments, per-candidate bid
 *   records, and an overall formation status.
 * - Fail-closed: empty roster OR a provider error on ANY candidate ⇒ status "blocked";
 *   a partially-scored roster with at least one valid bid proceeds but marks failed bids.
 * - The real LLM is owner-gated; the mock provider (exported) proves the path with zero
 *   spend and makes tests fully deterministic.
 *
 * @module society-emergence
 */

import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, Message } from "./types.js";
import { createId, nowIso } from "./id.js";
import { createCapabilityScorerProvider } from "./society-default-bidder.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_SOCIETY_EMERGENCE_PROTOCOL = "omega-society-emergence/v1" as const;

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

/** A candidate agent that can bid into a role. */
export interface SocietyCandidate {
  /** Stable identifier for this candidate (e.g. "agent:planner"). */
  readonly id: string;
  /** Human-readable name used in prompts. */
  readonly name: string;
  /** Free-text capability statement the model evaluates for fit. */
  readonly capabilities: string;
  /** Optional additional metadata passed through to the bid record. */
  readonly metadata?: JsonObject;
}

/** A named role the goal requires to be filled. */
export interface SocietyRole {
  /** Short role label (e.g. "coordinator", "researcher", "critic"). */
  readonly name: string;
  /** What the role must do; surfaced in the bid prompt so the model understands context. */
  readonly description: string;
  /** If true this role MUST be filled; an unfilled required role ⇒ "blocked". */
  readonly required?: boolean;
}

/** Per-candidate bid result returned by the provider. */
export interface EmergenceBidRecord {
  readonly candidateId: string;
  readonly candidateName: string;
  readonly roleName: string;
  /** 0–100 fit score from the provider; -1 when the provider failed for this candidate. */
  readonly fitScore: number;
  /** Provider rationale. Empty string on provider error. */
  readonly rationale: string;
  /** Whether the provider call succeeded for this candidate. */
  readonly providerOk: boolean;
  /** Error message if providerOk is false. */
  readonly providerError?: string;
}

/** One assignment in the formed society. */
export interface EmergenceRoleAssignment {
  readonly roleName: string;
  readonly candidateId: string;
  readonly candidateName: string;
  readonly fitScore: number;
  readonly rationale: string;
}

export type SocietyEmergenceStatus = "formed" | "blocked";

/** The formed-society plan produced by `formSociety`. */
export interface FormedSocietyPlan {
  readonly protocol: typeof OMEGA_SOCIETY_EMERGENCE_PROTOCOL;
  readonly planId: string;
  readonly createdAt: string;
  /** The goal the society was formed to address. */
  readonly goal: string;
  /** Final formation status. "blocked" if any required role is unfilled or provider errored
   *  on all candidates for a required role, if no role at all was filled, or if the roster was empty. */
  readonly status: SocietyEmergenceStatus;
  /** Human-readable reason when status is "blocked". */
  readonly blockedReason?: string;
  /** Winning role assignments (one per role, highest-scoring candidate). */
  readonly assignments: readonly EmergenceRoleAssignment[];
  /** All bids collected across all candidates × roles. */
  readonly bids: readonly EmergenceBidRecord[];
  /** Provider id used. */
  readonly providerId: string;
}

// ---------------------------------------------------------------------------
// Input type
// ---------------------------------------------------------------------------

export interface FormSocietyInput {
  /** The goal or task the society must address. Used verbatim in bid prompts. */
  readonly goal: string;
  /** Candidate agents eligible to bid. */
  readonly candidates: readonly SocietyCandidate[];
  /** Named roles to fill. */
  readonly roles: readonly SocietyRole[];
  /**
   * Model provider that scores bids.
   * Defaults to `createCapabilityScorerProvider()` when omitted.
   */
  readonly provider?: ModelProvider;
  /** Per-bid model-call timeout (ms). A stalled provider call fails that one bid instead of hanging formation.
   *  A whole number from 1 to 2147483647 (the largest timer delay); anything else throws `RangeError`.
   *  Defaults to {@link DEFAULT_BID_TIMEOUT_MS}. */
  readonly bidTimeoutMs?: number;
  /**
   * Lowest fit score (0–100) that may fill a role. A role whose best valid bid scores below it is left
   * unfilled: an optional role is skipped, a required role blocks formation with
   * `no_fit_for_required_role:<role>`, and leaving every role unfilled blocks it with `no_fit_for_any_role`.
   * Unset, the best bid fills the role even at score 0.
   */
  readonly minimumFitScore?: number;
  /**
   * Give each role its own member while the roster has at least as many candidates as roles: the strongest fit
   * claims its candidate first, and a later role takes its best candidate that is still free. Off, a candidate may
   * win every role it bids best on. Defaults to `false` here; society runs turn it on for their default bidder.
   */
  readonly distinctMembers?: boolean;
  /**
   * Seat more candidates once each role has taken its best bid, in two steps, until `maxSeats` members are seated
   * (default: no limit). First every role left with no member (an optional role whose best bid was below the
   * input's `minimumFitScore`) takes the candidate still without a seat whose valid bid for it is highest and at
   * least this `minimumFitScore`. Then a role gets a second (or later) member only while it holds fewer members than
   * `parallelSubtasks[role]`, the number of the plan's subtasks for that role that can run at the same time: each
   * such seat goes to the unseated candidate with the highest valid bid for that role, at least `minimumFitScore`.
   * Without `parallelSubtasks` no role gets a second member. A tie goes to the candidate listed first.
   * `runSociety` forms its society before it plans, so it passes no `parallelSubtasks` and seats no second member.
   * `minimumFitScore` is 0 to 100, `maxSeats` a whole number of at least 1, and each `parallelSubtasks` value a
   * whole number of at least 1 for a role in `roles`; anything else throws `RangeError`.
   */
  readonly seatEveryFitCandidate?: {
    readonly minimumFitScore: number;
    readonly maxSeats?: number;
    readonly parallelSubtasks?: Readonly<Record<string, number>>;
  };
  /** Optional plan id override (useful for deterministic tests). */
  readonly planId?: string;
  /** Optional createdAt override (useful for deterministic tests). */
  readonly createdAt?: string;
}

// ---------------------------------------------------------------------------
// Bid-scoring helpers
// ---------------------------------------------------------------------------

/**
 * Parse the numeric fit score from a provider response.
 * Looks for `"fitScore": <n>` or `fitScore: <n>` patterns.
 * Falls back to first number found, then 0.
 */
/** A number in a reply, signs and quotes included: `85`, `-5`, `"85"`. */
const SCORE_NUMBER = String.raw`-?\d+(?:\.\d+)?`;

/**
 * Read the fit score from a model's reply, clamped to 0 to 100. Returns `undefined` when the reply holds
 * no score, so the bid fails instead of being scored 0 (or by an unrelated number in a sentence). A score
 * is `"fitScore": N` (also as a quoted string), `fitScore: N`, or a reply that is only a number.
 */
function parseFitScore(text: string): number | undefined {
  const clamp = (n: number): number => Math.min(100, Math.max(0, n));
  const keyed = new RegExp(String.raw`["']?fitScore["']?\s*:\s*["']?(${SCORE_NUMBER})`).exec(text);
  if (keyed?.[1] !== undefined) {
    return clamp(parseFloat(keyed[1]));
  }
  const bare = new RegExp(String.raw`^\s*(${SCORE_NUMBER})\s*(?:%|/\s*100)?\s*$`).exec(text);
  if (bare?.[1] !== undefined) {
    return clamp(parseFloat(bare[1]));
  }
  return undefined;
}

function parseRationale(text: string): string {
  const jsonKey = /"rationale"\s*:\s*"([^"]*)"/.exec(text);
  if (jsonKey?.[1] !== undefined) {
    return jsonKey[1];
  }
  // Strip any fit-score token and return the remainder trimmed.
  return text.replace(/"fitScore"\s*:\s*\d+(?:\.\d+)?/, "").replace(/fitScore\s*:\s*\d+(?:\.\d+)?/, "").trim();
}

function responseText(response: ModelResponse): string {
  const { content } = response;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return (content as Array<{ type: string; text?: string }>)
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join(" ");
  }
  return "";
}

/** Default per-bid model-call timeout. Generous (a small fit-score JSON never legitimately takes this long),
 *  so it bounds a stalled call without false-failing real ones — and mock providers resolve instantly. */
const DEFAULT_BID_TIMEOUT_MS = 60_000;
/** The largest delay a timer accepts; a longer one fires after 1 ms (Node's TimeoutOverflowWarning). */
const MAX_BID_TIMEOUT_MS = 2_147_483_647;
/** Max emergence bids in flight at once — parallelize formation without firing dozens of calls simultaneously. */
const EMERGENCE_BID_CONCURRENCY = 8;

/** `provider.generate` that rejects if it doesn't settle within `ms` (clears its timer either way — no leak). */
async function generateWithTimeout(provider: ModelProvider, request: ModelRequest, ms: number): Promise<ModelResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`emergence bid timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([generateViaStream(provider, request, { stream: spendBudgetLedgerForProvider(provider) === undefined }), timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Core function
// ---------------------------------------------------------------------------

/**
 * Run the provider-driven bid/role-assignment loop and return a formed-society plan.
 *
 * Each candidate × role pair produces one `ModelProvider.generate` call. The responses
 * are ranked per role; the highest-scoring candidate wins that role. When two candidates
 * tie, the one that appears first in the roster wins (stable ordering = deterministic
 * given a deterministic provider).
 *
 * Fail-closed rules:
 * 1. Empty `candidates` or empty `roles` → blocked immediately (no calls made).
 * 2. If the provider throws for a candidate → that bid record has `providerOk:false` and
 *    `fitScore:-1`. The role may still be filled by another candidate.
 * 3. If ALL bids for a `required` role failed (no providerOk bid) → blocked.
 * 4. If a `required` role has zero valid bids with fitScore > 0, it is still assigned the
 *    highest valid score (ties broken by roster order); only a full provider failure on all
 *    candidates blocks. With `minimumFitScore`, a role whose best bid scores below it is not
 *    filled: an optional role is skipped and a required role blocks.
 * 5. If no role is filled at all (every role optional and skipped) → blocked: `no_fit_for_any_role`
 *    when `minimumFitScore` left a role empty, else `provider_failure_for_every_role`.
 *
 * @throws RangeError - When `minimumFitScore` is outside 0–100, or `bidTimeoutMs` is not a whole number from 1
 *   to 2147483647.
 */
export async function formSociety(input: FormSocietyInput): Promise<FormedSocietyPlan> {
  const planId = input.planId ?? createId("society_plan");
  const createdAt = input.createdAt ?? nowIso();
  const provider = input.provider ?? createCapabilityScorerProvider();
  const minimumFitScore = input.minimumFitScore;
  if (minimumFitScore !== undefined && (!Number.isFinite(minimumFitScore) || minimumFitScore < 0 || minimumFitScore > 100)) {
    throw new RangeError("formSociety minimumFitScore must be a number from 0 to 100.");
  }
  const seatEvery = input.seatEveryFitCandidate;
  if (seatEvery !== undefined && (!Number.isFinite(seatEvery.minimumFitScore) || seatEvery.minimumFitScore < 0 ||
    seatEvery.minimumFitScore > 100 || (seatEvery.maxSeats !== undefined && (!Number.isSafeInteger(seatEvery.maxSeats) || seatEvery.maxSeats < 1)))) {
    throw new RangeError("formSociety seatEveryFitCandidate needs a minimumFitScore from 0 to 100 and a maxSeats of at least 1.");
  }
  for (const [roleName, count] of Object.entries(seatEvery?.parallelSubtasks ?? {})) {
    if (!input.roles.some((role) => role.name === roleName) || !Number.isSafeInteger(count) || count < 1) {
      throw new RangeError(
        `formSociety seatEveryFitCandidate.parallelSubtasks needs a whole number of at least 1 for a role in roles, got ${JSON.stringify(roleName)}: ${String(count)}.`,
      );
    }
  }
  const bidTimeoutMs = input.bidTimeoutMs ?? DEFAULT_BID_TIMEOUT_MS;
  if (!Number.isSafeInteger(bidTimeoutMs) || bidTimeoutMs < 1 || bidTimeoutMs > MAX_BID_TIMEOUT_MS) {
    throw new RangeError(`formSociety bidTimeoutMs must be a whole number of milliseconds from 1 to ${MAX_BID_TIMEOUT_MS}, got ${String(input.bidTimeoutMs)}.`);
  }

  // Fail-closed: empty roster or no roles.
  const seenCandidates = new Set<string>();
  for (const candidate of input.candidates) {
    if (seenCandidates.has(candidate.id)) {
      throw new Error(`formSociety: duplicate candidate id "${candidate.id}": every candidate needs its own id, or its bids cannot be told apart.`);
    }
    seenCandidates.add(candidate.id);
  }
  if (input.candidates.length === 0) {
    return blockedPlan(planId, createdAt, input.goal, provider.id, [], "empty_roster: no candidates provided");
  }
  if (input.roles.length === 0) {
    return blockedPlan(planId, createdAt, input.goal, provider.id, [], "empty_roles: no roles defined");
  }

  // Collect bids: one provider call per candidate × role. These are INDEPENDENT, so run them CONCURRENTLY
  // (bounded) instead of sequentially — the old nested `await` loop cost candidates×roles sequential model
  // calls (e.g. 7×3 = 21) just to form one society, i.e. minutes of latency before any work on a real model
  // ("stuck on forming"). Each bid also races a timeout so one stalled call can't hang the whole formation.
  const pairs: Array<{ readonly role: (typeof input.roles)[number]; readonly candidate: (typeof input.candidates)[number] }> = [];
  for (const role of input.roles) {
    for (const candidate of input.candidates) {
      pairs.push({ role, candidate });
    }
  }

  let notAsked = false; const collectBid = async (role: (typeof input.roles)[number], candidate: (typeof input.candidates)[number]): Promise<EmergenceBidRecord> => {
    const bidPrompt = buildBidPrompt(input.goal, role, candidate);
    const request: ModelRequest = {
      agent: {
        id: "society-emergence-orchestrator",
        name: "Society Emergence Orchestrator",
        instructions: "Score agent fit for a given role. Respond with JSON containing fitScore (0-100) and rationale.",
        model: "mock",
      },
      messages: [{ role: "user", content: bidPrompt }] as Message[],
      tools: [],
      modalities: ["text"],
    };
    try {
      const response = await runSocietyBid(() => generateWithTimeout(provider, request, bidTimeoutMs), () => { notAsked = true; return createCapabilityScorerProvider().generate(request); }); // the run starts no more work: the built-in score stands in, and no model is asked
      const text = responseText(response);
      const fitScore = parseFitScore(text);
      if (fitScore === undefined) {
        throw new Error("the reply holds no fit score");
      }
      return { candidateId: candidate.id, candidateName: candidate.name, roleName: role.name, fitScore, rationale: parseRationale(text), providerOk: true };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return { candidateId: candidate.id, candidateName: candidate.name, roleName: role.name, fitScore: -1, rationale: "", providerOk: false, providerError: errMsg };
    }
  };

  // Bounded concurrency: parallelize within a window so we don't fire dozens of provider calls at once.
  const allBids: EmergenceBidRecord[] = [];
  for (let i = 0; i < pairs.length; i += EMERGENCE_BID_CONCURRENCY) {
    const window = pairs.slice(i, i + EMERGENCE_BID_CONCURRENCY);
    allBids.push(...(await Promise.all(window.map((p) => collectBid(p.role, p.candidate)))));
  }

  // Assign: per role, pick the highest-scoring valid bid.
  const assignments: EmergenceRoleAssignment[] = [];
  const blockedReasons: string[] = [];
  let rolesBelowMinimumFit = 0;

  const spreadOut = input.distinctMembers === true && input.candidates.length >= input.roles.length;
  const bestOf = (bids: readonly EmergenceBidRecord[]): EmergenceBidRecord =>
    bids.reduce((champion, challenger) => (challenger.fitScore > champion.fitScore ? challenger : champion), bids[0]!);
  const bestValidScore = (role: (typeof input.roles)[number]): number => {
    const valid = allBids.filter((b) => b.roleName === role.name && b.providerOk);
    return valid.length === 0 ? -1 : bestOf(valid).fitScore;
  };
  // Spreading: the role with the strongest fit chooses first (a stable sort keeps roster order among ties).
  const order = spreadOut
    ? [...input.roles].sort((a, b) => bestValidScore(b) - bestValidScore(a))
    : input.roles;
  const taken = new Set<string>();
  const byRole = new Map<string, EmergenceRoleAssignment>();

  for (const role of order) {
    const roleBids = allBids.filter((b) => b.roleName === role.name);
    const validBids = roleBids.filter((b) => b.providerOk);

    if (validBids.length === 0 && role.required !== false) {
      // All bids failed for this role.
      blockedReasons.push(`provider_failure_for_required_role:${role.name}`);
      continue;
    }

    if (validBids.length === 0) {
      // Optional role, no valid bids — skip.
      continue;
    }

    // Best = highest fitScore; ties broken by roster insertion order (already stable). Spreading prefers a free candidate.
    const free = spreadOut ? validBids.filter((b) => !taken.has(b.candidateId)) : validBids;
    const best = bestOf(free.length > 0 ? free : validBids);
    if (!notAsked && minimumFitScore !== undefined && best.fitScore < minimumFitScore) {
      // No candidate fits well enough: an optional role stays empty, a required one blocks formation (never when bids went unasked: the members then say why none started).
      if (role.required !== false) blockedReasons.push(`no_fit_for_required_role:${role.name}`);
      rolesBelowMinimumFit += 1;
      continue;
    }

    taken.add(best.candidateId);
    byRole.set(role.name, {
      roleName: role.name,
      candidateId: best.candidateId,
      candidateName: best.candidateName,
      fitScore: best.fitScore,
      rationale: best.rationale,
    });
  }
  for (const role of input.roles) {
    const assignment = byRole.get(role.name);
    if (assignment !== undefined) assignments.push(assignment);
  }
  if (input.seatEveryFitCandidate !== undefined && blockedReasons.length === 0) {
    const seatScore = input.seatEveryFitCandidate.minimumFitScore;
    const maxSeats = input.seatEveryFitCandidate.maxSeats ?? Number.POSITIVE_INFINITY;
    const parallel = input.seatEveryFitCandidate.parallelSubtasks ?? {};
    const seated = new Set(assignments.map((assignment) => assignment.candidateId));
    const membersOf = (roleName: string): number => assignments.filter((assignment) => assignment.roleName === roleName).length;
    // The unseated candidate with the highest valid bid for the role at or above the seat score (roster order breaks ties).
    const seatFor = (role: (typeof input.roles)[number]): boolean => {
      const open = allBids.filter((bid) => bid.roleName === role.name && bid.providerOk && !seated.has(bid.candidateId) && bid.fitScore >= seatScore);
      if (open.length === 0) return false;
      const best = bestOf(open);
      seated.add(best.candidateId);
      assignments.push({ roleName: role.name, candidateId: best.candidateId, candidateName: best.candidateName, fitScore: best.fitScore, rationale: best.rationale });
      return true;
    };
    // Every empty role first; then a second member only for the plan's parallel subtasks of that role.
    for (const role of input.roles) {
      if (assignments.length < maxSeats && membersOf(role.name) === 0) seatFor(role);
    }
    for (const role of input.roles) {
      const wanted = parallel[role.name] ?? 1;
      while (assignments.length < maxSeats && membersOf(role.name) < wanted) {
        if (!seatFor(role)) break;
      }
    }
  }

  if (blockedReasons.length > 0) {
    return blockedPlan(planId, createdAt, input.goal, provider.id, allBids, blockedReasons.join("; "));
  }
  // Every role was optional and none was filled: a society with no member cannot run.
  if (assignments.length === 0) {
    return blockedPlan(planId, createdAt, input.goal, provider.id, allBids,
      rolesBelowMinimumFit > 0 ? "no_fit_for_any_role" : "provider_failure_for_every_role");
  }

  return {
    protocol: OMEGA_SOCIETY_EMERGENCE_PROTOCOL,
    planId,
    createdAt,
    goal: input.goal,
    status: "formed",
    assignments,
    bids: allBids,
    providerId: provider.id,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** One line of text: a line break in a goal, name or capability list must not start a fake `ROLE:` line. */
export function oneLine(text: string): string {
  return String(text ?? "").replace(/\s+/g, (space) => (/[\r\n]/.test(space) ? " " : space)).trim();
}

function buildBidPrompt(goal: string, role: SocietyRole, candidate: SocietyCandidate): string {
  return [
    `GOAL: ${oneLine(goal)}`,
    ``,
    `ROLE: ${oneLine(role.name)}`,
    `ROLE DESCRIPTION: ${oneLine(role.description)}`,
    ``,
    `CANDIDATE: ${oneLine(candidate.name)}`,
    `CANDIDATE ID: ${oneLine(candidate.id)}`,
    `CANDIDATE CAPABILITIES: ${oneLine(candidate.capabilities)}`,
    ``,
    `Score the candidate's fit for this role on a scale of 0-100.`,
    `Respond ONLY with JSON: { "fitScore": <number>, "rationale": "<string>" }`,
  ].join("\n");
}

function blockedPlan(
  planId: string,
  createdAt: string,
  goal: string,
  providerId: string,
  bids: readonly EmergenceBidRecord[],
  reason: string,
): FormedSocietyPlan {
  return {
    protocol: OMEGA_SOCIETY_EMERGENCE_PROTOCOL,
    planId,
    createdAt,
    goal,
    status: "blocked",
    blockedReason: reason,
    assignments: [],
    bids,
    providerId,
  };
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { runSocietyBid } from "./society-run-limiter.js";
