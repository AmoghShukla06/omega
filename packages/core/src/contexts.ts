import { blockOrganization } from "./memory-block-tenancy.js";
import { isRetiredPlaybook, listAlwaysKindRecords, listLearnedStandingRules, maybeRunMemoryConsolidation, type AutoConsolidateOptions } from "./standing-rules-consolidation.js";
import { effectiveWorkingMemory, isManagedWorkingBlock, resolveWorkingMemory } from "./memory-block-tools.js";
import { createHash } from "node:crypto"; import { contextRepairPolicyScope } from "./context-repair-policy-scope.js";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { lastN } from "./collection-utils.js";
import { promiseWithAbort } from "./streaming-abort.js";
import { nowIso } from "./id.js";
import { withFileStoreLock } from "./file-store-lock.js";
import { writeJsonAtomicSync } from "./harness-os/runtime/persistence.js";
import {
  planPolicyPromotion,
  previousPolicyVersion,
  SUPERSEDED_POLICY_STATUS
} from "./policy-promotion.js";
import { projectSemanticGoal } from "./semantic-goal.js";
import { reserveFactSlots } from "./recall-fact-slots.js";
import { DEFAULT_MULTIHOP_CANDIDATE_LIMIT, hasAnswerSubjectSupport, hasAnswerSupport, hasCalendarWeakAnswerSubjectSupport, hasCalendarWeakJointAnswerSubjectSupport, hasJointAnswerSubjectSupport, memoryAnswerBasis, memoryAnswerContract, memoryRecallEvidenceNote, reprojectMultiHopResolvedFacts, resolveExtractedFactClaims, resolveMultiHopFacts, resolveRecalledFacts, type EvidenceGate, type FactResolveExtractor, type MemoryAnswerMode, type MultiHopFactResolveDiagnostics, type ResolvedFactStep, type ResolvedFactsResult } from "@omega/memory/machinery";
import { memoryQuestionAsksRecommendation, memoryQuestionReasoningRoute, PREFERENCE_CONTRACT_LINE } from "@omega/memory/strategy";
import { buildDerivedNotes, buildPreferenceProfile, derivedStateNoteKeys, mergeDerivedNotes } from "@omega/memory/mgmt";

export { PREFERENCE_CONTRACT_LINE };
import {
  admittedMemoryRecords, buildContextPack, contextPackRowText,
  contextPackVersionToJson,
  createContextPackVersion,
  diffContextPackVersions,
  isMemoryConnector,
  planMemoryRecallSearch,
  renderContextPack,
  summarizeContextPack,
  type ContextPack,
  type ContextPackBlockEntry,
  type ContextPackOptions,
  type ContextPackVersion,
  type ContextPackVersionDiff,
  type MemoryBlock,
  type MemoryBlockFilter,
  type MemoryStore
} from "@omega/memory/stores";
import { budgetFirstPickLimit, forBudgetFirstRecall, type AgentMemoryRecall } from "./agent-memory-recall.js";
import type { AgentSpec, JsonObject, JsonValue, MemoryKind, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult, RunInput, RuntimeContext, ToolExecutionContext } from "./types.js";
import { beginContextRepairPolicyWrite, contextRepairPolicyChanged, shareContextRepairPolicyFileRevisions } from "./context-repair-policy-revisions.js";
// ---------------------------------------------------------------------------
// Context-pack assembly (the agent-runtime half)
//
// Extracted from the store module when the memory system moved to `@omega/memory` (phase B of the
// package extraction): `assembleContextPack` is typed against the agent-runtime vocabulary
// (`AgentSpec`, `RunInput`, `RuntimeContext`), which the memory package must not import. The
// agent-agnostic ContextPack model lives in `@omega/memory/stores`; this is the half that reads an
// agent spec's memory policy and turns a run's input into the pack.
// ---------------------------------------------------------------------------

export interface ContextAssemblyOptions extends ContextPackOptions, StandingDirectivesAssemblyOptions, UpdateWordingAssemblyOptions {
  /** Override the agent policy: widen recall and pack in rank order under an own finite token budget. */
  readonly budgetFirstRecall?: boolean;
  readonly kinds?: readonly MemoryKind[];
  readonly tags?: readonly string[];
  /** Override the agent's memory.retrieval.sessionGroupedContext for this assembly. On for agent recall by default; only an own data `false` turns it off, and an inherited value or an accessor counts as unset. @default true */
  readonly sessionGroupedContext?: boolean;
  /** Override the agent's memory.retrieval.recordTimes for this assembly: per-record `t=` dates, added last and only when the whole pack fits the budget. Off by default; only an own data `true` turns it on. @default false */ readonly recordTimes?: boolean;
  /** Override the agent's memory.retrieval.answerFromRecalledEvidence for this assembly. @default false */
  readonly answerFromRecalledEvidence?: boolean;
  /** Require co-occurring subject and asked content within the evidence-first arm. @default false */
  readonly strictAnswerSupport?: boolean;
  /** Within the opted-in arm and with strictAnswerSupport off, let each strong subject anchor (name,
   * possessive, quoted span) be supported by a different admitted record; each anchor must still occur
   * whole in one record. Ignored when strictAnswerSupport is on. Only an own data true opts in; an accessor
   * is never invoked. It never enables the arm or the contract, and never reaches a store query. @default false */
  readonly jointAnswerSupport?: boolean;
  /** Answer-time mode within the opted-in arm. False omits it; a mode includes it even on empty
   * recall. Nonempty packs without lexical subject support use grounded recall regardless of mode.
   * Their string policy carries answerPolicyGate, also hashed in version; empty packs keep the
   * configured contract. This does not independently enable the arm. Policy is not a memory block or record. */
  readonly answerContract?: MemoryAnswerMode | false;
  /** With the answer arm active, request private reasoning and a concise supported reply. In automatic mode,
   * a successful zero-hit question can carry a scoped abstention. An own data boolean here overrides the
   * retrieval setting. The "question-type" value uses memoryQuestionReasoningRoute. Assembly only.
   * @default true under RUNTIME_DEFAULT_RECALL, else false */
  readonly reasonOverMemories?: boolean | "question-type";
  /** Within an emitted answer contract, add PREFERENCE_CONTRACT_LINE when memoryQuestionAsksRecommendation fires on the pack's query: tailor
   * a recommendation to the user's stated preferences instead of refusing for want of a direct answer. Otherwise byte-identical to omitted;
   * facts stay under the contract's "do not invent" rule. Read like reasonOverMemories (own data true; an accessor is never invoked), it never
   * enables the arm or the contract and never reaches a store query. @default false */
  readonly preferenceAnswerContract?: boolean;
  /** Add a "Derived notes" section after the evidence: dated, cited timelines and counted lists folded from the admitted
   * conversation-fact records, no model call. An own data boolean here overrides the agent's memory.retrieval.derivedNotes;
   * only an own data true opts in. Never ranks, enables the arm or reaches a store query. @default false */
  readonly derivedNotes?: boolean;
  /** Add a cited preference profile (one line per subject) to the "Derived notes" section. An own data boolean here overrides the agent's
   * memory.retrieval.preferenceProfile; only an own data true opts in. Never ranks, enables the arm or reaches a store query. @default false */
  readonly preferenceProfile?: boolean;
  /** Rendering only: a canonical UTC question day, false to omit, or absent for generatedAt's UTC day.
   * Does not forward a search clock or change selected evidence. Invalid overrides omit the line. A run sets it with `RunInput.currentDate` (`runCurrentDay`). */
  readonly currentDate?: string | false;
}

/**
 * What a recall reports about itself.
 *
 * MEASUREMENTS AND IDENTIFIERS ONLY. No query text, no recalled content, no record bodies. The one
 * question this exists to answer is "why did the agent not remember X", and answering it needs the
 * shape of the retrieval (how many candidates, in which scopes, how long it took, was the result
 * truncated by the policy's budget) — never the material itself. A recall event carrying recalled
 * text would ship a user's memory to an operator's collector, which is the opposite of the row.
 */
export interface MemoryRecallDetail extends ContextRepairPolicyCitation, ContextRepairPolicyRecallNotices {
  /** Records the search returned before the pack's budget trimmed them. */
  readonly resultCount: number;
  /** Entries that survived into the pack. `resultCount - entryCount` is what the budget cut. */
  readonly entryCount: number;
  /** Entries the pack itself reports as omitted for budget. */
  readonly omitted: number;
  /** Which scopes were searched. A closed set from the agent's policy, never user-supplied. */
  readonly scopes: readonly string[];
  /** Wall time of the store search alone, so a slow turn can be attributed to retrieval or not. */
  readonly latencyMs: number;
  /** Measured list-backed repair recall boundaries, when search instrumentation is bypassed. */
  readonly recallStartedAt?: string;
  readonly recallEndedAt?: string;
  /** The retrieval mode the plan chose, for the same reason. */
  readonly mode: string;
  /** A recall failure. An unavailable working-memory lookup omits only that pin and reports a constant message. */
  readonly error?: string;
}

/** The narrow port `03c` calls for: core supplies it, the memory package never learns about traces. */
export type MemoryRecallObserver = (detail: MemoryRecallDetail) => void;

export interface ContextAssemblyRequest {
  readonly screenMemoryBlockWrite?: NonNullable<ToolExecutionContext["screenMemoryBlockWrite"]>;
  /** Repack the original ranked candidates after a block edit, without searching or calling a provider. */
  readonly onBlockRefreshReady?: (refresh: () => Promise<ContextPack>) => void;
  readonly memory: MemoryStore;
  readonly agent: AgentSpec;
  readonly input: RunInput;
  readonly context: RuntimeContext;
  readonly options?: ContextAssemblyOptions;
  /** Run-bound recall; absent preserves standalone direct search. */
  readonly recallMemory?: AgentMemoryRecall;
  /**
   * Optional recall observer. Absent ⇒ nothing is measured and nothing is allocated, so a caller that
   * does not want telemetry pays nothing. `@omega/core` depends on `@omega/memory`, never the
   * reverse, so the trace types cannot travel into the store; this port is how the measurement gets
   * back out without that edge.
   */
  readonly onRecalled?: MemoryRecallObserver;
}

/**
 * Agent recall when no retrieval policy is set. In the RUNTIME-AB-r1 DEV A/B (5ec83e87),
 * RTL2 improved on keyword recall at eight results with answer-time selection kept in both arms.
 *
 * Product defaults are ON (owner order "nothing off") except `joinCompletion` and `lexicalAssociation`: both are false here, as their store defaults are, after a measured recall loss (joinCompletion: packages/memory/src/memory-join-completion.ts:146-176; lexicalAssociation: docs/programs/memory-eval/VERDICT.md:1122-1126 with packages/memory/src/memory-lexical-association.ts:66-67). Every other recall option below is on, `reasonOverMemories: true`,
 * `conversationFactValidity: "auto"`, `episodicContext: true` and `sessionGroupedContext: true` included; the held rows (`selectionRerank`, `includeDiagnostics`)
 * are set explicitly and stay off. Weights, pools, anchors and other numeric parameters keep their own defaults.
 * An agent opts out of the whole profile by setting any own `memory.retrieval` ranking policy (it then replaces the
 * profile, as before), or of one assembly-only key (`answerFromRecalledEvidence`, `reasonOverMemories`, `derivedNotes`,
 * `preferenceProfile`, `jointAnswerSupport`, `preferenceAnswerContract`, `budgetFirstRecall`, `sessionGroupedContext`) by an own data `false`. A policy whose other keys are `ingestSeqTieBreak` / `ingestSeqRecency` keeps the profile, and their own data values are added on top of it (`PROFILE_LAYER_KEYS`).
 * The assembly-only keys are consumed by context assembly and never copied into a store query.
 */
export const RUNTIME_DEFAULT_RECALL = Object.freeze({
  mode: "hybrid", gistRescue: true, limit: 12,
  answerFromRecalledEvidence: true, derivedNotes: true, preferenceProfile: true, jointAnswerSupport: true, sessionGroupedContext: true,
  preferenceAnswerContract: true, budgetFirstRecall: true, preferenceIntent: true, predicatePairRecall: true,
  eventRangeExecute: true, termSpecificity: true, rankResolution: true, joinCompletion: false, replyPromotion: true,
  replyQueryGate: true, lexicalAssociation: false, legInterleave: true, contextKeys: true, gistBlend: true,
  factSourceFusion: true, factAugmentedKey: true, gistMargin: true, selectionNoPad: true, queryCenteredWindow: true,
  recencyFromValidTime: true, supersessionDemotion: true, supersessionOrder: true, aggregateExpansion: true,
  boundedQueryVariants: "fast", turnNeighbours: 1, rankFusion: "rrf",
  sessionSummaries: true, episodicContext: true, conversationFactValidity: "auto", reasonOverMemories: true, selectionRerank: "off", includeDiagnostics: false
} as const);

/** The default profile when the agent's own retrieval policy sets no ranking (absent, or only assembly-only keys); else undefined. */
function defaultAssemblyProfile(memory: Pick<MemoryQuery, "retrieval"> | undefined): typeof RUNTIME_DEFAULT_RECALL | undefined {
  const own = ownDataRetrieval(memory);
  return own === undefined || assemblyOnlyRetrieval(own) ? RUNTIME_DEFAULT_RECALL : undefined;
}

export async function assembleContextPack(request: ContextAssemblyRequest): Promise<ContextPack> {
  request = expandObservationalMemoryRequest(request); const digestShare = sessionDigestShareOf(request); if (digestShare !== undefined) return assembleWithSessionDigests(request, digestShare); const memoryPolicy = request.agent.memory ?? { enabled: false, scopes: [] };
  const query = assemblyRecallText(request.options) ?? projectSemanticGoal(request.input.input);
  if (!memoryPolicy.enabled || memoryPolicy.scopes.length === 0) {
    return emptyContextPack(query, request.options);
  }

  const recallPlan = planMemoryRecallSearch(query);
  const budgetFlag = ownDataBoolean(request.options, "budgetFirstRecall") ?? ownDataBoolean(memoryPolicy, "budgetFirstRecall")
    ?? ownDataBoolean(ownDataValue(memoryPolicy, "retrieval"), "budgetFirstRecall")
    ?? ownDataBoolean(defaultAssemblyProfile(memoryPolicy), "budgetFirstRecall");
  const requestedBudget = budgetFlag === true ? budgetFirstTokenBudget(request.options, memoryPolicy) : undefined;
  const budgetFirst = requestedBudget !== undefined;
  const maxDescriptor = budgetFirst && request.options ? Object.getOwnPropertyDescriptor(request.options, "maxEntries") : undefined;
  const explicitMax: number | undefined = maxDescriptor && Object.hasOwn(maxDescriptor, "value") && typeof maxDescriptor.value === "number"
    ? maxDescriptor.value : undefined;
  // RTL2: with no own-data retrieval policy, recall uses RUNTIME_DEFAULT_RECALL (its limit included).
  // Any explicit policy, even {}, keeps keyword recall and the limit of 8. A plain policy holding only
  // assembly-only keys sets no ranking, so it keeps the default; the answer flag still reaches search.
  const plannedRetrieval = ownDataRetrieval(recallPlan);
  const ownRetrieval = ownDataRetrieval(memoryPolicy);
  const policyRetrieval = assemblyOnlyRetrieval(ownRetrieval) ? undefined : ownRetrieval;
  const { limit: rtl2Limit, ...rtl2Profile } = RUNTIME_DEFAULT_RECALL;
  // The query copy of the profile: no assembly-only key reaches a store query.
  const rtl2Retrieval = recallRetrievalPolicy(withoutBudgetFirstRecall(rtl2Profile as AgentRetrievalPolicy))!;
  const defaultLimit = policyRetrieval === undefined ? rtl2Limit : 8;
  const ownAnswer = policyRetrieval === undefined ? ownDataBoolean(ownRetrieval, "answerFromRecalledEvidence") : undefined;
  // Fail closed: any own sessionSummaries that is not an own data true (a string, a number, null, an accessor) turns the step off.
  // Only the key is inspected; an accessor is not invoked. The same switch applies to the handoff upstream search below.
  const ownSummary = ownRetrieval !== null && typeof ownRetrieval === "object" && Reflect.getOwnPropertyDescriptor(ownRetrieval, "sessionSummaries") !== undefined
    ? ownDataBoolean(ownRetrieval, "sessionSummaries") === true : undefined;
  const baseRetrieval = policyRetrieval ?? { ...rtl2Retrieval,
    ...(ownAnswer === undefined ? {} : { answerFromRecalledEvidence: ownAnswer }),
    ...(ownSummary === undefined ? {} : { sessionSummaries: ownSummary }), ...profileLayerRetrieval(ownRetrieval) }; const resolveExtractor = factResolveExtractorFor(request), resolveMaxHops = resolveExtractor === undefined ? 1 : factResolveMaxHopsFor(request), resolveCandidateLimit = resolveExtractor === undefined ? undefined : factResolveCandidateLimitFor(request) ?? (resolveMaxHops >= 2 ? DEFAULT_MULTIHOP_CANDIDATE_LIMIT : undefined), packEntryLimit = (): number | undefined => budgetFirst ? explicitMax : request.options?.maxEntries ?? memoryPolicy.topK ?? (resolveCandidateLimit === undefined ? undefined : defaultLimit);
  const searchLimit = () => {
    if (!budgetFirst) return factResolveSearchLimit(memoryPolicy.topK ?? request.options?.maxEntries ?? defaultLimit, resolveCandidateLimit);
    return factResolveSearchLimit(Math.max(memoryPolicy.topK ?? explicitMax ?? defaultLimit, Math.min(200, Math.floor(requestedBudget / 60))), resolveCandidateLimit);
  };
  const configuredAnswer = request.options === undefined ? undefined : ownDataBoolean(request.options, "answerFromRecalledEvidence");
  // Run-bound recall copies retrieval options. Do not let that copy invoke an opt-in accessor:
  // it is OFF here just as it is in direct assembly. Ordinary omitted/false policies pass unchanged.
  const answerDescriptor = Object.getOwnPropertyDescriptor(baseRetrieval, "answerFromRecalledEvidence");
  const retrieval = configuredAnswer !== undefined ? withAnswerFlag(baseRetrieval, configuredAnswer)
    : answerDescriptor !== undefined && !Object.hasOwn(answerDescriptor, "value")
      ? withAnswerFlag(baseRetrieval, false, true)
      // No assembly-only key reaches a store query: mask budgetFirstRecall, then strictAnswerSupport and reasonOverMemories.
      : recallRetrievalPolicy(withoutBudgetFirstRecall(baseRetrieval));
  const boundRecall = ownField(request, "recallMemory");
  const recallMemory = budgetFirst && boundRecall !== undefined ? forBudgetFirstRecall(boundRecall) : boundRecall;
  const signal = ownField(request.input, "signal");
  let onlyZeroHitSearches = true;
  const search = async (query: MemoryQuery) => {
    signal?.throwIfAborted();
    const rawHits = await (recallMemory === undefined ? request.memory.search(query) : recallMemory(request.memory, query));
    const digestsAttached = sessionDigestAttachedLines.has(request); // a playbook its outcomes retired is not offered again
    const hits = rawHits.filter((hit) => !(digestsAttached && sessionDigestOf(hit.record) !== undefined) && !isRetiredPlaybook(hit.record));
    onlyZeroHitSearches &&= (query.limit ?? 0) > 0 && hits.length === 0;
    return hits;
  };
  const recallStartedAt = Date.now();
  // A store that is down must not take the run with it: recall degrades to nothing, and the detail says why.
  let recallError: string | undefined;
  let results: Awaited<ReturnType<MemoryStore["search"]>> = []; let primaryQuery: MemoryQuery | undefined;
  try {
    primaryQuery = {
      ...recallPlan,
      scopes: memoryPolicy.scopes,
      ...(request.options?.kinds !== undefined ? { kinds: [...request.options.kinds] } : memoryPolicy.kinds !== undefined ? { kinds: memoryPolicy.kinds } : {}),
      ...(ownField(request.input, "userId") !== undefined ? { ownerId: ownField(request.input, "userId")! } : {}), // the run's ids, never Object.prototype's (P-POLL PP-48)
      ...(ownField(request.input, "orgId") !== undefined ? { orgId: ownField(request.input, "orgId")! } : {}),
      ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}),
      agentId: request.agent.id,
      sessionId: request.context.sessionId,
      ...(request.options?.tags !== undefined ? { tags: [...request.options.tags] } : {}),
      ...(plannedRetrieval === undefined && retrieval !== undefined ? { retrieval: (budgetFirst && ownDataBoolean(request.options, "wideAnswerBudget") === true) || factResolveVerifyBridgeFor(request) ? withVariantPoolFollowsLimit(retrieval) : retrieval } : {}),
      ...((() => { const d = canonicalContextDay(ownDataValue(request.options, "currentDate")); return d !== undefined ? { now: d } : resolveMaxHops >= 2 ? { now: new Date().toISOString() } : {}; })()),
      limit: searchLimit()
    }; results = await search(primaryQuery);
    // derived episodes and playbooks never take the slots of the facts that answer the query. Skipped when
    // the caller asked for specific kinds or tags: then it chose what to recall.
    if (primaryQuery.kinds === undefined && primaryQuery.tags === undefined) {
      // The extra searches are best effort: if one fails, the primary rows stand and recall is not reported as failed.
      try {
        results = await reserveFactSlots({ results, query, primaryQuery, limit: primaryQuery.limit ?? searchLimit(), search });
      } catch (error) {
        if (signal?.aborted === true) throw error;
      }
    }
  } catch (error) {
    recallError = error instanceof Error ? error.message : String(error);
  }
  signal?.throwIfAborted();
  // A handoff target recalls the SESSION records of the agents the conversation came through: the user's words
  // belong to the conversation, not to the agent that happened to take the first turn.
  const upstream = handoffUpstreamAgents(request.input.metadata, request.agent.id);
  const carriedText = [
    typeof request.input.input === "string" ? request.input.input : JSON.stringify(request.input.input),
    ...(request.input.history ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
  ];
  // A hop's turn is "<handoff note>\n\nOriginal request: <the customer's words>"; compare the words, not the note.
  const words = (text: string): string => text.slice(Math.max(0, text.indexOf("Original request: ") + (text.includes("Original request: ") ? "Original request: ".length : 0))).trim();
  const alreadyCarried = (content: string): boolean => {
    // the customer's sentence, not an attachment placeholder written on the lines after it
    const needle = words(content).split("\n")[0]!.trim();
    return needle.length > 0 && carriedText.some((text) => text.includes(needle));
  };
  if (upstream.length > 0 && memoryPolicy.scopes.includes("session")) {
    const seen = new Set(results.map((result) => result.record.id));
    for (const upstreamAgentId of upstream) {
      try {
        const extra = await search({
          ...recallPlan,
          scopes: ["session"],
          ...(request.options?.kinds !== undefined ? { kinds: [...request.options.kinds] } : memoryPolicy.kinds !== undefined ? { kinds: memoryPolicy.kinds } : {}),
          ...(ownField(request.input, "userId") !== undefined ? { ownerId: ownField(request.input, "userId")! } : {}),
          ...(ownField(request.input, "orgId") !== undefined ? { orgId: ownField(request.input, "orgId")! } : {}),
          ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}),
          agentId: upstreamAgentId,
          sessionId: request.context.sessionId,
          // Exact plans take precedence. An explicit ranking policy passes only the validated recap opt-in upstream.
          ...(plannedRetrieval !== undefined ? {} : policyRetrieval === undefined
            ? { retrieval: { ...rtl2Retrieval, ...(ownSummary === undefined ? {} : { sessionSummaries: ownSummary }), ...profileLayerRetrieval(ownRetrieval) } }
            : ownSummary === true ? { retrieval: { sessionSummaries: true } } : {}),
          limit: searchLimit()
        });
        for (const result of extra) {
          // A record the hop already carries in its history or its input would only say the same thing twice. A seen recap copy yields to a ranked one.
          if ((!seen.has(result.record.id) || (recapSwitchOn(plannedRetrieval ?? retrieval) && rankedOverRecap(results, result))) && !alreadyCarried(result.record.content)) {
            results = [...(seen.has(result.record.id) ? results.filter((row) => row.record.id !== result.record.id) : results), result];
            seen.add(result.record.id);
          }
        }
      } catch (error) {
        recallError ??= error instanceof Error ? error.message : String(error);
      }
      signal?.throwIfAborted();
    }
  }
  // Recaps fill spare slots after ranked evidence, including evidence merged from upstream sessions.
  if (recapSwitchOn(plannedRetrieval ?? retrieval) && results.some(isRecapRow)) { // F1: only with the switch on; off, a port's rows keep their order and count
    const pool = boundSelectionPool(plannedRetrieval ?? retrieval);
    // Ranked rows (main, then upstream) first, so no recap takes a ranked row's entry or token room at the pack's cut;
    // on the budget-first path the recaps are also held to the room the pick leaves (budgetFirstPickLimit).
    const ranked = results.filter((row) => !isRecapRow(row));
    const room = budgetFirst ? budgetFirstPickLimit(pool) - ranked.length : Number.POSITIVE_INFINITY;
    results = [...ranked, ...results.filter(isRecapRow).slice(0, Math.max(0, room))];
  }
  const recallLatencyMs = Math.max(0, Date.now() - recallStartedAt); const standing = await standingDirectivesForRequest(request, memoryPolicy.scopes, query); const factResolvePool = resolveExtractor !== undefined && results.length > 0 ? await prepareFactResolveSection(request, results, query, resolveExtractor, resolveCandidateLimit, packEntryLimit(), requestedBudget ?? request.options?.tokenBudget ?? memoryPolicy.contextBudget ?? Number.POSITIVE_INFINITY, signal, primaryQuery, retrieval?.mode ?? "hybrid") : undefined, preResolved = factResolvePool?.preResolved, sectionPlan = factResolvePool?.plan; if (factResolvePool !== undefined) results = factResolvePool.results; const always = await alwaysKindResults(request, memoryPolicy.scopes, query), withAlwaysRoom = (limit: number | undefined) => limit === undefined ? undefined : limit + always.length; if (always.length > 0) results = withAlwaysRows(always, results); // with factResolve on, resolve before the pack is budgeted (multi-hop when factResolveMaxHops >= 2) and plan the resolved-facts section's share of the budget

  let confirmedEmpty = false; const buildRows = (blocks: ContextPackBlockEntry[], rows: typeof results, rowBudget: number): ContextPack => { const built = buildContextPack(rows, { query, blocks, maxEntries: resolveCandidateLimit === undefined ? (budgetFirst ? withAlwaysRoom(explicitMax) ?? rows.length : withAlwaysRoom(request.options?.maxEntries ?? memoryPolicy.topK) ?? rows.length) : withAlwaysRoom(packEntryLimit()) ?? rows.length, tokenBudget: rowBudget, ...(budgetFirst ? { budgetFirstRecall: true } : {}), ...(request.options?.strictBudget === undefined ? {} : { strictBudget: request.options.strictBudget }), ...(memoryAnswerArmOn(request) ? { answerFromRecalledEvidence: true } : {}), ...(sessionGroupedContextOn(request) ? { sessionGroupedContext: true } : {}), ...assemblyPackForms(request) }); confirmedEmpty = onlyZeroHitSearches && recallError === undefined && blocks.length === 0; return budgetFirst ? withMemoryAnswerContract(built, request, recallError !== undefined, true, confirmedEmpty) : built; }; // build() below over the given rows and row budget; only a planned resolved-facts section uses it
  const build = (blocks: ContextPackBlockEntry[]) => {
    const built = buildContextPack(results, {
      query,
      blocks,
      maxEntries: resolveCandidateLimit === undefined ? (budgetFirst ? withAlwaysRoom(explicitMax) ?? results.length : withAlwaysRoom(request.options?.maxEntries ?? memoryPolicy.topK) ?? results.length) : withAlwaysRoom(packEntryLimit()) ?? results.length,
      tokenBudget: requestedBudget ?? request.options?.tokenBudget ?? memoryPolicy.contextBudget ?? Number.POSITIVE_INFINITY,
      ...(budgetFirst ? { budgetFirstRecall: true } : {}),
      ...(request.options?.strictBudget === undefined ? {} : { strictBudget: request.options.strictBudget }),
      ...(memoryAnswerArmOn(request) ? { answerFromRecalledEvidence: true } : {}),
      ...(sessionGroupedContextOn(request) ? { sessionGroupedContext: true } : {}), ...assemblyPackForms(request)
    });

    // A budget-first answer contract can cut the candidate prefix; report only its final membership.
    confirmedEmpty = onlyZeroHitSearches && recallError === undefined && blocks.length === 0;
    return budgetFirst ? withMemoryAnswerContract(built, request, recallError !== undefined, true, confirmedEmpty) : built;
  };
  const finish = async (pack: ContextPack) => withStandingDirectivesSection(standing, withUpdateWording(request, emitFactResolveDiagnostics(request, appendDeferredMemoryAnswerBasis(await withFactResolution(withRecordTimes(withAnswerAids(withDerivedNotes(
    budgetFirst ? pack : withMemoryAnswerContract(pack, request, recallError !== undefined, false, confirmedEmpty), request), request), request), request, preResolved, sectionPlan), request))));
  return assembleWithPinnedBlocks(request, memoryPolicy.sharedBlockIds ?? [], sectionPlan?.section === undefined ? build : (blocks: ContextPackBlockEntry[]) => buildWithResolvedSection(blocks, buildRows, results, sectionPlan.section!), finish, () => ({
    resultCount: results.length, scopes: [...memoryPolicy.scopes], latencyMs: recallLatencyMs,
    mode: plannedRetrieval?.mode ?? baseRetrieval.mode ?? "keyword", ...(recallError !== undefined && { error: recallError }), ...factResolveDetailFor(request)
  }));
}

/** The opt-in derived-notes section (own data true only), folded from the admitted records and added after the evidence.
 * It never displaces evidence: a finite budget it would overflow omits it and the pack says so (`derivedNotesOmitted: "budget"`).
 * No note leaves the pack exactly as it was. */
function withDerivedNotes(pack: ContextPack, request: ContextAssemblyRequest): ContextPack {
  const notesOn = answerOptionOn(request, "derivedNotes"), profileOn = answerOptionOn(request, "preferenceProfile");
  if ((!notesOn && !profileOn) || pack.entries.length === 0) return pack;
  const records = pack.entries.map(({ record }) => record);
  // A profile never repeats an attribute the derived notes already render as a timeline.
  const notes = mergeDerivedNotes(notesOn ? buildDerivedNotes(records) : undefined,
    profileOn ? buildPreferenceProfile(records, notesOn ? derivedStateNoteKeys(records) : undefined) : undefined);
  if (notes === undefined) return pack;
  const added = Math.ceil((notes.text.length + 1) / 4);
  if (Number.isFinite(pack.tokenBudget) && pack.totalEstimatedTokens + added > pack.tokenBudget) {
    const { version: _dropped, ...bare } = pack;
    const reported = { ...bare, derivedNotesOmitted: "budget" as const };
    return { ...reported, version: createContextPackVersion(reported) };
  }
  const totalEstimatedTokens = pack.totalEstimatedTokens + added;
  const { version: _version, ...rest } = pack;
  const augmented = { ...rest, derivedNotes: fenceUntrustedMemorySection(notes.text), totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0 }) };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

/** Strict day-only rendering option; do not broaden this into a free-form request clock. */
function canonicalContextDay(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/u.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : undefined;
}
function memoryAnswerCurrentDate(pack: ContextPack, options: ContextAssemblyOptions | undefined): string | undefined {
  const descriptor = options === undefined ? undefined : Object.getOwnPropertyDescriptor(options, "currentDate");
  if (descriptor !== undefined) return "value" in descriptor ? canonicalContextDay(descriptor.value) : undefined;
  // generatedAt belongs to the trusted pack builder, not input metadata or a recalled record.
  const generated = new Date(pack.generatedAt);
  return Number.isFinite(generated.getTime()) ? canonicalContextDay(generated.toISOString().slice(0, 10)) : undefined;
}

/**
 * Session-grouped rendering is on by default for agent recall, read like the other defaults-on assembly keys: an own data boolean on
 * the assembly options, else on the agent's retrieval policy, else the runtime default profile (no policy, or only assembly-only keys).
 * An inherited value or an accessor counts as unset and its getter is never invoked. A direct store search keeps its own default (off).
 */
function sessionGroupedContextOn(request: ContextAssemblyRequest): boolean {
  return answerOptionOn(request, "sessionGroupedContext");
}

/** The answer arm is on only by an own true: the assembly override first, else the agent's retrieval policy. */
function memoryAnswerArmOn(request: ContextAssemblyRequest): boolean {
  return answerOptionOn(request, "answerFromRecalledEvidence");
}

/** An answer-contract switch, read like the arm: an own data boolean on the assembly options, else on the agent's retrieval policy.
 * reasonOverMemories alone also takes the own data string "question-type": on only when the frozen route routes `query`. */
function answerOptionOn(request: ContextAssemblyRequest, key: "answerFromRecalledEvidence" | "reasonOverMemories" | "preferenceAnswerContract" | "derivedNotes" | "jointAnswerSupport" | "preferenceProfile" | "sessionGroupedContext" | "recordTimes", query = ""): boolean {
  // Own DATA values only: an accessor is never invoked, so it can neither opt in nor throw here.
  const read = (source: object): boolean | "question-type" | undefined => {
    const data = ownDataValue(source, key);
    return typeof data === "boolean" ? data : key === "reasonOverMemories" && data === "question-type" ? data : undefined;
  };
  const override = request.options === undefined ? undefined : read(request.options);
  const policy = ownDataRetrieval(request.agent.memory);
  const value = override ?? (policy === undefined ? undefined : read(policy)) ?? read(defaultAssemblyProfile(request.agent.memory) ?? {});
  return value === true || (value === "question-type" && memoryQuestionReasoningRoute(query).routed);
}

/**
 * An answer-side switch, default ON: read like `answerOptionOn` (own data boolean on the assembly options, else on the agent's
 * retrieval policy, else the default profile), but a key nobody set is true. Only an own data `false` turns it off; an accessor
 * is never invoked, and an inherited value, an own `undefined` or a non-boolean counts as absent.
 */
export function answerSideOn(request: Pick<ContextAssemblyRequest, "agent" | "options">, key: string): boolean {
  const read = (source: object | undefined): boolean | undefined => {
    const data = source === undefined ? undefined : ownDataValue(source, key);
    return typeof data === "boolean" ? data : undefined;
  };
  const policy = ownDataRetrieval(request.agent.memory);
  return read(request.options) ?? read(policy) ?? read(defaultAssemblyProfile(request.agent.memory)) ?? true;
}

const QUESTION_LEAD = /^(?:what|who|whom|whose|which|when|where|why|how|do|does|did|is|are|was|were)\b/iu;

/**
 * Whether a user turn reads as a question about the past, the gate every answer-side stage shares. A question mark ends it, or it
 * opens with a wh-word, "how", or an auxiliary (do/does/did/is/are/was/were). A task such as "Write a config with a timeout" is not.
 * A heuristic: an imperative that opens with "do" ("Do the dishes") passes, and its false-positive rate on task turns is unmeasured.
 */
export function memoryQuestionShaped(query: string): boolean {
  if (typeof query !== "string") return false;
  const text = query.trim();
  return text.length > 0 && (text.endsWith("?") || QUESTION_LEAD.test(text));
}

/** Answer aids a stage adds to the pack after the derived notes. Empty for now, so the pack passes through as the same object. */
const ANSWER_AID_BUILDERS: readonly ((pack: ContextPack, request: ContextAssemblyRequest) => ContextPack)[] = [];

function withAnswerAids(pack: ContextPack, request: ContextAssemblyRequest): ContextPack {
  return ANSWER_AID_BUILDERS.reduce((current, build) => build(current, request), pack);
}

/** Renders a pack the way selection and the reported size measure it: without the omitted-memories notice, which reports a
 * selection already made. The notice is outside the budget: it counts in neither selection, totalEstimatedTokens nor overflowTokens. */
function renderContextPackForBudget(pack: ContextPack): string {
  return renderContextPack({ ...pack, omitted: 0 });
}

/** Find the last fitting whole-unit prefix after the complete candidate pack failed to fit.
 * The builder already validated and flattened each dialogue group contiguously. Nonempty prefix
 * cost grows: adding evidence can turn the grounded fallback into a longer supported contract,
 * never the reverse. Probe logarithmically rather than render every growing prefix. */
function fittingAnswerPrefix(pack: ContextPack, policyFor: (entries: ContextPack["entries"]) => string): ContextPack["entries"] {
  // Use only endpoints of groups that the evidence builder already admitted in member order.
  const ends = [0];
  for (const [index, entry] of pack.entries.entries()) {
    const group = entry.dialogueGroup;
    if (group === undefined || entry.record.id === group.recordIds.at(-1)) ends.push(index + 1);
  }
  let fit = 0, overflow = ends.length - 1;
  while (fit + 1 < overflow) {
    const mid = Math.floor((fit + overflow) / 2);
    const entries = pack.entries.slice(0, ends[mid]);
    const chars = renderContextPackForBudget({ ...pack, entries, answerPolicy: policyFor(entries) }).length;
    if (Math.ceil(chars / 4) <= pack.tokenBudget) fit = mid;
    else overflow = mid;
  }
  return pack.entries.slice(0, ends[fit]);
}

/** The one line reasonOverMemories adds to an answer contract. The reasoning stays hidden: a product reply is streamed. */
export const REASON_OVER_MEMORIES_LINE = "Before you answer, work out privately: the date each relevant memory refers to "
  + "(use its source time, not its write time), which conversation it comes from, and who said it. "
  + "For dated changes, use the value valid at the time asked. Use the requested short form (name, date, number or list) when it fits. Keep required units, qualifiers and reasons. Do not show this reasoning.";

/**
 * The line that replaces the bare missing-fact reply in the automatic answer mode (reasonOverMemories on, no explicit
 * mode) when admitted evidence supports the live question (the `evidence` gate): answer the supported part, name the
 * specific missing part, and keep the exact phrase for the whole reply only when the memories support none of it.
 * It is used only with reasoned abstention, so its phrase is "not in memory".
 */
const MEMORY_PARTIAL_ANSWER_LINE = "Answer the part the memories support and name the part they lack "
  + '("I have X; your Y is not in memory."). '
  + "If they support none of it, say exactly: not in memory.";

function mandatoryMemoryAnswerPolicy(mode: MemoryAnswerMode, answerPolicyGate: EvidenceGate | undefined, recallFailed: boolean,
  reasonOverMemories = false, preferenceContract = false, reasonedAbstention = false, sameSourceNewestWins = false, reasoningLine = REASON_OVER_MEMORIES_LINE): string {
  const phrase = reasonedAbstention ? "not in memory" : "no information available";
  const refusal = reasonedAbstention && answerPolicyGate === "evidence" ? MEMORY_PARTIAL_ANSWER_LINE : `If the memories do not contain the answer, say exactly: ${phrase}.`;
  return [
    // answerPolicy is a string in both pack and version. Keep the audit marker INSIDE that string
    // so existing serialization and version hashing retain it without a new schema or unbound field.
    ...(answerPolicyGate === undefined ? [] : [`answerPolicyGate: ${answerPolicyGate}`]),
    answerPolicyGate === "grounded-no-support" ? [
      "Memory answer contract (not a stored fact):",
      "Use ONLY the recalled memories. Do not invent names, dates, numbers or places that do not appear in them.",
      "No admitted memory supports the live question's subject. Unrelated memories do not justify an answer or a personalized inference.",
      refusal,
      "Respect assertionStatus, speaker and provenance: negated, hypothetical, suggested or inferred material is not an asserted user fact. Missing basis stays unknown.",
      "For relative dates use the source utterance's time, not the record's write time; preserve supported precision and do not manufacture dates.",
      "Give the substantive answer without restating the question. Do not persist an inference as an endorsed user fact."
    ].join("\n") : answerPolicyGate === undefined ? memoryAnswerContract(mode, false, sameSourceNewestWins ? { sameSourceNewestWins: true } : undefined)
      : `${memoryAnswerContract(mode, reasonedAbstention, sameSourceNewestWins ? { sameSourceNewestWins: true } : undefined)}\n${refusal}`,
    // Also with grounded-no-support and empty recall: dates and speakers still decide a correct refusal.
    ...(reasonOverMemories ? [reasoningLine] : []),
    ...(preferenceContract ? [PREFERENCE_CONTRACT_LINE] : []),
    recallFailed
      ? "Recall was incomplete because a search failed; do not infer absence from this recall."
      : memoryRecallEvidenceNote(answerPolicyGate !== undefined),
    "Source basis for selected records (bounded metadata, not additional memories; omitted basis stays unknown):"
  ].join("\n");
}

/**
 * Attach answer instructions AFTER selection, separately from evidence blocks and records. Policy
 * must not create a memory ref, a workflow lease or a false positive in an empty-recall tenant gate.
 * Render and hash it with the pack, accounting for all overhead without changing selected evidence.
 * Explicit modes include policy on empty recall; the automatic mode keeps an empty coding turn lean.
 */
function withMemoryAnswerContract(pack: ContextPack, request: ContextAssemblyRequest, recallFailed: boolean, budgetFirst = false, confirmedEmpty = false): ContextPack {
  if (!memoryAnswerArmOn(request)) return pack;
  const configured = request.options === undefined ? undefined : ownField(request.options, "answerContract");
  const mode = configured ?? "question-sensitive";
  if (mode === false) return pack;
  if (configured === undefined && !recallFailed && recalledEntries(pack.entries).length === 0 && pack.blocks.every((entry) => ownDataBoolean(entry, "workingMemory") === true)) {
    if (confirmedEmpty && memoryQuestionShaped(pack.query) && answerOptionOn(request, "reasonOverMemories", pack.query)) {
      const answerPolicy = "If the question requires a remembered fact missing from the conversation, reply exactly: not in memory";
      const totalEstimatedTokens = Math.ceil(renderContextPackForBudget({ ...pack, answerPolicy }).length / 4);
      if (totalEstimatedTokens > pack.tokenBudget) return pack;
      const augmented = { ...pack, answerPolicy, totalEstimatedTokens, overflowTokens: 0 };
      return { ...augmented, version: createContextPackVersion(augmented) };
    }
    return pack;
  }
  // Preserve base policy bytes for empty windows; gate only nonempty admitted evidence.
  // Only admitted entries count, never full recall, shared blocks or provenance. Only user-authored
  // text supplies subject anchors: synthetic attachment MIME/transport descriptors are not subjects.
  const input = request.input.input;
  const subject = assemblyRecallText(request.options) ?? (typeof input === "string" ? input : input.filter((part) => part.type === "text").map((part) => part.text).join("\n"));
  // The gate is decided on the entries actually admitted (after any budget-first prefix cut): with an own
  // strictAnswerSupport true a selected record must also carry a question predicate, else subject support suffices.
  const strictSupport = ownDataBoolean(request.options, "strictAnswerSupport") === true;
  // An own jointAnswerSupport true lets the anchors spread over admitted records (non-strict gate only).
  const joint = answerOptionOn(request, "jointAnswerSupport");
  const gateFor = (admitted: ContextPack["entries"]): EvidenceGate | undefined => { const entries = recalledEntries(admitted);
    if (entries.length === 0) return undefined; if (hasGroundedMultiHopSupport(request, entries)) return "evidence";
    const strictAbst = ownDataBoolean(request.options, "strictAbstention") === true;
    const entryTexts = entries.map(({ record }) => ownDataBoolean(request.options, "answerSupportRenderedRows") === true ? contextPackRowText(record) : record.content);
    const attachedDigests = sessionDigestAttachedLines.get(request);
    // Strict abstention gates factual queries on recalled entries only; recommendation requests with digests still use stated user preferences.
    if (attachedDigests !== undefined && attachedDigests.length > 0 && answerOptionOn(request, "preferenceAnswerContract") && memoryQuestionAsksRecommendation(pack.query).fires) return "evidence";
    const includeDigestsInGate = attachedDigests !== undefined && attachedDigests.length > 0 && !strictAbst;
    const selected = includeDigestsInGate ? [...entryTexts, ...attachedDigests] : entryTexts;
    const supported = strictSupport ? hasAnswerSupport(subject, selected, { requirePredicate: true }) : ownDataBoolean(request.options, "answerSupportCalendarWeak") === true ? calendarWeakSubjectSupport(subject, selected, joint)
      : hasAnswerSubjectSupport(subject, selected) || (joint && hasJointAnswerSubjectSupport(subject, entryTexts));
    return supported ? "evidence" : "grounded-no-support";
  }; if (shouldSkipOpenBookNoSupportContract(request, pack, configured, subject, gateFor)) return pack;
  // "question-type" reads the recall query (pack.query: the projected goal that recall searched with).
  const reason = answerOptionOn(request, "reasonOverMemories", pack.query);
  // The recommendation gate reads the same query; unfired or off is byte-identical to omitted.
  const preference = answerOptionOn(request, "preferenceAnswerContract") && memoryQuestionAsksRecommendation(pack.query).fires;
  const reasonedAbstention = reason && configured === undefined && !recallFailed && memoryQuestionShaped(subject);
  const sameSourceNewestWins = factResolveExtractorFor(request) !== undefined && factResolveWordingOn(request), policyFor = (entries: ContextPack["entries"]) => answerPolicyFor(request, subject, gateFor(entries), (gate, abstention) => mandatoryMemoryAnswerPolicy(mode, gate, recallFailed, reason, preference, abstention, sameSourceNewestWins, reasoningLineFor(request)), reasonedAbstention, reason && configured === undefined && !recallFailed);
  let content = policyFor(pack.entries);
  let renderedChars = renderContextPackForBudget({ ...pack, answerPolicy: content }).length;
  if (budgetFirst && pack.entries.length > 0 && Math.ceil(renderedChars / 4) > pack.tokenBudget) {
    const entries = fittingAnswerPrefix(pack, policyFor);
    // The policy plus even the first unit overflows the budget: serve the evidence that fits on its own, without the
    // policy, and say so, rather than recalling nothing. (An own false for budgetFirstRecall or the answer arm never gets here.)
    const noEvidence = recalledEntries(entries).length === 0; if (noEvidence && Math.ceil(renderContextPackForBudget(pack).length / 4) <= pack.tokenBudget) {
      const { version: _version, ...bare } = pack;
      const skipped = { ...bare, answerPolicySkipped: "budget" as const };
      return { ...skipped, version: createContextPackVersion(skipped) };
    }
    pack = { ...pack, entries, omitted: pack.omitted + pack.entries.length - entries.length };
    if (noEvidence && pack.blocks.length === 0 && configured === undefined && !recallFailed) {
      const empty = { ...pack, totalEstimatedTokens: entries.length === 0 ? 0 : Math.ceil(renderContextPackForBudget(pack).length / 4), overflowTokens: 0 };
      return { ...empty, version: createContextPackVersion(empty) };
    }
    content = policyFor(entries);
    renderedChars = renderContextPackForBudget({ ...pack, answerPolicy: content }).length;
  }
  // Optional provenance and date never displace admitted evidence or mandatory instructions.
  // Even unbounded packs admit at most 2048 characters per basis row; IDs are not truncated.
  const currentDate = memoryAnswerCurrentDate(pack, request.options);
  if (currentDate !== undefined) {
    const dated = `Current date (UTC): ${currentDate}.\n${content}`;
    const datedChars = renderContextPackForBudget({ ...pack, answerPolicy: dated }).length;
    // Date overhead precedes optional basis, but never displaces evidence or mandatory policy.
    if (!Number.isFinite(pack.tokenBudget) || Math.ceil(datedChars / 4) <= pack.tokenBudget) {
      content = dated;
      renderedChars = datedChars;
    }
  }
  if (factResolveExtractorFor(request) !== undefined) { factResolveBasisDeferred.add(request); } else for (const { citation, record } of recalledEntries(pack.entries)) {
    const row = JSON.stringify({ citation, ...memoryAnswerBasis(record) });
    if (row.length > 2048) continue;
    const nextChars = renderedChars + 1 + row.length;
    if (Number.isFinite(pack.tokenBudget) && Math.ceil(nextChars / 4) > pack.tokenBudget) continue;
    content += `\n${row}`;
    renderedChars = nextChars;
  }
  const renderedPack = { ...pack, answerPolicy: content };
  if (ownDataBoolean(request.options, "strictAbstention") === true && gateFor(pack.entries) === "grounded-no-support") {
    strictAbstentionNoSupport.add(request);
  }
  // Use the store's complete content renderer and four-characters-per-token estimate, not a sum of
  // independently rounded content estimates. Selection has already finished; do not repack here.
  const totalEstimatedTokens = Math.ceil(renderContextPackForBudget(renderedPack).length / 4);
  const augmented = {
    ...renderedPack,
    totalEstimatedTokens,
    overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0
  };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

/** The agent ids a handoff hop says the conversation already went through (not the target itself). */
function handoffUpstreamAgents(metadata: JsonObject | undefined, selfId: string): string[] {
  const from = metadata?.["handoffFrom"];
  return Array.isArray(from) ? [...new Set(from.filter((id): id is string => typeof id === "string" && id !== selfId))] : [];
}

function emptyContextPack(query: string, options: ContextPackOptions = {}): ContextPack {
  const generatedAt = nowIso();
  const packWithoutVersion = {
    query,
    blocks: [...(options.blocks ?? [])],
    entries: [],
    totalEstimatedTokens: (options.blocks ?? []).reduce((total, block) => total + block.estimatedTokens, 0),
    omitted: 0,
    tokenBudget: options.tokenBudget ?? Number.POSITIVE_INFINITY,
    generatedAt
  };
  return {
    ...packWithoutVersion,
    version: createContextPackVersion(packWithoutVersion)
  };
}

async function assembleWithPinnedBlocks(request: ContextAssemblyRequest, ids: readonly string[],
  build: (blocks: ContextPackBlockEntry[]) => ContextPack, finish: (pack: ContextPack) => ContextPack | Promise<ContextPack>,
  detail: () => Omit<MemoryRecallDetail, "omitted" | "entryCount">): Promise<ContextPack> {
  const assemble = async (refresh: boolean) => {
    const shared = await sharedMemoryBlocksForRequest(request, ids);
    const signal = ownField(request.input, "signal");
    signal?.throwIfAborted();
    let blocks = shared;
    let unavailable = false;
    try {
      blocks = await promiseWithAbort(withWorkingMemoryPin(request, shared), signal, () => new Error("Working memory lookup aborted."));
    } catch {
      // Only this optional lookup degrades. Connector errors stay unreported, since they may contain block content.
      unavailable = true;
    }
    signal?.throwIfAborted();
    const pack = build(blocks);
    if (!refresh || unavailable) {
      try {
        request.onRecalled?.({ ...detail(), ...recallTextDiagnostic(request.options), entryCount: pack.entries.length, omitted: pack.omitted,
          ...(unavailable && { error: "Working memory lookup unavailable." }) });
      } catch {
        // Telemetry is never the reason a run fails.
      }
    }
    return await finish(pack);
  };
  const pack = await assemble(false);
  ownField(request, "onBlockRefreshReady")?.(() => assemble(true));
  return pack;
}

async function withWorkingMemoryPin(request: ContextAssemblyRequest, shared: ContextPackBlockEntry[]): Promise<ContextPackBlockEntry[]> {
  const policy = effectiveWorkingMemory(ownField(request.agent, "memory"));
  if (!policy || !isMemoryConnector(request.memory)) return shared;
  const orgId = blockOrganization(request.memory, request.input);
  // Use the same identity source as shared blocks and record recall, including standalone assembly.
  const userId = ownField(request.input, "userId"), workspaceId = ownField(request.input, "workspaceId");
  const run = { agent: request.agent, sessionId: request.context.sessionId, ...(userId ? { userId } : {}),
    ...(orgId ? { orgId } : {}), ...(workspaceId ? { workspaceId } : {}) };
  if (policy.scope === "user" && !ownField(run, "userId")) return shared;
  const screen = ownField(request, "screenMemoryBlockWrite");
  // Lookup is read-only. Standalone assembly has no runtime write screen or durable seed.
  const block = await resolveWorkingMemory(request.memory, run, policy, "lookup", screen ?? (async (value) => value));
  return block ? [{ block, citation: `block:${block.id}`, reason: "working memory", workingMemory: true,
    estimatedTokens: estimateContextTokens(`Working memory:\n${block.content}`) }, ...shared] : shared;
}

async function sharedMemoryBlocksForRequest(request: ContextAssemblyRequest, sharedBlockIds: readonly string[]): Promise<ContextPackBlockEntry[]> {
  if (!isMemoryConnector(request.memory) || sharedBlockIds.length === 0) {
    return [];
  }
  ownField(request.input, "signal")?.throwIfAborted();
  // No organization check here. Shared blocks carry no orgId, so the check bound nothing on this read and made a
  // multi-tenant run without an orgId throw where K completes. The agent editors and the managed working block check it.
  const blocks = await request.memory.listBlocks(cleanMemoryBlockFilter({
    ids: sharedBlockIds,
    agentId: request.agent.id,
    ...(ownField(request.input, "userId") !== undefined ? { ownerId: ownField(request.input, "userId")! } : {}), // never Object.prototype's ids (P-POLL PP-48)
    ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}),
    ...(agentMemoryNamespace(request) !== undefined ? { namespace: agentMemoryNamespace(request)! } : {}) // own namespace only (P-POLL PP-48)
  }));
  // Fail closed on identity. The store's block filter skips the owner (and workspace) check when the
  // filter carries none, which is right for listing blocks but would hand an owned block to a run that
  // names no user. A block bound to an owner or a workspace reaches only a run with that SAME identity;
  // a block bound to neither is shared with every run, as before.
  const visible = blocks.filter((block) => !isManagedWorkingBlock(block) &&
    (blockScopeField(block, "ownerId") === undefined || blockScopeField(block, "ownerId") === ownField(request.input, "userId")) &&
    (blockScopeField(block, "workspaceId") === undefined || blockScopeField(block, "workspaceId") === ownField(request.input, "workspaceId"))
  );
  return visible.map((block) => ({
    citation: `block:${block.id}`,
    block,
    estimatedTokens: estimateContextTokens(block.content),
    reason: memoryBlockReason(block)
  }));
}

// The two helpers below mirror the store module's private `cleanMemoryBlockFilter` /
// `estimateTokens` — trivial spread-cleaner and token estimator, duplicated rather than exported
// from `@omega/memory` (no new public name) and kept byte-identical in behaviour.
function cleanMemoryBlockFilter(value: {
  readonly ids?: readonly string[];
  readonly scope?: MemoryBlock["scope"];
  readonly agentId?: string;
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly namespace?: string;
}): MemoryBlockFilter {
  return {
    ...(filterField(value, "ids") !== undefined ? { ids: filterField(value, "ids")! } : {}), // the filter's fields, never Object.prototype's (P-POLL PP-48)
    ...(filterField(value, "scope") !== undefined ? { scope: filterField(value, "scope")! } : {}),
    ...(filterField(value, "agentId") !== undefined ? { agentId: filterField(value, "agentId")! } : {}),
    ...(filterField(value, "ownerId") !== undefined ? { ownerId: filterField(value, "ownerId")! } : {}),
    ...(filterField(value, "workspaceId") !== undefined ? { workspaceId: filterField(value, "workspaceId")! } : {}),
    ...(filterField(value, "namespace") !== undefined ? { namespace: filterField(value, "namespace")! } : {})
  };
}

function estimateContextTokens(value: string): number {
  return Math.max(1, Math.ceil(value.length / 4));
}

function memoryBlockReason(block: MemoryBlock): string {
  const parts = [block.scope, block.namespace, block.tags.length ? `tags:${block.tags.join(",")}` : undefined, block.readOnly ? "read-only" : "editable"].filter(
    (item): item is string => Boolean(item)
  );
  return parts.join(" ");
}

export type ContextVersionSource = "runtime" | "snapshot_replay" | "manual" | "eval" | "release";
export type ContextVersionCaptureMode = "summary" | "rendered";

/** What `createContextVersionRecord` and `ContextVersionRegistry.capture` record about one assembled context. */
export interface ContextVersionRecordCreateInput extends ContextRepairPolicyCitation {
  /** The assembled context pack to record. */
  readonly pack: ContextPack;
  /** The agent the context was built for; its id and name are recorded. */
  readonly agent: AgentSpec;
  /** The run the context belongs to; its run, trace, session, user and workspace ids are recorded. */
  readonly context?: RuntimeContext;
  /**
   * Where the context came from: `"runtime"`, `"snapshot_replay"`, `"manual"`, `"eval"` or `"release"`.
   *
   * @default "runtime"
   */
  readonly source?: ContextVersionSource;
  /** `"rendered"` also stores the pack's rendered text; `"summary"` (or absent) stores only a summary. */
  readonly capture?: ContextVersionCaptureMode;
  /** A label for finding the record later. */
  readonly label?: string;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
}

export interface ContextVersionRecord extends ContextRepairPolicyCitation, ContextVersionRecordTenant {
  readonly id: string;
  readonly contextVersionId: string;
  readonly fingerprint: string;
  readonly source: ContextVersionSource;
  readonly capturedAt: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly runId?: string;
  readonly traceId?: string;
  readonly sessionId?: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly label?: string;
  readonly version: ContextPackVersion;
  readonly summary: JsonObject;
  readonly rendered?: string;
  readonly metadata?: JsonObject;
}

/** Narrows a list of context-version records. Each field set must match exactly; results come oldest first. */
export interface ContextVersionRecordFilter {
  /** Only records for this agent. */
  readonly agentId?: string;
  /** Only records from this run. */
  readonly runId?: string;
  /** Only records from this trace. */
  readonly traceId?: string;
  /** Only records from this session. */
  readonly sessionId?: string;
  /** Only records for this user. */
  readonly userId?: string;
  /** Only records in this workspace. */
  readonly workspaceId?: string;
  /** Only records with this source. */
  readonly source?: ContextVersionSource;
  /** Only records with this label. */
  readonly label?: string;
  /** Keep only the newest this many matching records; 0 or less keeps none. */
  readonly limit?: number;
}

export interface ContextVersionRegistry {
  capture(input: ContextVersionRecordCreateInput): Promise<ContextVersionRecord>;
  save(record: ContextVersionRecord): Promise<ContextVersionRecord>;
  get(id: string): Promise<ContextVersionRecord | undefined>;
  latest(filter?: Omit<ContextVersionRecordFilter, "limit">): Promise<ContextVersionRecord | undefined>;
  list(filter?: ContextVersionRecordFilter): Promise<ContextVersionRecord[]>;
}

/** Options for `createContextVersionRecord`. */
export interface ContextVersionRecordCreateOptions {
  /** The capture time recorded, as an ISO 8601 timestamp. When absent, the current time. */
  readonly capturedAt?: string;
}

export interface ContextVersionRecordDiff {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly fromFingerprint: string;
  readonly toFingerprint: string;
  readonly changed: boolean;
  readonly generatedAt: string;
  readonly versionDiff: ContextPackVersionDiff;
  readonly stats: JsonObject;
}

export type ContextVersionRepairComparisonDirection = "improved" | "unchanged" | "mixed" | "regressed";
export type ContextVersionRepairComparisonCheckStatus = "passed" | "warning" | "failed";

/** Options for `compareContextVersionRepair`, which checks whether a repaired context is better than the one before it. */
export interface ContextVersionRepairComparisonOptions {
  /** The timestamp recorded on the comparison, as an ISO 8601 string. When absent, the current time. */
  readonly generatedAt?: string;
  /**
   * An extra token ceiling for the repaired context; the token-budget check fails above it. When
   * absent, only the context's own token budget applies.
   */
  readonly maxEstimatedTokens?: number;
  /**
   * The most items the repaired context may leave out. When absent, no more than the original
   * context left out.
   */
  readonly maxOmitted?: number;
  /**
   * Whether both contexts must belong to the same agent.
   *
   * @default true
   */
  readonly requireSameAgent?: boolean;
  /**
   * Whether both contexts must belong to the same workspace. When absent, required when either
   * context has a workspace.
   */
  readonly requireSameWorkspace?: boolean;
  /**
   * Whether both contexts must belong to the same session.
   *
   * @default false
   */
  readonly requireSameSession?: boolean;
  /**
   * The fewest references the repair must add for the coverage check to pass.
   *
   * @default 0
   */
  readonly minAddedRefs?: number;
  /** The most original references the repair may drop. When absent, there is no limit (dropping any gives a warning). */
  readonly maxRemovedRefs?: number;
}

export interface ContextVersionRepairComparisonCheck {
  readonly kind: string;
  readonly status: ContextVersionRepairComparisonCheckStatus;
  readonly label: string;
  readonly summary: string;
  readonly before?: JsonValue;
  readonly after?: JsonValue;
  readonly limit?: JsonValue;
  readonly metadata?: JsonObject;
}

export interface ContextVersionRepairComparison {
  readonly id: string;
  readonly before: string;
  readonly after: string;
  readonly beforeFingerprint: string;
  readonly afterFingerprint: string;
  readonly generatedAt: string;
  readonly ready: boolean;
  readonly direction: ContextVersionRepairComparisonDirection;
  readonly score: number;
  readonly diff: ContextVersionRecordDiff;
  readonly checks: readonly ContextVersionRepairComparisonCheck[];
  readonly stats: JsonObject;
  readonly summary: string;
}

export type ContextVersionRepairOptimizationActionKind =
  | "collect_more_evidence"
  | "restore_identity_boundary"
  | "refresh_context_capture"
  | "tighten_context_budget"
  | "expand_context_budget"
  | "restore_missing_refs"
  | "review_ref_removal"
  | "index_repair_evidence"
  | "rehearse_repair"
  | "hold_learning";

export type ContextVersionRepairOptimizationPriority = "low" | "medium" | "high" | "critical";
export type ContextVersionRepairOptimizationStatus = "ready" | "review_required" | "blocked";

export interface ContextVersionRepairOptimizationPlanOptions {
  readonly generatedAt?: string;
  readonly contextStorePath?: string;
  readonly memoryStorePath?: string;
  readonly minScoreToPromote?: number;
  readonly targetMaxOmitted?: number;
  readonly targetMaxEstimatedTokens?: number;
  readonly requireHumanReview?: boolean;
}

export interface ContextVersionRepairOptimizationAction {
  readonly id: string;
  readonly kind: ContextVersionRepairOptimizationActionKind;
  readonly priority: ContextVersionRepairOptimizationPriority;
  readonly status: ContextVersionRepairOptimizationStatus;
  readonly summary: string;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly suggestedCommands: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ContextVersionRepairOptimizationPlan {
  readonly id: string;
  readonly comparisonId: string;
  readonly before: string;
  readonly after: string;
  readonly generatedAt: string;
  readonly status: ContextVersionRepairOptimizationStatus;
  readonly ready: boolean;
  readonly promoteReady: boolean;
  readonly score: number;
  readonly minScoreToPromote: number;
  readonly actionCount: number;
  readonly blockedActions: number;
  readonly reviewActions: number;
  readonly actions: readonly ContextVersionRepairOptimizationAction[];
  readonly summary: string;
}

export type ContextVersionRepairRehearsalCheckStatus = "passed" | "warning" | "failed";

export interface ContextVersionRepairRehearsalOptions {
  readonly generatedAt?: string;
  readonly reviewedActionIds?: readonly string[];
  readonly completedActionIds?: readonly string[];
  readonly rehearsalEvidenceRefs?: readonly string[];
  readonly requireReviewEvidence?: boolean;
  readonly requireRehearsalEvidence?: boolean;
  readonly requireActionCompletion?: boolean;
  readonly reviewerId?: string;
  readonly metadata?: JsonObject;
}

export interface ContextVersionRepairRehearsalCheck {
  readonly kind: string;
  readonly status: ContextVersionRepairRehearsalCheckStatus;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ContextVersionRepairRehearsal {
  readonly id: string;
  readonly planId: string;
  readonly comparisonId: string;
  readonly before: string;
  readonly after: string;
  readonly generatedAt: string;
  readonly status: ContextVersionRepairOptimizationStatus;
  readonly passed: boolean;
  readonly promoteReady: boolean;
  readonly score: number;
  readonly minScoreToPromote: number;
  readonly checkedActions: number;
  readonly reviewedActions: number;
  readonly completedActions: number;
  readonly rehearsalEvidenceRefs: readonly string[];
  readonly checks: readonly ContextVersionRepairRehearsalCheck[];
  readonly summary: string;
}

export type ContextVersionRepairPolicyApplicationStatus = "applied" | "dry_run" | ContextVersionRepairOptimizationStatus;
export type ContextVersionRepairPolicyApplicationDecision = "promote_candidate" | "hold";

export interface ContextVersionRepairPolicyApplicationOptions {
  readonly generatedAt?: string;
  readonly policyId?: string;
  readonly actorId?: string;
  readonly dryRun?: boolean;
  readonly allowWarnings?: boolean;
  readonly requirePromoteReady?: boolean;
  readonly requireActorReview?: boolean;
  readonly applicationEvidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ContextVersionRepairPolicyApplicationCheck {
  readonly kind: string;
  readonly status: ContextVersionRepairRehearsalCheckStatus;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ContextVersionRepairPolicyApplication {
  readonly id: string;
  readonly rehearsalId: string;
  readonly planId: string;
  readonly comparisonId: string;
  readonly before: string;
  readonly after: string;
  readonly generatedAt: string;
  readonly policyId: string;
  readonly status: ContextVersionRepairPolicyApplicationStatus;
  readonly decision: ContextVersionRepairPolicyApplicationDecision;
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly applyReady: boolean;
  readonly candidateContextRecordId: string;
  readonly rollbackContextRecordId: string;
  readonly actorId?: string;
  readonly evidenceRefs: readonly string[];
  readonly policyPatch: JsonObject;
  readonly checks: readonly ContextVersionRepairPolicyApplicationCheck[];
  readonly metadata?: JsonObject;
  readonly summary: string;
}

export interface ContextVersionRepairPolicyApplicationFilter {
  readonly policyId?: string;
  readonly rehearsalId?: string;
  readonly planId?: string;
  readonly comparisonId?: string;
  readonly before?: string;
  readonly after?: string;
  readonly status?: ContextVersionRepairPolicyApplicationStatus;
  readonly decision?: ContextVersionRepairPolicyApplicationDecision;
  readonly applied?: boolean;
  readonly actorId?: string;
  readonly limit?: number;
}

export interface ContextVersionRepairPolicyApplicationStore {
  save(application: ContextVersionRepairPolicyApplication): Promise<ContextVersionRepairPolicyApplication>;
  get(id: string): Promise<ContextVersionRepairPolicyApplication | undefined>;
  latest(filter?: Omit<ContextVersionRepairPolicyApplicationFilter, "limit">): Promise<ContextVersionRepairPolicyApplication | undefined>;
  list(filter?: ContextVersionRepairPolicyApplicationFilter): Promise<ContextVersionRepairPolicyApplication[]>;
}

export type ContextRepairPolicyRecordStatus = "candidate" | "accepted" | "promoted" | "superseded" | "retired";
export type ContextRepairPolicyPromotionStatus = "accepted" | "promoted";

export interface ContextRepairPolicyCreateInput extends ContextRepairPolicyBindingInput {
  readonly application: ContextVersionRepairPolicyApplication;
  readonly policyId?: string;
  readonly status?: ContextRepairPolicyRecordStatus;
  readonly releaseId?: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly reviewNotes?: string;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyReviewInput extends ContextRepairPolicyCrossUserReviewInput {
  readonly status: ContextRepairPolicyRecordStatus;
  readonly reviewerId?: string;
  readonly reviewNotes?: string;
  readonly releaseId?: string;
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyPromotionInput extends ContextRepairPolicyCaptureInput {
  readonly application: ContextVersionRepairPolicyApplication;
  readonly policyId?: string;
  readonly status?: ContextRepairPolicyPromotionStatus;
  readonly requireApplied?: boolean;
  readonly requirePromoteDecision?: boolean;
  readonly releaseId?: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly reviewNotes?: string;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyPromotionPlan {
  readonly ready: boolean;
  readonly reasons: readonly string[];
  readonly createInput?: ContextRepairPolicyCreateInput;
  readonly summary: JsonObject;
}

export interface ContextRepairPolicyRecord extends ContextRepairPolicyRecordTenancy {
  readonly id: string;
  readonly policyId: string;
  readonly version: number;
  readonly status: ContextRepairPolicyRecordStatus;
  readonly fingerprint: string;
  readonly applicationId: string;
  readonly rehearsalId: string;
  readonly planId: string;
  readonly comparisonId: string;
  readonly before: string;
  readonly after: string;
  readonly candidateContextRecordId: string;
  readonly rollbackContextRecordId: string;
  readonly decision: ContextVersionRepairPolicyApplicationDecision;
  readonly applied: boolean;
  readonly applyReady: boolean;
  readonly dryRun: boolean;
  readonly evidenceRefs: readonly string[];
  readonly policyPatch: JsonObject;
  readonly releaseId?: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly reviewedAt?: string;
  readonly reviewNotes?: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyRecordFilter {
  readonly policyId?: string;
  readonly applicationId?: string;
  readonly status?: ContextRepairPolicyRecordStatus;
  readonly statuses?: readonly ContextRepairPolicyRecordStatus[];
  readonly candidateContextRecordId?: string;
  readonly rollbackContextRecordId?: string;
  readonly releaseId?: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface ContextRepairPolicyPatch {
  readonly policyId: string;
  readonly sourcePolicyRecordId: string;
  readonly sourcePolicyVersion: number;
  readonly preferredContextRecordId: string;
  readonly candidateContextRecordId: string;
  readonly rollbackContextRecordId: string;
  readonly applicationId: string;
  readonly rehearsalId: string;
  readonly planId: string;
  readonly comparisonId: string;
  readonly evidenceRefs: readonly string[];
  readonly rollbackPolicyRecordId?: string;
}

export type ContextRepairPolicyRollbackRehearsalStatus = "ready" | "blocked";
export type ContextRepairPolicyRollbackCheckStatus = "passed" | "warning" | "failed";
export type ContextRepairPolicyRollbackApplicationStatus = "applied" | "dry_run" | "needs_approval" | "blocked";

export interface ContextRepairPolicyRollbackCheck {
  readonly id: string;
  readonly status: ContextRepairPolicyRollbackCheckStatus;
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyRollbackRehearsalOptions {
  readonly generatedAt?: string;
  readonly requireReleaseReadyCurrent?: boolean;
  readonly requireReleaseReadyRollback?: boolean;
  readonly expectedRollbackPolicyRecordId?: string;
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyRollbackRehearsal {
  readonly id: string;
  readonly currentPolicyRecordId: string;
  readonly rollbackPolicyRecordId?: string;
  readonly policyId: string;
  readonly generatedAt: string;
  readonly status: ContextRepairPolicyRollbackRehearsalStatus;
  readonly restorable: boolean;
  readonly checks: readonly ContextRepairPolicyRollbackCheck[];
  readonly policyPatch?: ContextRepairPolicyPatch;
  readonly fingerprint: string;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyRollbackApplicationOptions {
  readonly execute?: boolean;
  readonly approved?: boolean;
  readonly approvalId?: string;
  readonly approvedBy?: string;
  readonly reason?: string;
  readonly generatedAt?: string;
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyRollbackApplication {
  readonly id: string;
  readonly currentPolicyRecordId: string;
  readonly rollbackPolicyRecordId: string;
  readonly rehearsalId: string;
  readonly policyId: string;
  readonly generatedAt: string;
  readonly mode: "dry_run" | "apply";
  readonly status: ContextRepairPolicyRollbackApplicationStatus;
  readonly approved: boolean;
  readonly passed: boolean;
  readonly restoredPolicy?: ContextRepairPolicyRecord;
  readonly retiredPolicy?: ContextRepairPolicyRecord;
  readonly policyPatch?: ContextRepairPolicyPatch;
  readonly approval?: JsonObject;
  readonly fingerprint: string;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

export interface ContextRepairPolicyStore {
  save(input: ContextRepairPolicyCreateInput): Promise<ContextRepairPolicyRecord>;
  get(id: string): Promise<ContextRepairPolicyRecord | undefined>;
  /** Last matching record in creation-time order; ties use policyId, numeric version, then id. */
  latest(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord | undefined>;
  /** Creation-time order; equal times group by policyId, then ascending numeric version and id. */
  list(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord[]>;
  review(id: string, input: ContextRepairPolicyReviewInput): Promise<ContextRepairPolicyRecord>;
  promote(id: string, input?: Omit<ContextRepairPolicyReviewInput, "status">): Promise<ContextRepairPolicyRecord>;
  retire(id: string, input?: Omit<ContextRepairPolicyReviewInput, "status">): Promise<ContextRepairPolicyRecord>;
}

export type ContextRepairPolicyStoreAdapterResult<T> = T | Promise<T>;
export type ContextRepairPolicyStoredRecord = ContextRepairPolicyRecord | JsonObject;

export interface ContextRepairPolicyRecordIndexes {
  readonly id: string;
  readonly policyId: string;
  readonly version: number;
  readonly status: ContextRepairPolicyRecordStatus;
  readonly fingerprint: string;
  readonly applicationId: string;
  readonly candidateContextRecordId: string;
  readonly rollbackContextRecordId: string;
  readonly releaseId?: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly previousVersionId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewedAt?: string;
  readonly tags: readonly string[];
}

export interface ContextRepairPolicyStoreAdapterLockInput<T> {
  readonly policyId: string;
  run(): Promise<T>;
}

export interface ContextRepairPolicyStoreAdapterGetInput {
  readonly id: string;
}

export interface ContextRepairPolicyStoreAdapterListInput {
  readonly filter?: ContextRepairPolicyRecordFilter | string;
}

export interface ContextRepairPolicyStoreAdapterUpsertInput {
  readonly record: ContextRepairPolicyRecord;
  readonly payload: ContextRepairPolicyRecord;
  readonly indexes: ContextRepairPolicyRecordIndexes;
}

export interface ContextRepairPolicyStoreAdapterOptions {
  readonly kind?: string;
  getRecord(input: ContextRepairPolicyStoreAdapterGetInput): ContextRepairPolicyStoreAdapterResult<ContextRepairPolicyStoredRecord | undefined>;
  listRecords(input: ContextRepairPolicyStoreAdapterListInput): ContextRepairPolicyStoreAdapterResult<readonly ContextRepairPolicyStoredRecord[]>;
  upsertRecord(input: ContextRepairPolicyStoreAdapterUpsertInput): ContextRepairPolicyStoreAdapterResult<void>;
  withPolicyLock?<T>(input: ContextRepairPolicyStoreAdapterLockInput<T>): ContextRepairPolicyStoreAdapterResult<T>;
}

export interface SqlContextRepairPolicyStoreGetInput extends ContextRepairPolicyStoreAdapterGetInput {
  readonly table: string;
}

export interface SqlContextRepairPolicyStoreListInput extends ContextRepairPolicyStoreAdapterListInput {
  readonly table: string;
}

export interface SqlContextRepairPolicyStoreUpsertInput extends ContextRepairPolicyStoreAdapterUpsertInput {
  readonly table: string;
}

export interface SqlContextRepairPolicyStoreLockInput<T> extends ContextRepairPolicyStoreAdapterLockInput<T> {
  readonly table: string;
}

export interface SqlContextRepairPolicyStoreOptions {
  readonly kind?: string;
  readonly table?: string;
  getRecord(input: SqlContextRepairPolicyStoreGetInput): ContextRepairPolicyStoreAdapterResult<ContextRepairPolicyStoredRecord | undefined>;
  listRecords(input: SqlContextRepairPolicyStoreListInput): ContextRepairPolicyStoreAdapterResult<readonly ContextRepairPolicyStoredRecord[]>;
  upsertRecord(input: SqlContextRepairPolicyStoreUpsertInput): ContextRepairPolicyStoreAdapterResult<void>;
  withPolicyLock?<T>(input: SqlContextRepairPolicyStoreLockInput<T>): ContextRepairPolicyStoreAdapterResult<T>;
}

export interface KeyValueContextRepairPolicyStoreGetInput extends ContextRepairPolicyStoreAdapterGetInput {
  readonly key: string;
}

export interface KeyValueContextRepairPolicyStoreListInput extends ContextRepairPolicyStoreAdapterListInput {
  readonly keyPrefix: string;
}

export interface KeyValueContextRepairPolicyStoreSetInput extends ContextRepairPolicyStoreAdapterUpsertInput {
  readonly key: string;
}

export interface KeyValueContextRepairPolicyStoreLockInput<T> extends ContextRepairPolicyStoreAdapterLockInput<T> {
  readonly lockKey: string;
}

export interface KeyValueContextRepairPolicyStoreOptions {
  readonly kind?: string;
  readonly keyPrefix?: string;
  getJson(input: KeyValueContextRepairPolicyStoreGetInput): ContextRepairPolicyStoreAdapterResult<ContextRepairPolicyStoredRecord | undefined>;
  listJsonByPrefix(input: KeyValueContextRepairPolicyStoreListInput): ContextRepairPolicyStoreAdapterResult<readonly ContextRepairPolicyStoredRecord[]>;
  setJson(input: KeyValueContextRepairPolicyStoreSetInput): ContextRepairPolicyStoreAdapterResult<void>;
  withPolicyLock?<T>(input: KeyValueContextRepairPolicyStoreLockInput<T>): ContextRepairPolicyStoreAdapterResult<T>;
}

export interface DocumentContextRepairPolicyStoreGetInput extends ContextRepairPolicyStoreAdapterGetInput {
  readonly collection: string;
  readonly key: JsonObject;
}

export interface DocumentContextRepairPolicyStoreQueryInput extends ContextRepairPolicyStoreAdapterListInput {
  readonly collection: string;
}

export interface DocumentContextRepairPolicyStorePutInput extends ContextRepairPolicyStoreAdapterUpsertInput {
  readonly collection: string;
  readonly key: JsonObject;
  readonly document: JsonObject;
}

export interface DocumentContextRepairPolicyStoreLockInput<T> extends ContextRepairPolicyStoreAdapterLockInput<T> {
  readonly collection: string;
}

export interface DocumentContextRepairPolicyStoreOptions {
  readonly kind?: string;
  readonly collection?: string;
  getDocument(input: DocumentContextRepairPolicyStoreGetInput): ContextRepairPolicyStoreAdapterResult<ContextRepairPolicyStoredRecord | undefined>;
  queryDocuments(input: DocumentContextRepairPolicyStoreQueryInput): ContextRepairPolicyStoreAdapterResult<readonly ContextRepairPolicyStoredRecord[]>;
  putDocument(input: DocumentContextRepairPolicyStorePutInput): ContextRepairPolicyStoreAdapterResult<void>;
  withPolicyLock?<T>(input: DocumentContextRepairPolicyStoreLockInput<T>): ContextRepairPolicyStoreAdapterResult<T>;
}

export class InMemoryContextVersionRegistry implements ContextVersionRegistry {
  private readonly records = new Map<string, ContextVersionRecord>();

  async capture(input: ContextVersionRecordCreateInput): Promise<ContextVersionRecord> {
    const record = createContextVersionRecord(input);
    this.records.set(record.id, record);
    return record;
  }

  async save(record: ContextVersionRecord): Promise<ContextVersionRecord> {
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<ContextVersionRecord | undefined> {
    return this.records.get(id);
  }

  async latest(filter: Omit<ContextVersionRecordFilter, "limit"> = {}): Promise<ContextVersionRecord | undefined> {
    return sortedContextVersionRecords(filterContextVersionRecords(Array.from(this.records.values()), filter)).at(-1);
  }

  async list(filter: ContextVersionRecordFilter = {}): Promise<ContextVersionRecord[]> {
    return filterContextVersionRecords(Array.from(this.records.values()), filter);
  }
}

export class FileContextVersionRegistry implements ContextVersionRegistry {
  private loaded = false;
  private snapshot: unknown;

  constructor(private readonly filePath: string) {}

  async capture(input: ContextVersionRecordCreateInput): Promise<ContextVersionRecord> {
    return withFileStoreLock(this.filePath, "FileContextVersionRegistry", async () => {
      const records = await this.load(true);
      const record = createContextVersionRecord(input);
      records.set(record.id, record);
      await this.flush(records);
      return record;
    });
  }

  async save(record: ContextVersionRecord): Promise<ContextVersionRecord> {
    return withFileStoreLock(this.filePath, "FileContextVersionRegistry", async () => {
      const records = await this.load(true);
      records.set(record.id, record);
      await this.flush(records);
      return record;
    });
  }

  async get(id: string): Promise<ContextVersionRecord | undefined> {
    const records = await this.load();
    return records.get(id);
  }

  async latest(filter: Omit<ContextVersionRecordFilter, "limit"> = {}): Promise<ContextVersionRecord | undefined> {
    const records = await this.load();
    return sortedContextVersionRecords(filterContextVersionRecords(Array.from(records.values()), filter)).at(-1);
  }

  async list(filter: ContextVersionRecordFilter = {}): Promise<ContextVersionRecord[]> {
    const records = await this.load();
    return filterContextVersionRecords(Array.from(records.values()), filter);
  }

  private async load(fresh = false): Promise<Map<string, ContextVersionRecord>> {
    // Cache only a read snapshot; every caller owns its map. Writers bypass the signature cache
    // inside the file lock, so neither unlocked reads nor other writers can replace their write set.
    const read = readContextStoreFileIfChanged(this.filePath, !fresh && this.loaded ? this.diskSignature : undefined);
    if (read !== undefined) {
      this.snapshot = read.raw;
      this.diskSignature = read.signature;
      this.loaded = true;
    }
    const raw = this.snapshot;
    const records = Array.isArray(raw)
      ? raw
      : isJsonObject(raw) && Array.isArray(raw.contextVersions)
        ? raw.contextVersions
        : [];
    return new Map(records.filter(isContextVersionRecord).map((record) => [record.id, record]));
  }

  private diskSignature: string | undefined;

  private async flush(records: Map<string, ContextVersionRecord>): Promise<void> {
    // Atomic via writeJsonAtomicSync (unique O_EXCL temp + rename), under the writer's file lock.
    writeJsonAtomicSync(this.filePath, {
      version: 1,
      contextVersions: sortedContextVersionRecords(Array.from(records.values())).map(contextVersionRecordToJson)
    });
  }
}

export class InMemoryContextVersionRepairPolicyApplicationStore implements ContextVersionRepairPolicyApplicationStore {
  private readonly applications = new Map<string, ContextVersionRepairPolicyApplication>();

  async save(application: ContextVersionRepairPolicyApplication): Promise<ContextVersionRepairPolicyApplication> {
    this.applications.set(application.id, application);
    return application;
  }

  async get(id: string): Promise<ContextVersionRepairPolicyApplication | undefined> {
    return this.applications.get(id);
  }

  async latest(filter: Omit<ContextVersionRepairPolicyApplicationFilter, "limit"> = {}): Promise<ContextVersionRepairPolicyApplication | undefined> {
    return sortedContextVersionRepairPolicyApplications(filterContextVersionRepairPolicyApplications(Array.from(this.applications.values()), filter)).at(-1);
  }

  async list(filter: ContextVersionRepairPolicyApplicationFilter = {}): Promise<ContextVersionRepairPolicyApplication[]> {
    return filterContextVersionRepairPolicyApplications(Array.from(this.applications.values()), filter);
  }
}

export class FileContextVersionRepairPolicyApplicationStore implements ContextVersionRepairPolicyApplicationStore {
  private loaded = false;
  private snapshot: unknown;

  constructor(private readonly filePath: string) {}

  async save(application: ContextVersionRepairPolicyApplication): Promise<ContextVersionRepairPolicyApplication> {
    return withFileStoreLock(this.filePath, "FileContextVersionRepairPolicyApplicationStore", async () => {
      const applications = await this.load(true);
      applications.set(application.id, application);
      await this.flush(applications);
      return application;
    });
  }

  async get(id: string): Promise<ContextVersionRepairPolicyApplication | undefined> {
    const applications = await this.load();
    return applications.get(id);
  }

  async latest(filter: Omit<ContextVersionRepairPolicyApplicationFilter, "limit"> = {}): Promise<ContextVersionRepairPolicyApplication | undefined> {
    const applications = await this.load();
    return sortedContextVersionRepairPolicyApplications(filterContextVersionRepairPolicyApplications(Array.from(applications.values()), filter)).at(-1);
  }

  async list(filter: ContextVersionRepairPolicyApplicationFilter = {}): Promise<ContextVersionRepairPolicyApplication[]> {
    const applications = await this.load();
    return filterContextVersionRepairPolicyApplications(Array.from(applications.values()), filter);
  }

  private async load(fresh = false): Promise<Map<string, ContextVersionRepairPolicyApplication>> {
    // Cache only a read snapshot; each caller owns its map, as FileContextVersionRegistry does.
    // Writers always read fresh while holding the file lock; reads stay lock-free.
    const read = readContextStoreFileIfChanged(this.filePath, !fresh && this.loaded ? this.diskSignature : undefined);
    if (read !== undefined) {
      this.snapshot = read.raw;
      this.diskSignature = read.signature;
      this.loaded = true;
    }
    const raw = this.snapshot;
    const applications = Array.isArray(raw)
      ? raw
      : isJsonObject(raw) && Array.isArray(raw.contextRepairPolicyApplications)
        ? raw.contextRepairPolicyApplications
        : [];
    return new Map(applications.filter(isContextVersionRepairPolicyApplication).map((application) => [application.id, application]));
  }

  private diskSignature: string | undefined;

  private async flush(applications: Map<string, ContextVersionRepairPolicyApplication>): Promise<void> {
    // Atomic via writeJsonAtomicSync (unique O_EXCL temp + rename) - see FileContextVersionRegistry.
    writeJsonAtomicSync(this.filePath, {
      version: 1,
      contextRepairPolicyApplications: sortedContextVersionRepairPolicyApplications(Array.from(applications.values())).map(contextVersionRepairPolicyApplicationToJson)
    });
  }
}

export class InMemoryContextRepairPolicyStore implements ContextRepairPolicyStore {
  private readonly records = new Map<string, ContextRepairPolicyRecord>();

  async save(input: ContextRepairPolicyCreateInput): Promise<ContextRepairPolicyRecord> {
    const existing = Array.from(this.records.values());
    const record = createContextRepairPolicyRecord(input, existing);
    this.applyWrite(planContextRepairPolicyWrite(record, existing, {
      created: !existing.some((candidate) => candidate.id === record.id)
    }));
    return record;
  }

  async get(id: string): Promise<ContextRepairPolicyRecord | undefined> {
    return this.records.get(id);
  }

  async latest(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord | undefined> {
    return selectContextRepairPolicyRecord(Array.from(this.records.values()), filter);
  }

  async list(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord[]> {
    return filterContextRepairPolicyRecords(Array.from(this.records.values()), filter);
  }

  async review(id: string, input: ContextRepairPolicyReviewInput): Promise<ContextRepairPolicyRecord> {
    const current = this.records.get(id);
    if (current === undefined) {
      throw new Error(`Context repair policy not found: ${id}`);
    }
    const reviewed = reviewContextRepairPolicyRecord(current, input);
    this.applyWrite(planContextRepairPolicyWrite(reviewed, Array.from(this.records.values())));
    return reviewed;
  }

  async promote(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "promoted" });
  }

  async retire(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "retired" });
  }

  private applyWrite(plan: ReturnType<typeof planContextRepairPolicyWrite>): void {
    for (const superseded of plan.superseded) {
      this.records.set(superseded.id, superseded);
    }
    this.records.set(plan.record.id, plan.record);
    contextRepairPolicyChanged(this, [...plan.superseded, plan.record]);
  }
}

export function createContextRepairPolicyStoreAdapter(options: ContextRepairPolicyStoreAdapterOptions): ContextRepairPolicyStore {
  return new AdapterContextRepairPolicyStore(options);
}

export function createSqlContextRepairPolicyStore(options: SqlContextRepairPolicyStoreOptions): ContextRepairPolicyStore {
  const table = options.table ?? "omega_context_repair_policies";
  return createContextRepairPolicyStoreAdapter({
    kind: options.kind ?? "sql",
    getRecord(input) {
      return options.getRecord({ table, id: input.id });
    },
    listRecords(input) {
      return options.listRecords(cleanObject({ table, filter: input.filter }) as unknown as SqlContextRepairPolicyStoreListInput);
    },
    upsertRecord(input) {
      return options.upsertRecord({ table, ...input });
    },
    ...(options.withPolicyLock === undefined
      ? {}
      : {
          withPolicyLock<T>(input: ContextRepairPolicyStoreAdapterLockInput<T>): ContextRepairPolicyStoreAdapterResult<T> {
            return options.withPolicyLock!({ table, ...input });
          }
        })
  });
}

export function createKeyValueContextRepairPolicyStore(options: KeyValueContextRepairPolicyStoreOptions): ContextRepairPolicyStore {
  const keyPrefix = normalizeContextRepairPolicyStoreKeyPrefix(options.keyPrefix ?? "omega:context-repair-policy");
  return createContextRepairPolicyStoreAdapter({
    kind: options.kind ?? "key_value",
    getRecord(input) {
      return options.getJson({ key: contextRepairPolicyRecordKey(keyPrefix, input.id), id: input.id });
    },
    listRecords(input) {
      return options.listJsonByPrefix(cleanObject({
        keyPrefix: contextRepairPolicyRecordKeyPrefix(keyPrefix),
        filter: input.filter
      }) as unknown as KeyValueContextRepairPolicyStoreListInput);
    },
    upsertRecord(input) {
      return options.setJson({ key: contextRepairPolicyRecordKey(keyPrefix, input.record.id), ...input });
    },
    ...(options.withPolicyLock === undefined
      ? {}
      : {
          withPolicyLock<T>(input: ContextRepairPolicyStoreAdapterLockInput<T>): ContextRepairPolicyStoreAdapterResult<T> {
            return options.withPolicyLock!({
              lockKey: contextRepairPolicyLockKey(keyPrefix, input.policyId),
              ...input
            });
          }
        })
  });
}

export function createDocumentContextRepairPolicyStore(options: DocumentContextRepairPolicyStoreOptions): ContextRepairPolicyStore {
  const collection = options.collection ?? "omega_context_repair_policies";
  return createContextRepairPolicyStoreAdapter({
    kind: options.kind ?? "document",
    getRecord(input) {
      return options.getDocument({
        collection,
        key: { id: input.id },
        id: input.id
      });
    },
    listRecords(input) {
      return options.queryDocuments(cleanObject({ collection, filter: input.filter }) as unknown as DocumentContextRepairPolicyStoreQueryInput);
    },
    upsertRecord(input) {
      return options.putDocument({
        collection,
        key: { id: input.record.id },
        document: cleanObject({
          ...input.indexes,
          payload: input.payload
        }),
        ...input
      });
    },
    ...(options.withPolicyLock === undefined
      ? {}
      : {
          withPolicyLock<T>(input: ContextRepairPolicyStoreAdapterLockInput<T>): ContextRepairPolicyStoreAdapterResult<T> {
            return options.withPolicyLock!({ collection, ...input });
          }
        })
  });
}

class AdapterContextRepairPolicyStore implements ContextRepairPolicyStore {
  constructor(private readonly options: ContextRepairPolicyStoreAdapterOptions) {}

  async save(input: ContextRepairPolicyCreateInput): Promise<ContextRepairPolicyRecord> {
    const policyId = normalizeContextRepairPolicyId(input.policyId ?? input.application.policyId);
    return this.withPolicyLock(policyId, async () => {
      const existing = await this.readRecords({ policyId });
      const record = createContextRepairPolicyRecord(input, existing);
      const duplicate = existing.find((candidate) => candidate.id === record.id);
      if (duplicate === undefined) {
        await this.applyWrite(planContextRepairPolicyWrite(record, existing, { created: true }));
      }
      return record;
    });
  }

  async get(id: string): Promise<ContextRepairPolicyRecord | undefined> {
    return this.readRecord(id);
  }

  async latest(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord | undefined> {
    return filterContextRepairPolicyRecords(await this.readRecords(filter), filter).at(-1);
  }

  async list(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord[]> {
    return this.readRecords(filter);
  }

  async review(id: string, input: ContextRepairPolicyReviewInput): Promise<ContextRepairPolicyRecord> {
    const current = await this.readRecord(id);
    if (current === undefined) {
      throw new Error(`Context repair policy not found: ${id}`);
    }
    return this.withPolicyLock(current.policyId, async () => {
      const lockedCurrent = await this.readRecord(id);
      if (lockedCurrent === undefined) {
        throw new Error(`Context repair policy not found: ${id}`);
      }
      const reviewed = reviewContextRepairPolicyRecord(lockedCurrent, input);
      await this.applyWrite(planContextRepairPolicyWrite(reviewed, await this.readRecords({ policyId: reviewed.policyId })));
      return reviewed;
    });
  }

  async promote(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "promoted" });
  }

  async retire(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "retired" });
  }

  private async readRecord(id: string): Promise<ContextRepairPolicyRecord | undefined> {
    const record = await this.options.getRecord({ id });
    return record === undefined ? undefined : contextRepairPolicyStoredRecord(record, `${this.options.kind ?? "adapter"} getRecord(${id})`);
  }

  private async readRecords(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord[]> {
    const records = await this.options.listRecords(cleanObject({ filter }) as unknown as ContextRepairPolicyStoreAdapterListInput);
    return filterContextRepairPolicyRecords(
      records.map((record, index) => contextRepairPolicyStoredRecord(record, `${this.options.kind ?? "adapter"} listRecords[${index}]`)),
      filter
    );
  }

  private async applyWrite(plan: ReturnType<typeof planContextRepairPolicyWrite>): Promise<void> {
    const finish = beginContextRepairPolicyWrite(this, [...plan.superseded, plan.record]);
    try {
      for (const superseded of plan.superseded) {
        await this.writeRecord(superseded);
      }
      await this.writeRecord(plan.record);
    } finally {
      finish();
    }
  }

  private async writeRecord(record: ContextRepairPolicyRecord): Promise<void> {
    const payload = contextRepairPolicyRecordToJson(record);
    await this.options.upsertRecord({
      record,
      payload,
      indexes: contextRepairPolicyRecordIndexes(record)
    });
  }

  private async withPolicyLock<T>(policyId: string, run: () => Promise<T>): Promise<T> {
    if (this.options.withPolicyLock === undefined) {
      return run();
    }
    return this.options.withPolicyLock({ policyId, run });
  }
}

export function contextRepairPolicyRecordIndexes(record: ContextRepairPolicyRecord): ContextRepairPolicyRecordIndexes {
  return cleanObject({
    id: record.id,
    policyId: record.policyId,
    version: record.version,
    status: record.status,
    fingerprint: record.fingerprint,
    applicationId: record.applicationId,
    candidateContextRecordId: record.candidateContextRecordId,
    rollbackContextRecordId: record.rollbackContextRecordId,
    releaseId: record.releaseId,
    ownerId: record.ownerId,
    reviewerId: record.reviewerId,
    previousVersionId: record.previousVersionId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    reviewedAt: record.reviewedAt,
    tags: [...record.tags]
  }) as unknown as ContextRepairPolicyRecordIndexes;
}

export class FileContextRepairPolicyStore implements ContextRepairPolicyStore {
  private loaded = false;
  private snapshot: unknown;
  private observedRecords = "[]";

  constructor(private readonly filePath: string) { shareContextRepairPolicyFileRevisions(this, filePath); }

  async save(input: ContextRepairPolicyCreateInput): Promise<ContextRepairPolicyRecord> {
    // Retention must see pending writers before they yield to the queue or directory lock.
    const finish = beginContextRepairPolicyWrite(this);
    try {
      return await withFileStoreLock(this.filePath, "FileContextRepairPolicyStore", async () => {
        const records = await this.load(true);
        const existing = Array.from(records.values());
        const record = createContextRepairPolicyRecord(input, existing);
        this.applyWrite(records, planContextRepairPolicyWrite(record, existing, {
          created: !existing.some((candidate) => candidate.id === record.id)
        }));
        await this.flush(records);
        return record;
      });
    } finally {
      finish();
    }
  }

  async get(id: string): Promise<ContextRepairPolicyRecord | undefined> {
    const records = await this.load();
    return records.get(id);
  }

  async latest(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord | undefined> {
    const records = await this.load();
    return selectContextRepairPolicyRecord(Array.from(records.values()), filter);
  }

  async list(filter?: ContextRepairPolicyRecordFilter | string): Promise<ContextRepairPolicyRecord[]> {
    const records = await this.load();
    return filterContextRepairPolicyRecords(Array.from(records.values()), filter);
  }

  async review(id: string, input: ContextRepairPolicyReviewInput): Promise<ContextRepairPolicyRecord> {
    return this.reviewCurrent(id, () => input);
  }

  /** Builds and applies a review from the fresh record while holding the file lock. */
  async reviewCurrent(id: string, decide: (record: ContextRepairPolicyRecord) => ContextRepairPolicyReviewInput): Promise<ContextRepairPolicyRecord> {
    const finish = beginContextRepairPolicyWrite(this);
    try {
      return await withFileStoreLock(this.filePath, "FileContextRepairPolicyStore", async () => {
        const records = await this.load(true);
        const current = records.get(id);
        if (current === undefined) {
          throw new Error(`Context repair policy not found: ${id}`);
        }
        const reviewed = reviewContextRepairPolicyRecord(current, decide(current));
        this.applyWrite(records, planContextRepairPolicyWrite(reviewed, Array.from(records.values())));
        await this.flush(records);
        return reviewed;
      });
    } finally {
      finish();
    }
  }

  async promote(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "promoted" });
  }

  async retire(id: string, input: Omit<ContextRepairPolicyReviewInput, "status"> = {}): Promise<ContextRepairPolicyRecord> {
    return this.review(id, { ...input, status: "retired" });
  }

  /**
   * Promotes one record and retires another in one write of the file, under its lock: both change or neither does (a
   * rollback's two steps; the retire applies to the record as the promotion left it). Throws when either id is unknown.
   */
  async promoteAndRetire(
    promoteId: string,
    promoteInput: Omit<ContextRepairPolicyReviewInput, "status">,
    retireId: string,
    retireInput: Omit<ContextRepairPolicyReviewInput, "status">
  ): Promise<ContextRepairPolicyRecord[]> {
    const finish = beginContextRepairPolicyWrite(this);
    try {
      return await withFileStoreLock(this.filePath, "FileContextRepairPolicyStore", async () => {
        const records = await this.load(true);
        const changed = [{ id: promoteId, input: { ...promoteInput, status: "promoted" as const } }, { id: retireId, input: { ...retireInput, status: "retired" as const } }]
          .map((change) => {
            const current = records.get(change.id);
            if (current === undefined) {
              throw new Error(`Context repair policy not found: ${change.id}`);
            }
            const reviewed = reviewContextRepairPolicyRecord(current, change.input);
            this.applyWrite(records, planContextRepairPolicyWrite(reviewed, Array.from(records.values())));
            return reviewed;
          });
        await this.flush(records);
        return changed;
      });
    } finally {
      finish();
    }
  }

  private applyWrite(records: Map<string, ContextRepairPolicyRecord>, plan: ReturnType<typeof planContextRepairPolicyWrite>): void {
    for (const superseded of plan.superseded) {
      records.set(superseded.id, superseded);
    }
    records.set(plan.record.id, plan.record);
    this.observedRecords = JSON.stringify(Array.from(records.values()));
    contextRepairPolicyChanged(this, [...plan.superseded, plan.record]);
  }

  private async load(fresh = false): Promise<Map<string, ContextRepairPolicyRecord>> {
    // Cache only a read snapshot; every operation owns its map. Writers read fresh inside the lock.
    // Opt-in and revoke reviews also derive their status and receipt from that locked snapshot.
    const read = readContextStoreFileIfChanged(this.filePath, !fresh && this.loaded ? this.diskSignature : undefined);
    if (read !== undefined) {
      this.snapshot = read.raw;
      this.diskSignature = read.signature;
      this.loaded = true;
    }
    const raw = this.snapshot;
    const policies = Array.isArray(raw)
      ? raw
      : isJsonObject(raw) && Array.isArray(raw.contextRepairPolicies)
        ? raw.contextRepairPolicies
        : [];
    const records = policies.filter(isContextRepairPolicyRecord);
    // An unchanged read must not invalidate retention scans; this tracks notifications, not a write set.
    const observed = JSON.stringify(records);
    if (observed !== this.observedRecords) {
      this.observedRecords = observed;
      contextRepairPolicyChanged(this, records);
    }
    return new Map(records.map((record) => [record.id, record]));
  }

  private diskSignature: string | undefined;

  private async flush(records: Map<string, ContextRepairPolicyRecord>): Promise<void> {
    // Atomic via writeJsonAtomicSync (unique O_EXCL temp + rename) - see FileContextVersionRegistry.
    writeJsonAtomicSync(this.filePath, {
      version: 1,
      contextRepairPolicies: sortedContextRepairPolicyRecords(Array.from(records.values())).map(contextRepairPolicyRecordToJson)
    });
  }
}

export function createContextVersionRecord(
  input: ContextVersionRecordCreateInput,
  options: ContextVersionRecordCreateOptions = {}
): ContextVersionRecord {
  const capturedAt = options.capturedAt ?? nowIso();
  const source = input.source ?? "runtime";
  const summary = summarizeContextPack(input.pack);
  const rendered = input.capture === "rendered" ? renderContextPack(input.pack) : undefined;
  const fingerprint = stableFingerprint({
    source,
    agentId: input.agent.id,
    runId: input.context?.runId ?? null,
    traceId: input.context?.traceId ?? null,
    sessionId: input.context?.sessionId ?? null,
    userId: (input.context == null ? undefined : ownField(input.context, "userId")) ?? null, // the run context's ids, never Object.prototype's (P-POLL PP-48)
    workspaceId: (input.context == null ? undefined : ownField(input.context, "workspaceId")) ?? null, ...(input.context != null && ownField(input.context, "orgId") !== undefined ? { orgId: ownField(input.context, "orgId")! } : {}),
    label: input.label ?? null,
    contextVersion: contextPackVersionToJson(input.pack.version),
    rendered: rendered ?? null, // a policy-shaped context's citation joins the fingerprint; others keep theirs
    metadata: input.metadata ?? null, ...(input.repairPolicy !== undefined ? { repairPolicy: { ...input.repairPolicy } } : {})
  });
  const id = `ctxrec_${fingerprint.slice(0, 20)}`;

  return cleanObject({
    id,
    contextVersionId: input.pack.version.id,
    fingerprint,
    source,
    capturedAt,
    agentId: input.agent.id,
    agentName: input.agent.name,
    runId: input.context?.runId,
    traceId: input.context?.traceId,
    sessionId: input.context?.sessionId,
    userId: input.context == null ? undefined : ownField(input.context, "userId"),
    workspaceId: input.context == null ? undefined : ownField(input.context, "workspaceId"), orgId: input.context == null ? undefined : ownField(input.context, "orgId"),
    label: input.label,
    version: input.pack.version,
    summary,
    rendered,
    metadata: input.metadata, repairPolicy: input.repairPolicy !== undefined ? { ...input.repairPolicy } : undefined
  }) as unknown as ContextVersionRecord;
}

export function diffContextVersionRecords(from: ContextVersionRecord, to: ContextVersionRecord): ContextVersionRecordDiff {
  const versionDiff = diffContextPackVersions(from.version, to.version);
  const stats = {
    added: versionDiff.added.length,
    removed: versionDiff.removed.length,
    changed: versionDiff.changed.length,
    unchanged: versionDiff.unchanged.length
  };
  const changed = versionDiff.added.length > 0 || versionDiff.removed.length > 0 || versionDiff.changed.length > 0;
  const fingerprint = stableFingerprint({
    from: from.id,
    to: to.id,
    fromFingerprint: from.fingerprint,
    toFingerprint: to.fingerprint,
    versionDiff: {
      from: versionDiff.from,
      to: versionDiff.to,
      added: versionDiff.added.map(memoryVersionRefToJson),
      removed: versionDiff.removed.map(memoryVersionRefToJson),
      changed: versionDiff.changed.map(memoryVersionRefToJson),
      unchanged: versionDiff.unchanged.map(memoryVersionRefToJson)
    },
    stats
  });

  return {
    id: `ctxdiff_${fingerprint.slice(0, 20)}`,
    from: from.id,
    to: to.id,
    fromFingerprint: from.fingerprint,
    toFingerprint: to.fingerprint,
    changed,
    generatedAt: nowIso(),
    versionDiff,
    stats
  };
}

export function compareContextVersionRepair(
  before: ContextVersionRecord,
  after: ContextVersionRecord,
  options: ContextVersionRepairComparisonOptions = {}
): ContextVersionRepairComparison {
  const generatedAt = options.generatedAt ?? nowIso();
  const diff = diffContextVersionRecords(before, after);
  const stats = {
    refsBefore: before.version.refs.length,
    refsAfter: after.version.refs.length,
    addedRefs: diff.versionDiff.added.length,
    removedRefs: diff.versionDiff.removed.length,
    changedRefs: diff.versionDiff.changed.length,
    unchangedRefs: diff.versionDiff.unchanged.length,
    tokensBefore: before.version.totalEstimatedTokens,
    tokensAfter: after.version.totalEstimatedTokens,
    tokenBudgetAfter: after.version.tokenBudget,
    omittedBefore: before.version.omitted,
    omittedAfter: after.version.omitted
  };
  const checks: ContextVersionRepairComparisonCheck[] = [];
  const requireSameAgent = options.requireSameAgent ?? true;
  const requireSameWorkspace = options.requireSameWorkspace ?? (before.workspaceId !== undefined || after.workspaceId !== undefined);
  const requireSameSession = options.requireSameSession ?? false;

  checks.push(identityRepairCheck({
    kind: "agent_identity",
    label: "Agent identity",
    before: before.agentId,
    after: after.agentId,
    required: requireSameAgent
  }));
  checks.push(identityRepairCheck({
    kind: "workspace_identity",
    label: "Workspace identity",
    before: before.workspaceId,
    after: after.workspaceId,
    required: requireSameWorkspace
  }));
  checks.push(identityRepairCheck({
    kind: "session_identity",
    label: "Session identity",
    before: before.sessionId,
    after: after.sessionId,
    required: requireSameSession
  }));

  const beforeTime = Date.parse(before.capturedAt);
  const afterTime = Date.parse(after.capturedAt);
  const knownTime = Number.isFinite(beforeTime) && Number.isFinite(afterTime);
  checks.push({
    kind: "freshness",
    status: !knownTime ? "warning" : afterTime >= beforeTime ? "passed" : "failed",
    label: "Freshness",
    summary: !knownTime
      ? "Captured-at timestamps could not be ordered."
      : afterTime >= beforeTime
        ? "Candidate context was captured at or after the baseline."
        : "Candidate context is older than the baseline.",
    before: before.capturedAt,
    after: after.capturedAt
  });

  const maxEstimatedTokens = options.maxEstimatedTokens;
  const withinPackBudget = after.version.tokenBudget === "unbounded" || after.version.totalEstimatedTokens <= after.version.tokenBudget;
  const withinExplicitBudget = maxEstimatedTokens === undefined || after.version.totalEstimatedTokens <= maxEstimatedTokens;
  checks.push({
    kind: "token_budget",
    status: withinPackBudget && withinExplicitBudget
      ? after.version.totalEstimatedTokens > before.version.totalEstimatedTokens ? "warning" : "passed"
      : "failed",
    label: "Token budget",
    summary: withinPackBudget && withinExplicitBudget
      ? after.version.totalEstimatedTokens > before.version.totalEstimatedTokens
        ? "Candidate stays within budget but uses more context tokens than baseline."
        : "Candidate stays within the configured context token budget."
      : "Candidate exceeds the configured context token budget.",
    before: before.version.totalEstimatedTokens,
    after: after.version.totalEstimatedTokens,
    limit: maxEstimatedTokens ?? after.version.tokenBudget
  });

  const maxOmitted = options.maxOmitted ?? before.version.omitted;
  checks.push({
    kind: "omitted_context",
    status: after.version.omitted <= maxOmitted ? "passed" : "failed",
    label: "Omitted context",
    summary: after.version.omitted <= maxOmitted
      ? "Candidate does not omit more context than the allowed repair limit."
      : "Candidate omits more context than the allowed repair limit.",
    before: before.version.omitted,
    after: after.version.omitted,
    limit: maxOmitted
  });

  const minAddedRefs = options.minAddedRefs ?? 0;
  const maxRemovedRefs = options.maxRemovedRefs;
  const enoughAddedRefs = diff.versionDiff.added.length >= minAddedRefs;
  const withinRemovedRefs = maxRemovedRefs === undefined || diff.versionDiff.removed.length <= maxRemovedRefs;
  checks.push({
    kind: "ref_coverage",
    status: enoughAddedRefs && withinRemovedRefs
      ? diff.versionDiff.removed.length > 0 ? "warning" : "passed"
      : "failed",
    label: "Reference coverage",
    summary: enoughAddedRefs && withinRemovedRefs
      ? diff.versionDiff.removed.length > 0
        ? "Candidate adds required refs but drops some baseline refs; review whether the removal was intentional."
        : "Candidate preserves baseline refs while meeting repair coverage expectations."
      : "Candidate does not meet the configured reference repair coverage.",
    before: before.version.refs.length,
    after: after.version.refs.length,
    metadata: cleanObject({
      minAddedRefs,
      maxRemovedRefs,
      addedRefs: diff.versionDiff.added.length,
      removedRefs: diff.versionDiff.removed.length
    })
  });

  checks.push({
    kind: "context_state_change",
    status: diff.changed || before.fingerprint !== after.fingerprint ? "passed" : "warning",
    label: "Context state change",
    summary: diff.changed || before.fingerprint !== after.fingerprint
      ? "Candidate context changed relative to the baseline."
      : "Candidate context is unchanged; no repair effect is visible.",
    before: before.fingerprint,
    after: after.fingerprint
  });

  const failed = checks.filter((check) => check.status === "failed").length;
  const warnings = checks.filter((check) => check.status === "warning").length;
  const ready = failed === 0;
  const score = checks.length === 0
    ? 1
    : roundScore(checks.reduce((total, check) => total + (check.status === "passed" ? 1 : check.status === "warning" ? 0.5 : 0), 0) / checks.length);
  const direction: ContextVersionRepairComparisonDirection = failed > 0
    ? "regressed"
    : warnings > 0
      ? "mixed"
      : diff.changed || before.fingerprint !== after.fingerprint
        ? "improved"
        : "unchanged";
  const summary = ready
    ? `Context repair comparison ${direction}; ${warnings} warning${warnings === 1 ? "" : "s"}, score ${score.toFixed(2)}.`
    : `Context repair comparison blocked by ${failed} failed check${failed === 1 ? "" : "s"}, score ${score.toFixed(2)}.`;
  const fingerprint = stableFingerprint({
    before: before.id,
    after: after.id,
    beforeFingerprint: before.fingerprint,
    afterFingerprint: after.fingerprint,
    options: repairComparisonOptionsFingerprint(options),
    checks: checks.map(contextVersionRepairComparisonCheckToJson),
    stats
  });

  return {
    id: `ctxrepair_${fingerprint.slice(0, 20)}`,
    before: before.id,
    after: after.id,
    beforeFingerprint: before.fingerprint,
    afterFingerprint: after.fingerprint,
    generatedAt,
    ready,
    direction,
    score,
    diff,
    checks,
    stats,
    summary
  };
}

export function createContextVersionRepairOptimizationPlan(
  comparison: ContextVersionRepairComparison,
  options: ContextVersionRepairOptimizationPlanOptions = {}
): ContextVersionRepairOptimizationPlan {
  const generatedAt = options.generatedAt ?? nowIso();
  const minScoreToPromote = options.minScoreToPromote ?? 0.9;
  const targetMaxOmitted = options.targetMaxOmitted ?? numberStat(comparison.stats, "omittedBefore") ?? 0;
  const targetMaxEstimatedTokens = options.targetMaxEstimatedTokens;
  const contextStore = options.contextStorePath ?? ".omega/contexts.json";
  const memoryStore = options.memoryStorePath ?? ".omega/memory.json";
  const actions: ContextVersionRepairOptimizationAction[] = [];
  const failedChecks = comparison.checks.filter((check) => check.status === "failed");
  const warningChecks = comparison.checks.filter((check) => check.status === "warning");
  const checkByKind = new Map(comparison.checks.map((check) => [check.kind, check]));

  const pushAction = (input: Omit<ContextVersionRepairOptimizationAction, "id" | "evidenceRefs"> & { readonly evidenceRefs?: readonly string[] }): void => {
    const fingerprint = stableFingerprint({
      comparisonId: comparison.id,
      kind: input.kind,
      summary: input.summary,
      metadata: input.metadata ?? null
    });
    actions.push({
      ...input,
      id: `ctxopt_action_${fingerprint.slice(0, 16)}`,
      evidenceRefs: input.evidenceRefs ?? [comparison.id]
    });
  };

  for (const check of failedChecks) {
    if (check.kind === "agent_identity" || check.kind === "workspace_identity" || check.kind === "session_identity") {
      pushAction({
        kind: "restore_identity_boundary",
        priority: "critical",
        status: "blocked",
        summary: `Restore ${check.label.toLowerCase()} before learning from this repair.`,
        rationale: "A repaired context that crosses identity boundaries can consolidate the wrong agent, workspace, user, or session state.",
        suggestedCommands: [
          `omega context get ${comparison.before} --store ${contextStore} --json`,
          `omega context get ${comparison.after} --store ${contextStore} --json`,
          `omega context repair-compare --store ${contextStore} --before ${comparison.before} --after ${comparison.after} --require-same-session --json`
        ],
        metadata: cleanObject({ check: check.kind, before: check.before, after: check.after })
      });
    } else if (check.kind === "freshness") {
      pushAction({
        kind: "refresh_context_capture",
        priority: "high",
        status: "ready",
        summary: "Refresh the candidate context from the current source of truth.",
        rationale: "Context repair should move forward in time; stale repair candidates reintroduce drift.",
        suggestedCommands: [
          `omega context list --store ${contextStore} --limit 10 --json`,
          `omega context diff --store ${contextStore} --from ${comparison.before} --to ${comparison.after} --json`
        ],
        metadata: cleanObject({ before: check.before, after: check.after })
      });
    } else if (check.kind === "token_budget") {
      pushAction({
        kind: "tighten_context_budget",
        priority: "high",
        status: "ready",
        summary: "Tighten recall ranking, indexing, or summarization before using this repaired context.",
        rationale: "A repair that exceeds its context budget creates attention overload and makes downstream multi-agent handoffs less reliable.",
        suggestedCommands: [
          `omega context repair-compare --store ${contextStore} --before ${comparison.before} --after ${comparison.after} --max-estimated-tokens ${String(targetMaxEstimatedTokens ?? check.limit ?? numberStat(comparison.stats, "tokensBefore") ?? 0)} --json`
        ],
        metadata: cleanObject({
          tokensBefore: numberStat(comparison.stats, "tokensBefore"),
          tokensAfter: numberStat(comparison.stats, "tokensAfter"),
          targetMaxEstimatedTokens: targetMaxEstimatedTokens ?? check.limit
        })
      });
    } else if (check.kind === "omitted_context") {
      pushAction({
        kind: "expand_context_budget",
        priority: "high",
        status: "ready",
        summary: "Expand or reallocate context budget until required repair evidence is no longer omitted.",
        rationale: "A repair that omits more context than the baseline has not proven that the recovered evidence will reach the agent.",
        suggestedCommands: [
          `omega context repair-compare --store ${contextStore} --before ${comparison.before} --after ${comparison.after} --max-omitted ${String(targetMaxOmitted)} --json`
        ],
        metadata: cleanObject({
          omittedBefore: numberStat(comparison.stats, "omittedBefore"),
          omittedAfter: numberStat(comparison.stats, "omittedAfter"),
          targetMaxOmitted
        })
      });
    } else if (check.kind === "ref_coverage") {
      pushAction({
        kind: "restore_missing_refs",
        priority: "high",
        status: "review_required",
        summary: "Restore missing memory/block refs or document why they were intentionally removed.",
        rationale: "Reference loss can be valid pruning, but it must be explicit before the repair can teach future retrieval policy.",
        suggestedCommands: [
          `omega context diff --store ${contextStore} --from ${comparison.before} --to ${comparison.after} --json`,
          `omega memory snapshot diff --store ${memoryStore} --workspace-id <workspaceId> --json`
        ],
        metadata: cleanObject({
          addedRefs: numberStat(comparison.stats, "addedRefs"),
          removedRefs: numberStat(comparison.stats, "removedRefs")
        })
      });
    } else if (check.kind === "context_state_change") {
      pushAction({
        kind: "collect_more_evidence",
        priority: "medium",
        status: "blocked",
        summary: "Collect a new candidate context because no visible repair effect was detected.",
        rationale: "No optimizer should learn from a repair packet that did not change the context state.",
        suggestedCommands: [
          `omega context list --store ${contextStore} --limit 10 --json`,
          `omega context repair-compare --store ${contextStore} --before ${comparison.before} --after ${comparison.after} --json`
        ],
        metadata: cleanObject({ changed: comparison.diff.changed })
      });
    }
  }

  for (const check of warningChecks) {
    if (check.kind === "token_budget") {
      pushAction({
        kind: "tighten_context_budget",
        priority: "medium",
        status: "review_required",
        summary: "Review token growth and prefer indexed evidence over broad context expansion.",
        rationale: "Warnings indicate the repair may be correct but less efficient; future runs should preserve exact evidence behind compact references.",
        suggestedCommands: [
          `omega context repair-compare --store ${contextStore} --before ${comparison.before} --after ${comparison.after} --max-omitted ${String(targetMaxOmitted)} --json`
        ],
        metadata: cleanObject({
          tokensBefore: numberStat(comparison.stats, "tokensBefore"),
          tokensAfter: numberStat(comparison.stats, "tokensAfter")
        })
      });
    } else if (check.kind === "ref_coverage") {
      pushAction({
        kind: "review_ref_removal",
        priority: "medium",
        status: "review_required",
        summary: "Review removed context refs before accepting the repair as a learning signal.",
        rationale: "A candidate can improve freshness while quietly dropping baseline evidence; the removal must be intentional.",
        suggestedCommands: [
          `omega context diff --store ${contextStore} --from ${comparison.before} --to ${comparison.after} --json`
        ],
        metadata: cleanObject({
          removedRefs: numberStat(comparison.stats, "removedRefs")
        })
      });
    } else if (check.kind === "context_state_change") {
      pushAction({
        kind: "collect_more_evidence",
        priority: "medium",
        status: "blocked",
        summary: "Collect a repair candidate that visibly changes context state.",
        rationale: "An unchanged candidate cannot prove a useful optimization target.",
        suggestedCommands: [
          `omega context list --store ${contextStore} --limit 10 --json`
        ],
        metadata: cleanObject({ check: check.kind })
      });
    }
  }

  const addedRefs = numberStat(comparison.stats, "addedRefs") ?? 0;
  const removedRefs = numberStat(comparison.stats, "removedRefs") ?? 0;
  if (comparison.ready && addedRefs > 0) {
    pushAction({
      kind: "index_repair_evidence",
      priority: removedRefs > 0 ? "medium" : "low",
      status: removedRefs > 0 || options.requireHumanReview === true ? "review_required" : "ready",
      summary: "Index the added repair evidence behind stable refs before broadening future context.",
      rationale: "Compact indexed evidence preserves exact source material while keeping working context bounded.",
      suggestedCommands: [
        `omega context get ${comparison.after} --store ${contextStore} --json`,
        `omega memory project --store ${memoryStore} --json`
      ],
      metadata: cleanObject({ addedRefs, removedRefs })
    });
  }

  if (!comparison.ready || comparison.score < minScoreToPromote) {
    pushAction({
      kind: "hold_learning",
      priority: "critical",
      status: "blocked",
      summary: "Hold learning promotion until repair evidence is ready and above score threshold.",
      rationale: "Learning from an unready repair would turn context drift into durable memory drift.",
      suggestedCommands: [
        `omega context repair-compare --store ${contextStore} --before ${comparison.before} --after ${comparison.after} --json`
      ],
      metadata: cleanObject({
        score: comparison.score,
        minScoreToPromote,
        ready: comparison.ready
      })
    });
  } else {
    pushAction({
      kind: "rehearse_repair",
      priority: comparison.score >= 0.98 && warningChecks.length === 0 ? "low" : "medium",
      status: warningChecks.length > 0 || options.requireHumanReview === true ? "review_required" : "ready",
      summary: "Rehearse the repaired context through workflow eval before promotion.",
      rationale: "A repair packet proves state movement; a replay proves the agent team behaves better with that state.",
      suggestedCommands: [
        "omega workflow eval <workflow.json> --suite <context-repair-suite.json> --json",
        `omega context repair-compare --store ${contextStore} --before ${comparison.before} --after ${comparison.after} --json`
      ],
      metadata: cleanObject({
        score: comparison.score,
        warningChecks: warningChecks.length,
        failedChecks: failedChecks.length
      })
    });
  }

  const blockedActions = actions.filter((action) => action.status === "blocked").length;
  const reviewActions = actions.filter((action) => action.status === "review_required").length;
  const status: ContextVersionRepairOptimizationStatus = blockedActions > 0
    ? "blocked"
    : reviewActions > 0
      ? "review_required"
      : "ready";
  const promoteReady = status === "ready" && comparison.ready && comparison.score >= minScoreToPromote;
  const fingerprint = stableFingerprint({
    comparisonId: comparison.id,
    generatedAt,
    minScoreToPromote,
    targetMaxOmitted,
    targetMaxEstimatedTokens: targetMaxEstimatedTokens ?? null,
    actions: actions.map(contextVersionRepairOptimizationActionToJson)
  });
  const summary = promoteReady
    ? `Context repair optimization ready with ${actions.length} action${actions.length === 1 ? "" : "s"}; score ${comparison.score.toFixed(2)}.`
    : status === "blocked"
      ? `Context repair optimization blocked by ${blockedActions} action${blockedActions === 1 ? "" : "s"}; hold learning.`
      : `Context repair optimization needs review for ${reviewActions} action${reviewActions === 1 ? "" : "s"} before promotion.`;

  return {
    id: `ctxopt_${fingerprint.slice(0, 20)}`,
    comparisonId: comparison.id,
    before: comparison.before,
    after: comparison.after,
    generatedAt,
    status,
    ready: status !== "blocked",
    promoteReady,
    score: comparison.score,
    minScoreToPromote,
    actionCount: actions.length,
    blockedActions,
    reviewActions,
    actions,
    summary
  };
}

export function rehearseContextVersionRepairOptimizationPlan(
  plan: ContextVersionRepairOptimizationPlan,
  options: ContextVersionRepairRehearsalOptions = {}
): ContextVersionRepairRehearsal {
  const generatedAt = options.generatedAt ?? nowIso();
  const reviewedActionIds = new Set(options.reviewedActionIds ?? []);
  const completedActionIds = new Set(options.completedActionIds ?? []);
  const rehearsalEvidenceRefs = [...(options.rehearsalEvidenceRefs ?? [])];
  const requireReviewEvidence = options.requireReviewEvidence ?? true;
  const requireRehearsalEvidence = options.requireRehearsalEvidence ?? true;
  const requireActionCompletion = options.requireActionCompletion ?? false;
  const checks: ContextVersionRepairRehearsalCheck[] = [];
  const blockedActions = plan.actions.filter((action) => action.status === "blocked");
  const reviewActions = plan.actions.filter((action) => action.status === "review_required");
  const rehearseActions = plan.actions.filter((action) => action.kind === "rehearse_repair");
  const completedActions = plan.actions.filter((action) => completedActionIds.has(action.id));
  const reviewedActions = reviewActions.filter((action) => reviewedActionIds.has(action.id));

  const pushCheck = (input: Omit<ContextVersionRepairRehearsalCheck, "evidenceRefs"> & { readonly evidenceRefs?: readonly string[] }): void => {
    checks.push({
      ...input,
      evidenceRefs: input.evidenceRefs ?? [plan.id]
    });
  };

  pushCheck({
    kind: "blocked_actions",
    status: blockedActions.length === 0 ? "passed" : "failed",
    summary: blockedActions.length === 0
      ? "No blocked optimization actions remain in the repair plan."
      : `${blockedActions.length} blocked optimization action${blockedActions.length === 1 ? "" : "s"} must be resolved before repair rehearsal can promote.`,
    metadata: cleanObject({ blockedActionIds: blockedActions.map((action) => action.id) })
  });

  pushCheck({
    kind: "score_floor",
    status: plan.ready && plan.score >= plan.minScoreToPromote ? "passed" : "failed",
    summary: plan.ready && plan.score >= plan.minScoreToPromote
      ? `Repair score ${plan.score.toFixed(2)} meets promotion floor ${plan.minScoreToPromote.toFixed(2)}.`
      : `Repair score ${plan.score.toFixed(2)} does not meet promotion floor ${plan.minScoreToPromote.toFixed(2)} or the plan is not ready.`,
    metadata: cleanObject({ score: plan.score, minScoreToPromote: plan.minScoreToPromote, planReady: plan.ready })
  });

  if (reviewActions.length > 0) {
    const missingReviewActions = reviewActions.filter((action) => !reviewedActionIds.has(action.id));
    pushCheck({
      kind: "review_evidence",
      status: !requireReviewEvidence || missingReviewActions.length === 0 ? "passed" : "warning",
      summary: !requireReviewEvidence
        ? "Human review evidence is advisory for this rehearsal."
        : missingReviewActions.length === 0
          ? "All review-required optimization actions have review evidence."
          : `${missingReviewActions.length} review-required action${missingReviewActions.length === 1 ? "" : "s"} still need review evidence.`,
      evidenceRefs: reviewedActions.flatMap((action) => action.evidenceRefs),
      metadata: cleanObject({
        reviewedActionIds: reviewedActions.map((action) => action.id),
        missingActionIds: missingReviewActions.map((action) => action.id)
      })
    });
  } else {
    pushCheck({
      kind: "review_evidence",
      status: "passed",
      summary: "No review-required optimization actions are present."
    });
  }

  if (rehearseActions.length > 0) {
    const completedRehearsalActions = rehearseActions.filter((action) => completedActionIds.has(action.id));
    const hasRehearsalEvidence = rehearsalEvidenceRefs.length > 0 || completedRehearsalActions.length > 0;
    pushCheck({
      kind: "rehearsal_evidence",
      status: !requireRehearsalEvidence || hasRehearsalEvidence ? "passed" : "warning",
      summary: !requireRehearsalEvidence
        ? "Workflow rehearsal evidence is advisory for this repair."
        : hasRehearsalEvidence
          ? "Repair rehearsal evidence is attached."
          : "Attach workflow eval, simulation, or operator rehearsal evidence before treating the repair as promotable.",
      evidenceRefs: rehearsalEvidenceRefs.length > 0 ? rehearsalEvidenceRefs : completedRehearsalActions.flatMap((action) => action.evidenceRefs),
      metadata: cleanObject({
        rehearseActionIds: rehearseActions.map((action) => action.id),
        completedRehearsalActionIds: completedRehearsalActions.map((action) => action.id)
      })
    });
  } else {
    pushCheck({
      kind: "rehearsal_evidence",
      status: requireRehearsalEvidence ? "warning" : "passed",
      summary: requireRehearsalEvidence
        ? "No rehearse_repair action exists; review whether this plan was built with a promotion-ready repair comparison."
        : "No repair rehearsal action is required for this run."
    });
  }

  if (requireActionCompletion) {
    const incompleteActionIds = plan.actions
      .filter((action) => action.kind !== "hold_learning")
      .filter((action) => !completedActionIds.has(action.id))
      .map((action) => action.id);
    pushCheck({
      kind: "action_completion",
      status: incompleteActionIds.length === 0 ? "passed" : "warning",
      summary: incompleteActionIds.length === 0
        ? "All non-hold optimization actions are marked complete."
        : `${incompleteActionIds.length} non-hold optimization action${incompleteActionIds.length === 1 ? "" : "s"} still need completion evidence.`,
      evidenceRefs: completedActions.flatMap((action) => action.evidenceRefs),
      metadata: cleanObject({ completedActionIds: completedActions.map((action) => action.id), incompleteActionIds })
    });
  }

  const failedChecks = checks.filter((check) => check.status === "failed").length;
  const warningChecks = checks.filter((check) => check.status === "warning").length;
  const status: ContextVersionRepairOptimizationStatus = failedChecks > 0
    ? "blocked"
    : warningChecks > 0
      ? "review_required"
      : "ready";
  const passed = status === "ready";
  const promoteReady = passed && plan.ready && plan.score >= plan.minScoreToPromote;
  const fingerprint = stableFingerprint(cleanObject({
    planId: plan.id,
    generatedAt,
    reviewedActionIds: [...reviewedActionIds].sort(),
    completedActionIds: [...completedActionIds].sort(),
    rehearsalEvidenceRefs,
    requireReviewEvidence,
    requireRehearsalEvidence,
    requireActionCompletion,
    reviewerId: options.reviewerId,
    metadata: options.metadata ?? null,
    checks: checks.map(contextVersionRepairRehearsalCheckToJson)
  }));
  const summary = promoteReady
    ? `Context repair rehearsal ready; ${checks.length} check${checks.length === 1 ? "" : "s"} passed.`
    : status === "blocked"
      ? `Context repair rehearsal blocked by ${failedChecks} failed check${failedChecks === 1 ? "" : "s"}.`
      : `Context repair rehearsal needs review for ${warningChecks} check${warningChecks === 1 ? "" : "s"}.`;

  return {
    id: `ctxrehearsal_${fingerprint.slice(0, 20)}`,
    planId: plan.id,
    comparisonId: plan.comparisonId,
    before: plan.before,
    after: plan.after,
    generatedAt,
    status,
    passed,
    promoteReady,
    score: plan.score,
    minScoreToPromote: plan.minScoreToPromote,
    checkedActions: plan.actions.length,
    reviewedActions: reviewedActions.length,
    completedActions: completedActions.length,
    rehearsalEvidenceRefs,
    checks,
    summary
  };
}

export function applyContextVersionRepairPolicy(
  rehearsal: ContextVersionRepairRehearsal,
  options: ContextVersionRepairPolicyApplicationOptions = {}
): ContextVersionRepairPolicyApplication {
  const generatedAt = options.generatedAt ?? nowIso();
  const policyId = options.policyId ?? "context_repair_policy";
  const dryRun = options.dryRun ?? false;
  const allowWarnings = options.allowWarnings ?? false;
  const requirePromoteReady = options.requirePromoteReady ?? true;
  const requireActorReview = options.requireActorReview ?? true;
  const applicationEvidenceRefs = uniqueStrings(options.applicationEvidenceRefs ?? []);
  const evidenceRefs = uniqueStrings([
    rehearsal.id,
    rehearsal.planId,
    rehearsal.comparisonId,
    ...rehearsal.rehearsalEvidenceRefs,
    ...applicationEvidenceRefs
  ]);
  const checks: ContextVersionRepairPolicyApplicationCheck[] = [];

  const pushCheck = (input: Omit<ContextVersionRepairPolicyApplicationCheck, "evidenceRefs"> & { readonly evidenceRefs?: readonly string[] }): void => {
    checks.push({
      ...input,
      evidenceRefs: input.evidenceRefs ?? [rehearsal.id]
    });
  };

  const rehearsalReady = rehearsal.status === "ready" && rehearsal.promoteReady;
  pushCheck({
    kind: "rehearsal_readiness",
    status: rehearsalReady ? "passed" : requirePromoteReady ? "failed" : "warning",
    summary: rehearsalReady
      ? "Repair rehearsal is ready for policy application."
      : "Repair rehearsal is not promotion-ready; keep the candidate held until review and rehearsal evidence close.",
    evidenceRefs: [rehearsal.id],
    metadata: cleanObject({ rehearsalStatus: rehearsal.status, promoteReady: rehearsal.promoteReady })
  });

  const actorReviewed = typeof options.actorId === "string" && options.actorId.trim().length > 0;
  pushCheck({
    kind: "actor_review",
    status: actorReviewed || !requireActorReview ? "passed" : "warning",
    summary: actorReviewed
      ? `Policy application is attributed to ${options.actorId!.trim()}.`
      : requireActorReview
        ? "Attach an actor or reviewer before applying the repaired context as policy evidence."
        : "Actor review is advisory for this policy application.",
    metadata: cleanObject({ actorId: options.actorId })
  });

  const hasApplicationEvidence = rehearsal.rehearsalEvidenceRefs.length > 0 || applicationEvidenceRefs.length > 0;
  pushCheck({
    kind: "application_evidence",
    status: hasApplicationEvidence ? "passed" : "warning",
    summary: hasApplicationEvidence
      ? "Policy application is linked to rehearsal or application evidence."
      : "Attach rehearsal, eval, release, or operator evidence before treating this repair as applied policy.",
    evidenceRefs,
    metadata: cleanObject({ applicationEvidenceRefs })
  });

  const hasRollbackAnchor = rehearsal.before.trim().length > 0 && rehearsal.after.trim().length > 0 && rehearsal.before !== rehearsal.after;
  pushCheck({
    kind: "rollback_anchor",
    status: hasRollbackAnchor ? "passed" : "warning",
    summary: hasRollbackAnchor
      ? "The application preserves the prior context as rollback anchor."
      : "The application does not identify a distinct rollback context.",
    evidenceRefs: [rehearsal.comparisonId],
    metadata: cleanObject({ before: rehearsal.before, after: rehearsal.after })
  });

  const failedChecks = checks.filter((check) => check.status === "failed").length;
  const warningChecks = checks.filter((check) => check.status === "warning").length;
  const applyReady = failedChecks === 0 && (warningChecks === 0 || allowWarnings);
  const status: ContextVersionRepairPolicyApplicationStatus = failedChecks > 0
    ? "blocked"
    : warningChecks > 0 && !allowWarnings
      ? "review_required"
      : dryRun
        ? "dry_run"
        : "applied";
  const decision: ContextVersionRepairPolicyApplicationDecision = applyReady ? "promote_candidate" : "hold";
  const applied = status === "applied";
  const actorId = options.actorId?.trim() || undefined;
  const policyPatch = cleanObject({
    kind: "context_repair_policy_patch",
    policyId,
    decision,
    preferredContextRecordId: applyReady ? rehearsal.after : undefined,
    candidateContextRecordId: rehearsal.after,
    supersededContextRecordId: rehearsal.before,
    rollbackContextRecordId: rehearsal.before,
    rehearsalId: rehearsal.id,
    planId: rehearsal.planId,
    comparisonId: rehearsal.comparisonId,
    score: rehearsal.score,
    minScoreToPromote: rehearsal.minScoreToPromote,
    evidenceRefs,
    actorId,
    appliedAt: applied ? generatedAt : undefined,
    dryRun
  });
  const fingerprint = stableFingerprint(cleanObject({
    rehearsalId: rehearsal.id,
    generatedAt,
    policyId,
    actorId,
    dryRun,
    allowWarnings,
    requirePromoteReady,
    requireActorReview,
    applicationEvidenceRefs,
    metadata: options.metadata ?? null,
    checks: checks.map(contextVersionRepairPolicyApplicationCheckToJson),
    policyPatch
  }));
  const summary = applied
    ? `Context repair policy applied; candidate ${rehearsal.after} is preferred with rollback ${rehearsal.before}.`
    : status === "dry_run"
      ? `Context repair policy dry run ready; candidate ${rehearsal.after} can be preferred with rollback ${rehearsal.before}.`
      : status === "blocked"
        ? `Context repair policy application blocked by ${failedChecks} failed check${failedChecks === 1 ? "" : "s"}.`
        : `Context repair policy application needs review for ${warningChecks} check${warningChecks === 1 ? "" : "s"}.`;

  return cleanObject({
    id: `ctxrepairpolicy_${fingerprint.slice(0, 20)}`,
    rehearsalId: rehearsal.id,
    planId: rehearsal.planId,
    comparisonId: rehearsal.comparisonId,
    before: rehearsal.before,
    after: rehearsal.after,
    generatedAt,
    policyId,
    status,
    decision,
    applied,
    dryRun,
    applyReady,
    candidateContextRecordId: rehearsal.after,
    rollbackContextRecordId: rehearsal.before,
    actorId,
    evidenceRefs,
    policyPatch,
    checks,
    metadata: options.metadata,
    summary
  }) as unknown as ContextVersionRepairPolicyApplication;
}

export function planContextRepairPolicyPromotion(input: ContextRepairPolicyPromotionInput): ContextRepairPolicyPromotionPlan {
  const application = input.application;
  const requireApplied = input.requireApplied ?? true;
  const requirePromoteDecision = input.requirePromoteDecision ?? true;
  const reasons: string[] = [...contextRepairPolicyCaptureReasons(input)];
  if (requireApplied && !application.applied) {
    reasons.push(`context repair policy application is ${application.status}, not applied`);
  }
  if (!application.applyReady) {
    reasons.push("context repair policy application is not apply-ready");
  }
  if (requirePromoteDecision && application.decision !== "promote_candidate") {
    reasons.push(`context repair policy decision is ${application.decision}`);
  }
  if (application.candidateContextRecordId === application.rollbackContextRecordId) {
    reasons.push("candidate and rollback context records are identical");
  }
  const policyId = normalizeContextRepairPolicyId(input.policyId ?? application.policyId);
  const status = input.status ?? "accepted";
  const summary = cleanObject({
    ready: reasons.length === 0,
    reasons,
    applicationId: application.id,
    policyId,
    status,
    candidateContextRecordId: application.candidateContextRecordId,
    rollbackContextRecordId: application.rollbackContextRecordId,
    releaseId: input.releaseId, binding: contextRepairPolicyBindingFromCapture(input) as unknown as JsonObject | undefined
  });
  if (reasons.length > 0) {
    return { ready: false, reasons, summary };
  }
  return {
    ready: true,
    reasons: [],
    createInput: {
      application,
      policyId,
      status,
      ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
      ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
      ...(input.reviewerId !== undefined ? { reviewerId: input.reviewerId } : {}),
      ...(input.reviewNotes !== undefined ? { reviewNotes: input.reviewNotes } : {}), ...contextRepairPolicyBindingInputFromCapture(input),
      tags: uniqueStrings([...(input.tags ?? []), "context-repair-policy"]),
      metadata: cleanObject({
        ...(input.metadata ?? {}),
        source: "context-repair-policy-promotion",
        applicationId: application.id,
        rehearsalId: application.rehearsalId,
        planId: application.planId,
        comparisonId: application.comparisonId
      })
    },
    summary
  };
}

export function createContextRepairPolicyRecord(
  input: ContextRepairPolicyCreateInput,
  existing: readonly ContextRepairPolicyRecord[] = []
): ContextRepairPolicyRecord {
  const application = input.application;
  const policyId = normalizeContextRepairPolicyId(input.policyId ?? application.policyId);
  const policyPatch = cloneJson(application.policyPatch);
  const evidenceRefs = uniqueStrings(application.evidenceRefs);
  const fingerprint = contextRepairPolicyFingerprint({
    policyId,
    applicationId: application.id,
    candidateContextRecordId: application.candidateContextRecordId,
    rollbackContextRecordId: application.rollbackContextRecordId,
    evidenceRefs,
    policyPatch
  });
  const status = input.status ?? "candidate";
  const ownBinding = ownField(input, "binding"); // the input's own binding (P-POLL B2): an inherited one binds no tenant
  const previous = previousPolicyVersion(existing, { policyId, sameScope: (candidate) => sameContextRepairPolicyTenantScope(candidate, policyId, ownBinding) });
  const duplicate = previous?.fingerprint === fingerprint && previous.status === status ? previous : undefined;
  if (duplicate !== undefined) {
    return duplicate;
  }
  const version = previous === undefined ? 1 : previous.version + 1;
  const createdAt = nowIso();
  const reviewedAt = isReleaseReadyContextRepairPolicyStatus(status) ? createdAt : undefined;
  const id = `context_repair_policy_${stableFingerprint(cleanObject({ policyId, version, fingerprint, tenant: contextRepairPolicyTenantKey(ownBinding) })).slice(0, 16)}`;
  return cleanObject({
    id,
    policyId,
    version,
    status,
    fingerprint,
    applicationId: application.id,
    rehearsalId: application.rehearsalId,
    planId: application.planId,
    comparisonId: application.comparisonId,
    before: application.before,
    after: application.after,
    candidateContextRecordId: application.candidateContextRecordId,
    rollbackContextRecordId: application.rollbackContextRecordId,
    decision: application.decision,
    applied: application.applied,
    applyReady: application.applyReady,
    dryRun: application.dryRun,
    evidenceRefs,
    policyPatch,
    releaseId: input.releaseId,
    tags: uniqueStrings([...(input.tags ?? []), "context-repair-policy"]),
    createdAt,
    updatedAt: createdAt,
    ownerId: input.ownerId,
    reviewerId: input.reviewerId,
    reviewedAt,
    reviewNotes: input.reviewNotes,
    previousVersionId: previous?.id,
    metadata: input.metadata, binding: ownBinding !== undefined ? { ...ownBinding } as unknown as JsonObject : undefined
  }) as unknown as ContextRepairPolicyRecord;
}

/**
 * The write set for one context repair policy record: the record plus every
 * previously promoted version of the same policy id, already transitioned to
 * `superseded`. Every ContextRepairPolicyStore implementation must persist all
 * of them in the same commit, or the runtime is left with two active policies.
 */
export function planContextRepairPolicyWrite(
  record: ContextRepairPolicyRecord,
  existing: readonly ContextRepairPolicyRecord[],
  options: { readonly created?: boolean } = {}
): { readonly record: ContextRepairPolicyRecord; readonly superseded: readonly ContextRepairPolicyRecord[] } {
  return planPolicyPromotion({
    record,
    existing, sameScope: supersedesContextRepairPolicy,
    ...(options.created !== undefined ? { created: options.created } : {})
  });
}

export function reviewContextRepairPolicyRecord(
  record: ContextRepairPolicyRecord,
  input: ContextRepairPolicyReviewInput
): ContextRepairPolicyRecord {
  const updatedAt = nowIso();
  return cleanObject({
    ...record,
    status: input.status,
    updatedAt,
    reviewerId: input.reviewerId ?? record.reviewerId,
    reviewedAt: input.status === "candidate" ? undefined : updatedAt,
    reviewNotes: input.reviewNotes ?? record.reviewNotes,
    releaseId: input.releaseId ?? record.releaseId, crossUserOptIn: (input.crossUserOptIn ?? record.crossUserOptIn) as unknown as JsonObject | undefined,
    metadata: cleanObject({
      ...(record.metadata ?? {}),
      ...(input.metadata ?? {})
    })
  }) as unknown as ContextRepairPolicyRecord;
}

export function contextRepairPolicyRecordToPatch(record: ContextRepairPolicyRecord): ContextRepairPolicyPatch {
  return cleanObject({
    policyId: record.policyId,
    sourcePolicyRecordId: record.id,
    sourcePolicyVersion: record.version,
    preferredContextRecordId: record.candidateContextRecordId,
    candidateContextRecordId: record.candidateContextRecordId,
    rollbackContextRecordId: record.rollbackContextRecordId,
    applicationId: record.applicationId,
    rehearsalId: record.rehearsalId,
    planId: record.planId,
    comparisonId: record.comparisonId,
    evidenceRefs: [...record.evidenceRefs],
    rollbackPolicyRecordId: record.previousVersionId
  }) as unknown as ContextRepairPolicyPatch;
}

export function evaluateContextRepairPolicyRollbackRehearsal(
  current: ContextRepairPolicyRecord,
  rollbackPolicy: ContextRepairPolicyRecord | undefined,
  options: ContextRepairPolicyRollbackRehearsalOptions = {}
): ContextRepairPolicyRollbackRehearsal {
  const generatedAt = options.generatedAt ?? nowIso();
  const requireReleaseReadyCurrent = options.requireReleaseReadyCurrent ?? true;
  const requireReleaseReadyRollback = options.requireReleaseReadyRollback ?? true;
  const checks: ContextRepairPolicyRollbackCheck[] = [];
  checks.push(contextRepairPolicyRollbackCheck(
    "current_policy_release_ready",
    !requireReleaseReadyCurrent || isReleaseReadyContextRepairPolicyStatus(current.status),
    `Current context repair policy ${current.id} is ${current.status}.`,
    { required: requireReleaseReadyCurrent, status: current.status, policyRecordId: current.id }
  ));
  checks.push(contextRepairPolicyRollbackCheck(
    "rollback_ref_present",
    current.previousVersionId !== undefined,
    current.previousVersionId !== undefined
      ? `Current context repair policy points to rollback record ${current.previousVersionId}.`
      : "Current context repair policy has no rollback policy reference.",
    cleanObject({ rollbackPolicyRecordId: current.previousVersionId })
  ));
  checks.push(contextRepairPolicyRollbackCheck(
    "rollback_policy_supplied",
    rollbackPolicy !== undefined,
    rollbackPolicy !== undefined
      ? `Rollback context repair policy ${rollbackPolicy.id} was supplied.`
      : "Rollback context repair policy record was not supplied.",
    cleanObject({ rollbackPolicyRecordId: rollbackPolicy?.id })
  ));
  checks.push(contextRepairPolicyRollbackCheck(
    "rollback_ref_matches",
    rollbackPolicy !== undefined &&
      current.previousVersionId !== undefined &&
      rollbackPolicy.id === current.previousVersionId &&
      (options.expectedRollbackPolicyRecordId === undefined || rollbackPolicy.id === options.expectedRollbackPolicyRecordId),
    rollbackPolicy !== undefined
      ? `Rollback context repair policy ${rollbackPolicy.id} ${rollbackPolicy.id === current.previousVersionId ? "matches" : "does not match"} current rollback reference.`
      : "Rollback policy match cannot be checked without a record.",
    cleanObject({
      expectedRollbackPolicyRecordId: options.expectedRollbackPolicyRecordId ?? current.previousVersionId,
      rollbackPolicyRecordId: rollbackPolicy?.id
    })
  ));
  checks.push(contextRepairPolicyRollbackCheck(
    "same_policy_id",
    rollbackPolicy !== undefined && rollbackPolicy.policyId === current.policyId && sameContextRepairPolicyTenant(current, rollbackPolicy),
    rollbackPolicy !== undefined
      ? `Rollback policy belongs to ${rollbackPolicy.policyId}${contextRepairPolicyTenantLabel(rollbackPolicy)}; current policy belongs to ${current.policyId}${contextRepairPolicyTenantLabel(current)}.`
      : "Rollback policy id cannot be checked without a record.",
    cleanObject({ currentPolicyId: current.policyId, rollbackPolicyId: rollbackPolicy?.policyId })
  ));
  checks.push(contextRepairPolicyRollbackCheck(
    "rollback_policy_release_ready",
    rollbackPolicy !== undefined && (!requireReleaseReadyRollback || isReleaseReadyContextRepairPolicyStatus(rollbackPolicy.status)),
    rollbackPolicy !== undefined
      ? `Rollback context repair policy ${rollbackPolicy.id} is ${rollbackPolicy.status}.`
      : "Rollback policy readiness cannot be checked without a record.",
    cleanObject({ required: requireReleaseReadyRollback, status: rollbackPolicy?.status })
  ));
  checks.push(contextRepairPolicyRollbackCheck(
    "policy_patch_available",
    rollbackPolicy !== undefined &&
      rollbackPolicy.candidateContextRecordId.trim().length > 0 &&
      rollbackPolicy.rollbackContextRecordId.trim().length > 0,
    rollbackPolicy !== undefined
      ? `Rollback policy can restore candidate ${rollbackPolicy.candidateContextRecordId} with rollback ${rollbackPolicy.rollbackContextRecordId}.`
      : "Rollback policy patch cannot be built without a record.",
    cleanObject({
      candidateContextRecordId: rollbackPolicy?.candidateContextRecordId,
      rollbackContextRecordId: rollbackPolicy?.rollbackContextRecordId
    })
  ));
  checks.push(contextRepairPolicyRollbackCheck(
    "fingerprint_changes",
    rollbackPolicy !== undefined && rollbackPolicy.fingerprint !== current.fingerprint,
    rollbackPolicy !== undefined
      ? "Rollback policy fingerprint differs from current context repair policy."
      : "Rollback fingerprint cannot be checked without a record.",
    cleanObject({
      currentFingerprint: current.fingerprint,
      rollbackFingerprint: rollbackPolicy?.fingerprint
    })
  ));
  const restorable = checks.every((check) => check.status !== "failed");
  const policyPatch = restorable && rollbackPolicy !== undefined ? contextRepairPolicyRecordToPatch(rollbackPolicy) : undefined;
  const summary = cleanObject({
    status: restorable ? "ready" : "blocked",
    restorable,
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy?.id ?? current.previousVersionId,
    policyId: current.policyId,
    checks: checks.length,
    passedChecks: checks.filter((check) => check.status === "passed").length,
    failedChecks: checks.filter((check) => check.status === "failed").length,
    warningChecks: checks.filter((check) => check.status === "warning").length,
    policyPatchReady: policyPatch !== undefined
  });
  const fingerprint = stableFingerprint(cleanObject({
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy?.id,
    generatedAt,
    checks,
    policyPatch
  }));
  return cleanObject({
    id: `context_repair_policy_rollback_rehearsal_${fingerprint.slice(0, 16)}`,
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy?.id ?? current.previousVersionId,
    policyId: current.policyId,
    generatedAt,
    status: restorable ? "ready" : "blocked",
    restorable,
    checks,
    policyPatch,
    fingerprint,
    summary,
    metadata: options.metadata
  }) as unknown as ContextRepairPolicyRollbackRehearsal;
}

export function applyContextRepairPolicyRollback(
  current: ContextRepairPolicyRecord,
  rollbackPolicy: ContextRepairPolicyRecord,
  rehearsal: ContextRepairPolicyRollbackRehearsal,
  options: ContextRepairPolicyRollbackApplicationOptions = {}
): ContextRepairPolicyRollbackApplication {
  const generatedAt = options.generatedAt ?? nowIso();
  const execute = options.execute === true;
  const approved = options.approved === true;
  const rehearsalMatches =
    rehearsal.currentPolicyRecordId === current.id &&
    rehearsal.rollbackPolicyRecordId === rollbackPolicy.id &&
    rehearsal.policyId === current.policyId;
  const blockedReasons = [
    ...(!rehearsal.restorable || rehearsal.status !== "ready" ? ["rollback rehearsal is not ready"] : []),
    ...(!rehearsalMatches ? ["rollback rehearsal does not match supplied policies"] : []),
    ...(!isReleaseReadyContextRepairPolicyStatus(rollbackPolicy.status) ? [`rollback policy status is ${rollbackPolicy.status}`] : [])
  ];
  const needsApproval = execute && !approved;
  const status: ContextRepairPolicyRollbackApplicationStatus =
    blockedReasons.length > 0 ? "blocked" :
    needsApproval ? "needs_approval" :
    execute ? "applied" :
    "dry_run";
  const restoredPolicy = status === "applied"
    ? reviewContextRepairPolicyRecord(rollbackPolicy, {
      status: "promoted",
      ...(options.approvedBy !== undefined ? { reviewerId: options.approvedBy } : {}),
      reviewNotes: options.reason ?? `Rollback from ${current.id}.`,
      metadata: cleanObject({
        ...(rollbackPolicy.metadata ?? {}),
        rollbackApplication: true,
        rollbackFromPolicyRecordId: current.id,
        rollbackRehearsalId: rehearsal.id,
        approvalId: options.approvalId
      })
    })
    : undefined;
  const retiredPolicy = status === "applied"
    ? reviewContextRepairPolicyRecord(current, {
      status: "retired",
      ...(options.approvedBy !== undefined ? { reviewerId: options.approvedBy } : {}),
      reviewNotes: options.reason ?? `Rolled back to ${rollbackPolicy.id}.`,
      metadata: cleanObject({
        ...(current.metadata ?? {}),
        rollbackApplication: true,
        rolledBackToPolicyRecordId: rollbackPolicy.id,
        rollbackRehearsalId: rehearsal.id,
        approvalId: options.approvalId
      })
    })
    : undefined;
  const policyPatch = status === "blocked" || status === "needs_approval"
    ? undefined
    : contextRepairPolicyRecordToPatch(restoredPolicy ?? rollbackPolicy);
  const approval = cleanObject({
    approved,
    approvalId: options.approvalId,
    approvedBy: options.approvedBy,
    reason: options.reason
  });
  const summary = cleanObject({
    status,
    mode: execute ? "apply" : "dry_run",
    approved,
    passed: status === "applied" || status === "dry_run",
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy.id,
    rehearsalId: rehearsal.id,
    policyId: current.policyId,
    blockedReasons,
    policyPatchReady: policyPatch !== undefined
  });
  const fingerprint = stableFingerprint(cleanObject({
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy.id,
    rehearsalId: rehearsal.id,
    generatedAt,
    status,
    approved,
    execute,
    policyPatch
  }));
  return cleanObject({
    id: `context_repair_policy_rollback_${fingerprint.slice(0, 16)}`,
    currentPolicyRecordId: current.id,
    rollbackPolicyRecordId: rollbackPolicy.id,
    rehearsalId: rehearsal.id,
    policyId: current.policyId,
    generatedAt,
    mode: execute ? "apply" : "dry_run",
    status,
    approved,
    passed: status === "applied" || status === "dry_run",
    restoredPolicy,
    retiredPolicy,
    policyPatch,
    approval,
    fingerprint,
    summary,
    metadata: options.metadata
  }) as unknown as ContextRepairPolicyRollbackApplication;
}

export function summarizeContextVersionRecord(record: ContextVersionRecord): JsonObject {
  return cleanObject({
    id: record.id,
    contextVersionId: record.contextVersionId,
    fingerprint: record.fingerprint,
    source: record.source,
    capturedAt: record.capturedAt,
    agentId: record.agentId,
    agentName: record.agentName,
    runId: record.runId,
    traceId: record.traceId,
    sessionId: record.sessionId,
    userId: record.userId,
    workspaceId: record.workspaceId, orgId: ownField(record, "orgId"),
    label: record.label,
    totalEstimatedTokens: record.version.totalEstimatedTokens,
    tokenBudget: record.version.tokenBudget,
    omitted: record.version.omitted,
    refs: record.version.refs.length,
    blocks: Array.isArray(record.summary.blocks) ? record.summary.blocks.length : 0,
    entries: Array.isArray(record.summary.entries) ? record.summary.entries.length : 0,
    rendered: record.rendered !== undefined, repairPolicy: record.repairPolicy !== undefined ? { ...record.repairPolicy } as unknown as JsonObject : undefined
  });
}

export function contextVersionRecordToJson(record: ContextVersionRecord): JsonObject {
  return cleanObject({
    ...summarizeContextVersionRecord(record),
    version: contextPackVersionToJson(record.version),
    summary: record.summary,
    rendered: record.rendered,
    metadata: record.metadata
  });
}

export function contextVersionRecordDiffToJson(diff: ContextVersionRecordDiff): JsonObject {
  return {
    id: diff.id,
    from: diff.from,
    to: diff.to,
    fromFingerprint: diff.fromFingerprint,
    toFingerprint: diff.toFingerprint,
    changed: diff.changed,
    generatedAt: diff.generatedAt,
    versionDiff: {
      from: diff.versionDiff.from,
      to: diff.versionDiff.to,
      added: diff.versionDiff.added.map(memoryVersionRefToJson),
      removed: diff.versionDiff.removed.map(memoryVersionRefToJson),
      changed: diff.versionDiff.changed.map(memoryVersionRefToJson),
      unchanged: diff.versionDiff.unchanged.map(memoryVersionRefToJson)
    },
    stats: diff.stats
  };
}

export function summarizeContextVersionRepairComparison(comparison: ContextVersionRepairComparison): JsonObject {
  return {
    id: comparison.id,
    before: comparison.before,
    after: comparison.after,
    generatedAt: comparison.generatedAt,
    ready: comparison.ready,
    direction: comparison.direction,
    score: comparison.score,
    passedChecks: comparison.checks.filter((check) => check.status === "passed").length,
    warningChecks: comparison.checks.filter((check) => check.status === "warning").length,
    failedChecks: comparison.checks.filter((check) => check.status === "failed").length,
    changed: comparison.diff.changed,
    stats: comparison.stats,
    summary: comparison.summary
  };
}

export function contextVersionRepairComparisonToJson(comparison: ContextVersionRepairComparison): JsonObject {
  return {
    ...summarizeContextVersionRepairComparison(comparison),
    beforeFingerprint: comparison.beforeFingerprint,
    afterFingerprint: comparison.afterFingerprint,
    diff: contextVersionRecordDiffToJson(comparison.diff),
    checks: comparison.checks.map(contextVersionRepairComparisonCheckToJson)
  };
}

export function summarizeContextVersionRepairOptimizationPlan(plan: ContextVersionRepairOptimizationPlan): JsonObject {
  return {
    id: plan.id,
    comparisonId: plan.comparisonId,
    before: plan.before,
    after: plan.after,
    generatedAt: plan.generatedAt,
    status: plan.status,
    ready: plan.ready,
    promoteReady: plan.promoteReady,
    score: plan.score,
    minScoreToPromote: plan.minScoreToPromote,
    actionCount: plan.actionCount,
    blockedActions: plan.blockedActions,
    reviewActions: plan.reviewActions,
    summary: plan.summary
  };
}

export function contextVersionRepairOptimizationPlanToJson(plan: ContextVersionRepairOptimizationPlan): JsonObject {
  return {
    ...summarizeContextVersionRepairOptimizationPlan(plan),
    actions: plan.actions.map(contextVersionRepairOptimizationActionToJson)
  };
}

export function summarizeContextVersionRepairRehearsal(rehearsal: ContextVersionRepairRehearsal): JsonObject {
  return {
    id: rehearsal.id,
    planId: rehearsal.planId,
    comparisonId: rehearsal.comparisonId,
    before: rehearsal.before,
    after: rehearsal.after,
    generatedAt: rehearsal.generatedAt,
    status: rehearsal.status,
    passed: rehearsal.passed,
    promoteReady: rehearsal.promoteReady,
    score: rehearsal.score,
    minScoreToPromote: rehearsal.minScoreToPromote,
    checkedActions: rehearsal.checkedActions,
    reviewedActions: rehearsal.reviewedActions,
    completedActions: rehearsal.completedActions,
    rehearsalEvidenceRefs: [...rehearsal.rehearsalEvidenceRefs],
    passedChecks: rehearsal.checks.filter((check) => check.status === "passed").length,
    warningChecks: rehearsal.checks.filter((check) => check.status === "warning").length,
    failedChecks: rehearsal.checks.filter((check) => check.status === "failed").length,
    summary: rehearsal.summary
  };
}

export function contextVersionRepairRehearsalToJson(rehearsal: ContextVersionRepairRehearsal): JsonObject {
  return {
    ...summarizeContextVersionRepairRehearsal(rehearsal),
    checks: rehearsal.checks.map(contextVersionRepairRehearsalCheckToJson)
  };
}

export function summarizeContextVersionRepairPolicyApplication(application: ContextVersionRepairPolicyApplication): JsonObject {
  return cleanObject({
    id: application.id,
    rehearsalId: application.rehearsalId,
    planId: application.planId,
    comparisonId: application.comparisonId,
    before: application.before,
    after: application.after,
    generatedAt: application.generatedAt,
    policyId: application.policyId,
    status: application.status,
    decision: application.decision,
    applied: application.applied,
    dryRun: application.dryRun,
    applyReady: application.applyReady,
    candidateContextRecordId: application.candidateContextRecordId,
    rollbackContextRecordId: application.rollbackContextRecordId,
    actorId: application.actorId,
    evidenceRefs: [...application.evidenceRefs],
    passedChecks: application.checks.filter((check) => check.status === "passed").length,
    warningChecks: application.checks.filter((check) => check.status === "warning").length,
    failedChecks: application.checks.filter((check) => check.status === "failed").length,
    summary: application.summary
  });
}

export function contextVersionRepairPolicyApplicationToJson(application: ContextVersionRepairPolicyApplication): JsonObject {
  return cleanObject({
    ...summarizeContextVersionRepairPolicyApplication(application),
    policyPatch: application.policyPatch,
    checks: application.checks.map(contextVersionRepairPolicyApplicationCheckToJson),
    metadata: application.metadata
  });
}

export function summarizeContextRepairPolicyRecord(record: ContextRepairPolicyRecord): JsonObject {
  return cleanObject({
    id: record.id,
    policyId: record.policyId,
    version: record.version,
    status: record.status,
    fingerprint: record.fingerprint,
    applicationId: record.applicationId,
    rehearsalId: record.rehearsalId,
    planId: record.planId,
    comparisonId: record.comparisonId,
    candidateContextRecordId: record.candidateContextRecordId,
    rollbackContextRecordId: record.rollbackContextRecordId,
    decision: record.decision,
    applied: record.applied,
    applyReady: record.applyReady,
    dryRun: record.dryRun,
    releaseId: record.releaseId,
    tags: [...record.tags],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ownerId: record.ownerId,
    reviewerId: record.reviewerId,
    reviewedAt: record.reviewedAt,
    previousVersionId: record.previousVersionId, ...contextRepairPolicyTenancyJson(record)
  });
}

export function contextRepairPolicyRecordToJson(record: ContextRepairPolicyRecord): ContextRepairPolicyRecord {
  return cleanObject({
    ...summarizeContextRepairPolicyRecord(record),
    before: record.before,
    after: record.after,
    evidenceRefs: [...record.evidenceRefs],
    policyPatch: cloneJson(record.policyPatch),
    reviewNotes: record.reviewNotes,
    metadata: record.metadata
  }) as unknown as ContextRepairPolicyRecord;
}

export function contextRepairPolicyRollbackRehearsalToJson(rehearsal: ContextRepairPolicyRollbackRehearsal): JsonObject {
  return cleanObject({
    id: rehearsal.id,
    currentPolicyRecordId: rehearsal.currentPolicyRecordId,
    rollbackPolicyRecordId: rehearsal.rollbackPolicyRecordId,
    policyId: rehearsal.policyId,
    generatedAt: rehearsal.generatedAt,
    status: rehearsal.status,
    restorable: rehearsal.restorable,
    checks: rehearsal.checks.map(contextRepairPolicyRollbackCheckToJson),
    policyPatch: rehearsal.policyPatch,
    fingerprint: rehearsal.fingerprint,
    summary: rehearsal.summary,
    metadata: rehearsal.metadata
  });
}

export function contextRepairPolicyRollbackApplicationToJson(application: ContextRepairPolicyRollbackApplication): JsonObject {
  return cleanObject({
    id: application.id,
    currentPolicyRecordId: application.currentPolicyRecordId,
    rollbackPolicyRecordId: application.rollbackPolicyRecordId,
    rehearsalId: application.rehearsalId,
    policyId: application.policyId,
    generatedAt: application.generatedAt,
    mode: application.mode,
    status: application.status,
    approved: application.approved,
    passed: application.passed,
    restoredPolicy: application.restoredPolicy !== undefined ? contextRepairPolicyRecordToJson(application.restoredPolicy) : undefined,
    retiredPolicy: application.retiredPolicy !== undefined ? contextRepairPolicyRecordToJson(application.retiredPolicy) : undefined,
    policyPatch: application.policyPatch,
    approval: application.approval,
    fingerprint: application.fingerprint,
    summary: application.summary,
    metadata: application.metadata
  });
}

export function formatContextVersionRepairComparison(comparison: ContextVersionRepairComparison): string {
  const lines = [
    `Context repair comparison: ${comparison.id}`,
    `Before: ${comparison.before}`,
    `After: ${comparison.after}`,
    `Status: ${comparison.ready ? "ready" : "blocked"} (${comparison.direction}, score ${comparison.score.toFixed(2)})`,
    `Refs: ${String(comparison.stats.refsBefore)} -> ${String(comparison.stats.refsAfter)} (+${String(comparison.stats.addedRefs)} -${String(comparison.stats.removedRefs)} ~${String(comparison.stats.changedRefs)})`,
    `Tokens: ${String(comparison.stats.tokensBefore)} -> ${String(comparison.stats.tokensAfter)}`,
    `Omitted: ${String(comparison.stats.omittedBefore)} -> ${String(comparison.stats.omittedAfter)}`,
    ...comparison.checks.map((check) => `- ${check.status}: ${check.label} - ${check.summary}`)
  ];
  return lines.join("\n");
}

export function formatContextVersionRepairOptimizationPlan(plan: ContextVersionRepairOptimizationPlan): string {
  const lines = [
    `Context repair optimization: ${plan.id}`,
    `Comparison: ${plan.comparisonId}`,
    `Status: ${plan.status} (score ${plan.score.toFixed(2)}, min ${plan.minScoreToPromote.toFixed(2)})`,
    `Promotion: ${plan.promoteReady ? "ready" : "not ready"}`,
    `Actions: ${plan.actionCount} (${plan.blockedActions} blocked, ${plan.reviewActions} review)`,
    ...plan.actions.map((action) => `- ${action.priority}/${action.status}: ${action.kind} - ${action.summary}`)
  ];
  return lines.join("\n");
}

export function formatContextVersionRepairRehearsal(rehearsal: ContextVersionRepairRehearsal): string {
  const lines = [
    `Context repair rehearsal: ${rehearsal.id}`,
    `Plan: ${rehearsal.planId}`,
    `Status: ${rehearsal.status} (score ${rehearsal.score.toFixed(2)}, min ${rehearsal.minScoreToPromote.toFixed(2)})`,
    `Promotion: ${rehearsal.promoteReady ? "ready" : "not ready"}`,
    `Actions: ${rehearsal.checkedActions} checked, ${rehearsal.reviewedActions} reviewed, ${rehearsal.completedActions} completed`,
    ...rehearsal.checks.map((check) => `- ${check.status}: ${check.kind} - ${check.summary}`)
  ];
  return lines.join("\n");
}

export function formatContextVersionRepairPolicyApplication(application: ContextVersionRepairPolicyApplication): string {
  const lines = [
    `Context repair policy application: ${application.id}`,
    `Rehearsal: ${application.rehearsalId}`,
    `Policy: ${application.policyId}`,
    `Status: ${application.status} (${application.decision})`,
    `Candidate: ${application.candidateContextRecordId}`,
    `Rollback: ${application.rollbackContextRecordId}`,
    `Applied: ${application.applied ? "yes" : "no"}${application.dryRun ? " (dry run)" : ""}`,
    ...application.checks.map((check) => `- ${check.status}: ${check.kind} - ${check.summary}`)
  ];
  return lines.join("\n");
}

export function formatContextRepairPolicyRecord(record: ContextRepairPolicyRecord): string {
  const lines = [
    `Context repair policy record: ${record.id}`,
    `Policy: ${record.policyId} v${String(record.version)} (${record.status})`,
    `Application: ${record.applicationId}`,
    `Candidate: ${record.candidateContextRecordId}`,
    `Rollback: ${record.rollbackContextRecordId}`,
    record.previousVersionId ? `Previous: ${record.previousVersionId}` : undefined, contextRepairPolicyQuarantineLine(record)
  ];
  return lines.filter((line): line is string => line !== undefined).join("\n");
}

export function formatContextVersionRecord(record: ContextVersionRecord): string {
  const lines = [
    `Omega context version: ${record.id}`,
    `Agent: ${record.agentName} (${record.agentId})`,
    `Context: ${record.contextVersionId}`,
    `Refs: ${record.version.refs.length}`,
    `Tokens: ${String(record.version.totalEstimatedTokens)} / ${String(record.version.tokenBudget)}`,
    `Source: ${record.source}`,
    record.runId ? `Run: ${record.runId}` : undefined,
    record.traceId ? `Trace: ${record.traceId}` : undefined
  ];
  return lines.filter((line): line is string => line !== undefined).join("\n");
}

export function filterContextVersionRecords<T extends ContextVersionRecord>(
  records: readonly T[],
  filter: ContextVersionRecordFilter | Omit<ContextVersionRecordFilter, "limit"> = {}
): T[] {
  let result = [...records];
  if (filter.agentId !== undefined) {
    result = result.filter((record) => record.agentId === filter.agentId);
  }
  if (filter.runId !== undefined) {
    result = result.filter((record) => record.runId === filter.runId);
  }
  if (filter.traceId !== undefined) {
    result = result.filter((record) => record.traceId === filter.traceId);
  }
  if (filter.sessionId !== undefined) {
    result = result.filter((record) => record.sessionId === filter.sessionId);
  }
  if (filter.userId !== undefined) {
    result = result.filter((record) => record.userId === filter.userId);
  }
  if (filter.workspaceId !== undefined) {
    result = result.filter((record) => record.workspaceId === filter.workspaceId);
  }
  if (filter.source !== undefined) {
    result = result.filter((record) => record.source === filter.source);
  }
  if (filter.label !== undefined) {
    result = result.filter((record) => record.label === filter.label);
  }
  const sorted = sortedContextVersionRecords(result);
  const limit = "limit" in filter ? filter.limit : undefined;
  return lastN(sorted, limit);
}

export function filterContextVersionRepairPolicyApplications<T extends ContextVersionRepairPolicyApplication>(
  applications: readonly T[],
  filter: ContextVersionRepairPolicyApplicationFilter | Omit<ContextVersionRepairPolicyApplicationFilter, "limit"> = {}
): T[] {
  let result = [...applications];
  if (filter.policyId !== undefined) {
    result = result.filter((application) => application.policyId === filter.policyId);
  }
  if (filter.rehearsalId !== undefined) {
    result = result.filter((application) => application.rehearsalId === filter.rehearsalId);
  }
  if (filter.planId !== undefined) {
    result = result.filter((application) => application.planId === filter.planId);
  }
  if (filter.comparisonId !== undefined) {
    result = result.filter((application) => application.comparisonId === filter.comparisonId);
  }
  if (filter.before !== undefined) {
    result = result.filter((application) => application.before === filter.before);
  }
  if (filter.after !== undefined) {
    result = result.filter((application) => application.after === filter.after);
  }
  if (filter.status !== undefined) {
    result = result.filter((application) => application.status === filter.status);
  }
  if (filter.decision !== undefined) {
    result = result.filter((application) => application.decision === filter.decision);
  }
  if (filter.applied !== undefined) {
    result = result.filter((application) => application.applied === filter.applied);
  }
  if (filter.actorId !== undefined) {
    result = result.filter((application) => application.actorId === filter.actorId);
  }
  const sorted = sortedContextVersionRepairPolicyApplications(result);
  const limit = "limit" in filter ? filter.limit : undefined;
  return lastN(sorted, limit);
}

export function filterContextRepairPolicyRecords<T extends ContextRepairPolicyRecord>(
  records: readonly T[],
  filter?: ContextRepairPolicyRecordFilter | string
): T[] {
  const normalizedFilter = typeof filter === "string" ? { policyId: filter } : filter ?? {};
  let result = [...records];
  if (normalizedFilter.policyId !== undefined) {
    result = result.filter((record) => record.policyId === normalizedFilter.policyId);
  }
  if (normalizedFilter.applicationId !== undefined) {
    result = result.filter((record) => record.applicationId === normalizedFilter.applicationId);
  }
  if (normalizedFilter.status !== undefined) {
    result = result.filter((record) => record.status === normalizedFilter.status);
  }
  if (normalizedFilter.statuses !== undefined && normalizedFilter.statuses.length > 0) {
    result = result.filter((record) => normalizedFilter.statuses!.includes(record.status));
  }
  if (normalizedFilter.candidateContextRecordId !== undefined) {
    result = result.filter((record) => record.candidateContextRecordId === normalizedFilter.candidateContextRecordId);
  }
  if (normalizedFilter.rollbackContextRecordId !== undefined) {
    result = result.filter((record) => record.rollbackContextRecordId === normalizedFilter.rollbackContextRecordId);
  }
  if (normalizedFilter.releaseId !== undefined) {
    result = result.filter((record) => record.releaseId === normalizedFilter.releaseId);
  }
  if (normalizedFilter.ownerId !== undefined) {
    result = result.filter((record) => record.ownerId === normalizedFilter.ownerId);
  }
  if (normalizedFilter.reviewerId !== undefined) {
    result = result.filter((record) => record.reviewerId === normalizedFilter.reviewerId);
  }
  if (normalizedFilter.tag !== undefined) {
    result = result.filter((record) => record.tags.includes(normalizedFilter.tag!));
  }
  if (normalizedFilter.tags !== undefined && normalizedFilter.tags.length > 0) {
    result = result.filter((record) => normalizedFilter.tags!.every((tag) => record.tags.includes(tag)));
  }
  const sorted = sortedContextRepairPolicyRecords(result);
  return lastN(sorted, normalizedFilter.limit);
}

function sortedContextVersionRecords<T extends ContextVersionRecord>(records: readonly T[]): T[] {
  return [...records].sort((a, b) => {
    const byTime = a.capturedAt.localeCompare(b.capturedAt);
    return byTime === 0 ? a.id.localeCompare(b.id) : byTime;
  });
}

function sortedContextVersionRepairPolicyApplications<T extends ContextVersionRepairPolicyApplication>(applications: readonly T[]): T[] {
  return [...applications].sort((a, b) => {
    const byTime = a.generatedAt.localeCompare(b.generatedAt);
    return byTime === 0 ? a.id.localeCompare(b.id) : byTime;
  });
}

function sortedContextRepairPolicyRecords<T extends ContextRepairPolicyRecord>(records: readonly T[]): T[] {
  return [...records].sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt);
    // Content-derived IDs do not encode version order. Keep this a total tuple order even
    // across policies: mixing same-policy versions with unrelated ID comparisons is not transitive.
    return byTime || a.policyId.localeCompare(b.policyId) || a.version - b.version || a.id.localeCompare(b.id);
  });
}

function selectContextRepairPolicyRecord(
  records: readonly ContextRepairPolicyRecord[],
  filter?: ContextRepairPolicyRecordFilter | string
): ContextRepairPolicyRecord | undefined {
  return filterContextRepairPolicyRecords(records, filter).at(-1);
}

function latestContextRepairPolicyRecord(
  records: readonly ContextRepairPolicyRecord[],
  filter: ContextRepairPolicyRecordFilter
): ContextRepairPolicyRecord | undefined {
  return filterContextRepairPolicyRecords(records, filter).at(-1);
}

function memoryVersionRefToJson(ref: ContextPackVersion["refs"][number]): JsonObject {
  return cleanObject({
    id: ref.id,
    kind: ref.kind,
    fingerprint: ref.fingerprint,
    citation: ref.citation,
    version: ref.version,
    updatedAt: ref.updatedAt,
    metadata: ref.metadata
  });
}

function identityRepairCheck(input: {
  readonly kind: string;
  readonly label: string;
  readonly before: string | undefined;
  readonly after: string | undefined;
  readonly required: boolean;
}): ContextVersionRepairComparisonCheck {
  const same = input.before === input.after;
  const missingBoth = input.before === undefined && input.after === undefined;
  return cleanObject({
    kind: input.kind,
    status: same || missingBoth ? "passed" : input.required ? "failed" : "warning",
    label: input.label,
    summary: same || missingBoth
      ? `${input.label} is stable across the repair candidate.`
      : input.required
        ? `${input.label} changed across a repair that requires continuity.`
        : `${input.label} changed; review whether this is intentional.`,
    before: input.before,
    after: input.after,
    limit: input.required ? "same" : "review"
  }) as unknown as ContextVersionRepairComparisonCheck;
}

function contextVersionRepairComparisonCheckToJson(check: ContextVersionRepairComparisonCheck): JsonObject {
  return cleanObject({
    kind: check.kind,
    status: check.status,
    label: check.label,
    summary: check.summary,
    before: check.before,
    after: check.after,
    limit: check.limit,
    metadata: check.metadata
  });
}

function contextVersionRepairOptimizationActionToJson(action: ContextVersionRepairOptimizationAction): JsonObject {
  return cleanObject({
    id: action.id,
    kind: action.kind,
    priority: action.priority,
    status: action.status,
    summary: action.summary,
    rationale: action.rationale,
    evidenceRefs: [...action.evidenceRefs],
    suggestedCommands: [...action.suggestedCommands],
    metadata: action.metadata
  });
}

function contextVersionRepairRehearsalCheckToJson(check: ContextVersionRepairRehearsalCheck): JsonObject {
  return cleanObject({
    kind: check.kind,
    status: check.status,
    summary: check.summary,
    evidenceRefs: [...check.evidenceRefs],
    metadata: check.metadata
  });
}

function contextVersionRepairPolicyApplicationCheckToJson(check: ContextVersionRepairPolicyApplicationCheck): JsonObject {
  return cleanObject({
    kind: check.kind,
    status: check.status,
    summary: check.summary,
    evidenceRefs: [...check.evidenceRefs],
    metadata: check.metadata
  });
}

function contextRepairPolicyRollbackCheckToJson(check: ContextRepairPolicyRollbackCheck): JsonObject {
  return cleanObject({
    id: check.id,
    status: check.status,
    summary: check.summary,
    metadata: check.metadata
  });
}

function contextRepairPolicyRollbackCheck(
  id: string,
  passed: boolean,
  summary: string,
  metadata?: JsonObject
): ContextRepairPolicyRollbackCheck {
  return cleanObject({
    id,
    status: passed ? "passed" : "failed",
    summary,
    metadata
  }) as unknown as ContextRepairPolicyRollbackCheck;
}

function isReleaseReadyContextRepairPolicyStatus(status: ContextRepairPolicyRecordStatus): boolean {
  // `superseded` is a version that WAS promoted and was replaced; it stays a
  // legitimate rollback target. `retired` is a withdrawal and is not.
  return status === "accepted" || status === "promoted" || status === SUPERSEDED_POLICY_STATUS;
}

function normalizeContextRepairPolicyId(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : "context_repair_policy";
}

function contextRepairPolicyStoredRecord(value: ContextRepairPolicyStoredRecord, source: string): ContextRepairPolicyRecord {
  if (!isContextRepairPolicyRecord(value)) {
    throw new Error(`Invalid context repair policy record returned by ${source}`);
  }
  return contextRepairPolicyRecordToJson(value);
}

function normalizeContextRepairPolicyStoreKeyPrefix(value: string): string {
  const trimmed = value.trim().replace(/:+$/, "");
  return trimmed.length > 0 ? trimmed : "omega:context-repair-policy";
}

function contextRepairPolicyRecordKeyPrefix(keyPrefix: string): string {
  return `${keyPrefix}:record:`;
}

function contextRepairPolicyRecordKey(keyPrefix: string, id: string): string {
  return `${contextRepairPolicyRecordKeyPrefix(keyPrefix)}${id}`;
}

function contextRepairPolicyLockKey(keyPrefix: string, policyId: string): string {
  return `${keyPrefix}:lock:${policyId}`;
}

function contextRepairPolicyFingerprint(input: JsonObject): string {
  return stableFingerprint(input);
}

function repairComparisonOptionsFingerprint(options: ContextVersionRepairComparisonOptions): JsonObject {
  return cleanObject({
    maxEstimatedTokens: options.maxEstimatedTokens,
    maxOmitted: options.maxOmitted,
    requireSameAgent: options.requireSameAgent,
    requireSameWorkspace: options.requireSameWorkspace,
    requireSameSession: options.requireSameSession,
    minAddedRefs: options.minAddedRefs,
    maxRemovedRefs: options.maxRemovedRefs
  });
}

function numberStat(stats: JsonObject, key: string): number | undefined {
  const value = stats[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0).map((value) => value.trim()))];
}

function cloneJson<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as JsonObject;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(object[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function cleanObject<T extends Record<string, unknown>>(value: T): JsonObject {
  const result: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      result[key] = entry as JsonValue;
    }
  }
  return result;
}

function isContextVersionRecord(value: unknown): value is ContextVersionRecord {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.contextVersionId === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.source === "string" &&
    typeof value.capturedAt === "string" &&
    typeof value.agentId === "string" &&
    typeof value.agentName === "string" &&
    isJsonObject(value.version) &&
    isJsonObject(value.summary);
}

function isContextVersionRepairPolicyApplication(value: unknown): value is ContextVersionRepairPolicyApplication {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.rehearsalId === "string" &&
    typeof value.planId === "string" &&
    typeof value.comparisonId === "string" &&
    typeof value.before === "string" &&
    typeof value.after === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.policyId === "string" &&
    typeof value.status === "string" &&
    typeof value.decision === "string" &&
    typeof value.applied === "boolean" &&
    typeof value.dryRun === "boolean" &&
    typeof value.applyReady === "boolean" &&
    typeof value.candidateContextRecordId === "string" &&
    typeof value.rollbackContextRecordId === "string" &&
    Array.isArray(value.evidenceRefs) &&
    isJsonObject(value.policyPatch) &&
    Array.isArray(value.checks) &&
    typeof value.summary === "string";
}

function isContextRepairPolicyRecord(value: unknown): value is ContextRepairPolicyRecord {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.policyId === "string" &&
    typeof value.version === "number" &&
    typeof value.status === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.applicationId === "string" &&
    typeof value.rehearsalId === "string" &&
    typeof value.planId === "string" &&
    typeof value.comparisonId === "string" &&
    typeof value.before === "string" &&
    typeof value.after === "string" &&
    typeof value.candidateContextRecordId === "string" &&
    typeof value.rollbackContextRecordId === "string" &&
    typeof value.decision === "string" &&
    typeof value.applied === "boolean" &&
    typeof value.applyReady === "boolean" &&
    typeof value.dryRun === "boolean" &&
    Array.isArray(value.evidenceRefs) &&
    isJsonObject(value.policyPatch) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string";
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ENOENT";
}

// The own-property read (P-POLL B2, PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";

/** The agent's own memory namespace: one only Object.prototype holds selects no namespace's blocks (P-POLL PP-48, verify repair H1). */
function agentMemoryNamespace(request: ContextAssemblyRequest): string | undefined {
  const memory = ownField(request.agent, "memory");
  return memory === undefined || memory === null ? undefined : ownField(memory, "namespace");
}
// The read that never takes a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { restrictingField } from "./declared-field.js";

// ---------------------------------------------------------------------------
// Promoted context repair policies applied to runs (`contextRepairPolicies`)
// ---------------------------------------------------------------------------

/** The citation a context record carries when a promoted context repair policy shaped it. */
export interface ContextRepairPolicyCitation {
  /**
   * The promoted context repair policy that shaped this context (see `assembleRepairedContextPack`).
   * It is stored on the record and is part of its fingerprint. Absent for a context no policy shaped.
   */
  readonly repairPolicy?: ContextVersionRecordRepairPolicy;
}

/** Which promoted context repair policy shaped a run's context, as its context record cites it. */
export interface ContextVersionRecordRepairPolicy {
  /** The policy id (`ContextRepairPolicyRecord.policyId`). */
  readonly policyId: string;
  /** The promoted policy record whose patch was applied. */
  readonly policyRecordId: string;
  /** That record's version. */
  readonly version: number;
  /** The context record the patch prefers; its memory records and token budget were pinned. */
  readonly preferredContextRecordId: string;
  /**
   * Records the preferred context names that this run could not recall: deleted since, or withheld by
   * this run's identity, scope, TTL or quarantine.
   */
  readonly missingRefs: number;
}

/** The runtime option that applies promoted context repair policies to runs; `OmegaRuntimeOptions` extends it. */
export interface ContextRepairPolicyRuntimeOptions {
  /**
   * Context repair policy records (`planContextRepairPolicyPromotion` and a store's `save`, or the
   * `omega context` repair commands, which write the file a `FileContextRepairPolicyStore` reads). Before
   * each run assembles its context, the runtime resolves the promoted policy for the run's agent, org,
   * user and workspace (`resolveContextRepairPolicy`), looking its preferred context record up in
   * `contextVersions`. A policy shapes only runs of the org it was bound to at capture, and a policy
   * bound to a user only that user's runs unless an org admin opted it in for every user of the org
   * (`optInContextRepairPolicyAcrossUsers`); a policy with no binding is quarantined and shapes nothing.
   * When one applies, the run recalls exactly that record's memory records under its token budget
   * instead of searching memory (`assembleRepairedContextPack`): its `memory.recalled` event has
   * `mode: "repair_policy"`, and its context record (and so its `run.checkpointed` event) cites the
   * policy in `repairPolicy`. A store or registry that throws fails the run before its first model call,
   * as a `contextVersions` registry that cannot write does. When absent, no policy is consulted, unless
   * the run executes inside `runWithContextRepairPolicies` (what `omega serve` does for a project).
   */
  readonly contextRepairPolicies?: ContextRepairPolicyStore;
}

/** A promoted context repair policy matched to a run, with the context record its patch prefers. */
export interface ContextRepairPolicyResolution {
  /** The promoted policy record. */
  readonly policy: ContextRepairPolicyRecord;
  /** The context record its patch names as `preferredContextRecordId`. */
  readonly preferred: ContextVersionRecord;
}

/** What `resolveContextRepairPolicy` reads. */
export interface ContextRepairPolicyResolveInput {
  /** The policy records (`omega context repair-policy-*` writes them). */
  readonly store: Pick<ContextRepairPolicyStore, "list">;
  /** The context records the policies name (`omega context capture` and every run write them). */
  readonly contextVersions: Pick<ContextVersionRegistry, "get">;
  /** The agent of the run. */
  readonly agentId: string;
  /** The workspace of the run, when it has one. */
  readonly workspaceId?: string;
  /** The org of the run (`RunInput.orgId`); absent means the run has no org. */
  readonly orgId?: string;
  /** The user of the run (`RunInput.userId`), when it has one. */
  readonly userId?: string;
  /** Called with each promoted policy of this agent that is quarantined instead of applied and prefers a context record of the run's org (of no org, for a run with none). */
  readonly onNotice?: (notice: ContextRepairPolicyNotice) => void;
}

/**
 * The promoted context repair policy that shapes a run of `agentId`, or `undefined`. A record
 * qualifies when its status is `promoted`, its patch names a `preferredContextRecordId` (only an
 * apply-ready application sets one), that context record is in `contextVersions`, and it was captured
 * for this agent with no workspace or with the run's workspace. Its binding must then admit the run:
 * the same org (a policy bound to no org, only a run with no org; never another org) and, for a policy
 * bound to a user, the same user or a cross-user opt-in of the org's admin. A record with no binding,
 * or one whose binding does not match its preferred context record, is quarantined: it never applies,
 * and `onNotice` receives it on a run of that context record's org (a run with no org when the record has none), also when another record applies, and no other run does.
 * Of several, the most recently updated record wins, so a rollback that re-promotes an earlier version takes effect.
 */
export async function resolveContextRepairPolicy(input: ContextRepairPolicyResolveInput): Promise<ContextRepairPolicyResolution | undefined> {
  const promoted = (await input.store.list({ status: "promoted" }))
    .map((policy, index) => ({ policy, index }))
    .sort((left, right) => right.policy.updatedAt.localeCompare(left.policy.updatedAt) || right.index - left.index);
  let chosen: ContextRepairPolicyResolution | undefined; // the first record that admits the run; the walk goes on to notice each quarantined one of the run's org
  for (const { policy } of promoted) {
    const preferredId = policy.policyPatch["preferredContextRecordId"];
    if (typeof preferredId !== "string" || preferredId.length === 0) continue;
    const preferred = await input.contextVersions.get(preferredId);
    if (preferred === undefined || preferred.agentId !== input.agentId) continue;
    const preferredWorkspaceId = ownField(preferred, "workspaceId"); // own ids only (P-POLL B2), here and for the run below
    if (preferredWorkspaceId !== undefined && preferredWorkspaceId !== ownField(input, "workspaceId")) continue;
    const quarantine = contextRepairPolicyQuarantineReason(policy, preferred);
    if (quarantine !== undefined) {
      if ((ownField(preferred, "orgId") ?? null) === (ownField(input, "orgId") ?? null)) input.onNotice?.(contextRepairPolicyNotice(policy, quarantine)); // never another org's (own orgIds only, P-POLL B2)
      continue;
    }
    if (chosen === undefined && contextRepairPolicyAdmitsRun(policy, { orgId: ownField(input, "orgId"), userId: ownField(input, "userId") })) chosen = { policy, preferred };
  }
  return chosen;
}

/** A context pack and, when a policy shaped it, the citation its context record carries. */
export interface RepairedContextPack {
  readonly pack: ContextPack;
  readonly repairPolicy?: ContextVersionRecordRepairPolicy;
}

/**
 * Assembles the context of a run that a promoted context repair policy shapes. Instead of searching
 * memory, the run recalls exactly the memory records the preferred context record names, re-read by
 * id from `memory` in that record's order, under that record's token budget; the agent's shared
 * blocks are added as usual. Each record must pass the admission law this run's own recall applies
 * (scope, TTL, quarantine, kind and tenant identity): a record that law withholds, or one that is
 * gone, is left out and counted in `missingRefs`; search rank and `topK` do not apply. An agent whose
 * memory is off gets the pack `assembleContextPack` gives it and no citation.
 */
export async function assembleRepairedContextPack(
  request: ContextAssemblyRequest & { readonly repairPolicy: ContextRepairPolicyResolution }
): Promise<RepairedContextPack> {
  const memoryPolicy = request.agent.memory ?? { enabled: false, scopes: [] };
  if (!memoryPolicy.enabled || memoryPolicy.scopes.length === 0) {
    return { pack: await assembleContextPack(request) };
  }
  const { policy, preferred } = request.repairPolicy;
  const query = assemblyRecallText(request.options) ?? projectSemanticGoal(request.input.input);
  const startedAt = Date.now();
  const refIds = [...new Set(preferred.version.refs.filter((ref) => ref.kind === "record").map((ref) => ref.id))];
  const wanted = new Set(refIds);
  let recallError: string | undefined;
  let admitted: MemoryRecord[] = [];
  const recallStartedAt = new Date().toISOString();
  let recallEndedAt: string;
  try {
    // A failed scope must not let a sibling recall outlive the run. An async callback also
    // captures synchronous adapter failures without losing the already-started operations.
    const signal = ownField(request.input, "signal");
    const repairIdentity = {
      ...(ownField(request.input, "userId") !== undefined ? { ownerId: ownField(request.input, "userId")! } : {}),
      ...(ownField(request.input, "orgId") !== undefined ? { orgId: ownField(request.input, "orgId")! } : {}),
      ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}),
      agentId: request.agent.id,
      sessionId: request.context.sessionId
    };
    const findLiveRepair = (request.memory as unknown as Record<symbol, unknown>)[Symbol.for("omega.memory.findLive")];
    let listed: MemoryRecord[];
    if (typeof findLiveRepair === "function") {
      signal?.throwIfAborted();
      listed = await (findLiveRepair as (q: { readonly ids: readonly string[]; readonly identity: typeof repairIdentity }) => Promise<MemoryRecord[]>).call(
        request.memory,
        { ids: [...wanted], identity: repairIdentity }
      );
    } else if (typeof (request.memory as { readonly get?: unknown }).get === "function") {
      const getter = (request.memory as unknown as { get(id: string, opts?: { readonly identity?: typeof repairIdentity }): Promise<MemoryRecord | undefined> }).get;
      const fetched: MemoryRecord[] = [];
      for (const id of wanted) {
        signal?.throwIfAborted();
        const found = await getter.call(request.memory, id, { identity: repairIdentity });
        if (found !== undefined) fetched.push(found);
      }
      listed = fetched;
    } else {
      const settled = await Promise.allSettled(memoryPolicy.scopes.map(async (scope) => {
        signal?.throwIfAborted();
        // As the run: the store applies the run's tenant rule, and the admission below stays the second check.
        return request.memory.list(scope, { identity: repairIdentity });
      }));
      listed = settled.flatMap((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    }
    const kinds = request.options?.kinds !== undefined ? [...request.options.kinds] : memoryPolicy.kinds;
    admitted = admittedMemoryRecords(listed.filter((record) => wanted.has(record.id)), {
      text: query,
      scopes: [...memoryPolicy.scopes],
      ...(kinds !== undefined ? { kinds: [...kinds] } : {}),
      ...(ownField(request.input, "userId") !== undefined ? { ownerId: ownField(request.input, "userId")! } : {}), // the run's own ids (P-POLL B2)
      ...(ownField(request.input, "orgId") !== undefined ? { orgId: ownField(request.input, "orgId")! } : {}),
      ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}),
      agentId: request.agent.id,
      sessionId: request.context.sessionId
    });
  } catch (error) {
    recallError = error instanceof Error ? error.message : String(error);
  } finally {
    recallEndedAt = new Date().toISOString();
  }
  ownField(request.input, "signal")?.throwIfAborted();
  const byId = new Map(admitted.map((record) => [record.id, record])); const standing = await standingDirectivesForRequest(request, memoryPolicy.scopes, query);
  const pinned = refIds.flatMap((id) => {
    const record = byId.get(id);
    return record === undefined ? [] : [record];
  });
  const tokenBudget = preferred.version.tokenBudget === "unbounded" ? Number.POSITIVE_INFINITY : preferred.version.tokenBudget;
  const build = (blocks: ContextPackBlockEntry[]) => buildContextPack(pinned.map((record) => ({ record, score: 1, reason: `pinned by context repair policy ${policy.id}` })), {
    query,
    blocks,
    maxEntries: pinned.length,
    tokenBudget,
    ...(request.options?.strictBudget === undefined ? {} : { strictBudget: request.options.strictBudget }),
    ...(memoryAnswerArmOn(request) ? { answerFromRecalledEvidence: true } : {}),
    ...(sessionGroupedContextOn(request) ? { sessionGroupedContext: true } : {}), ...assemblyPackForms(request)
  });
  const finish = async (built: ContextPack) => withStandingDirectivesSection(standing, withUpdateWording(request, appendDeferredMemoryAnswerBasis(await withFactResolution(withRecordTimes(withAnswerAids(withDerivedNotes(withMemoryAnswerContract(built, request, recallError !== undefined), request), request), request), request), request)));
  const repairPolicy: ContextVersionRecordRepairPolicy = {
    policyId: policy.policyId,
    policyRecordId: policy.id,
    version: policy.version,
    preferredContextRecordId: preferred.id,
    missingRefs: refIds.length - pinned.length
  };
  const pack = await assembleWithPinnedBlocks(request, memoryPolicy.sharedBlockIds ?? [], build, finish, () => ({
    resultCount: pinned.length, scopes: [...memoryPolicy.scopes], latencyMs: Math.max(0, Date.now() - startedAt),
    mode: "repair_policy", recallStartedAt, recallEndedAt, ...(recallError !== undefined && { error: recallError }), repairPolicy
  }));
  return { pack, repairPolicy };
}

/** Where a run's promoted context repair policy is looked up (see `assembleRunContextPack`). */
export interface RunContextRepairPolicySource {
  /** The policy records; `undefined` consults the ones `runWithContextRepairPolicies` set, or none. */
  readonly store: Pick<ContextRepairPolicyStore, "list"> | undefined;
  /** The context records the policies name. */
  readonly contextVersions: Pick<ContextVersionRegistry, "get">;
}

/**
 * Assembles a run's context: shaped by the promoted context repair policy of its agent when `source`
 * (or the enclosing `runWithContextRepairPolicies`) has one that admits the run's org and user
 * (`resolveContextRepairPolicy`, `assembleRepairedContextPack`), and by `assembleContextPack`
 * otherwise. The recall detail (`request.onRecalled`) of a shaped context carries the policy's
 * citation in `repairPolicy`, and that of a run whose agent has a quarantined policy preferring a context record of the run's org
 * (of no org, for a run with none) carries one notice per such policy in `repairPolicyNotices`. A store or registry that throws rejects, so a run
 * with a policy store it cannot read fails before its first model call.
 */
export async function assembleRunContextPack(
  request: ContextAssemblyRequest,
  source: RunContextRepairPolicySource
): Promise<ContextPack> {
  const signal = ownField(request.input, "signal");
  signal?.throwIfAborted();
  const scoped = source.store === undefined ? contextRepairPolicyScope.getStore() : undefined;
  const store = source.store ?? scoped?.store;
  if (store === undefined) return assembleContextPack(request);
  const notices: ContextRepairPolicyNotice[] = [];
  // Policy and version lookups are read-only. Race each lookup, never the memory recall
  // that follows it: recall may persist bookkeeping and has no cancellation contract.
  const versions = scoped?.contextVersions ?? source.contextVersions;
  const readPolicy = <T>(read: () => Promise<T>): Promise<T> => {
    signal?.throwIfAborted();
    return promiseWithAbort(read(), signal, () => new Error("Runtime context repair policy lookup aborted."));
  };
  const resolution = await resolveContextRepairPolicy({
    store: { list: (filter) => readPolicy(() => store.list(filter)) },
    contextVersions: { get: (id) => readPolicy(() => versions.get(id)) },
    agentId: request.agent.id,
    ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}), // the run's own ids (P-POLL B2)
    ...(ownField(request.input, "orgId") !== undefined ? { orgId: ownField(request.input, "orgId")! } : {}),
    ...(ownField(request.input, "userId") !== undefined ? { userId: ownField(request.input, "userId")! } : {}),
    onNotice: (notice) => notices.push(notice)
  });
  signal?.throwIfAborted();
  const onRecalled = request.onRecalled;
  const noticed: ContextAssemblyRequest = notices.length === 0 || onRecalled === undefined
    ? request
    : { ...request, onRecalled: (detail) => onRecalled({ ...detail, repairPolicyNotices: notices }) };
  if (resolution === undefined) return assembleContextPack(noticed);
  return (await assembleRepairedContextPack({ ...noticed, repairPolicy: resolution })).pack;
}

// ---------------------------------------------------------------------------
// Tenancy of context repair policies: bound at capture, applied within one org
// ---------------------------------------------------------------------------

/** The org a context record was captured in; `ContextVersionRecord` extends it. */
export interface ContextVersionRecordTenant {
  /**
   * The org (tenant) of the run or capture, from `RuntimeContext.orgId`. It joins the record's
   * fingerprint only when set, so a record captured with no org keeps its id. A context repair policy
   * that prefers this record is bound to this org.
   */
  readonly orgId?: string;
}

/** Who a context repair policy may shape: fixed when it is bound to the capture it prefers. */
export interface ContextRepairPolicyBinding {
  /**
   * The org of that capture, or `null` when the capture had no org. The policy shapes only runs of
   * this org (`null`: only runs with no org). No opt-in widens it to another org.
   */
  readonly orgId: string | null;
  /**
   * The user of that capture, when it had one (a user-scoped capture). The policy then shapes only
   * that user's runs, unless an org admin opted it in for every user of the org.
   */
  readonly userId?: string;
  /** The context record it was bound from: the preferred context record of its patch. */
  readonly contextRecordId: string;
  /** When it was bound: the capture time of that context record. */
  readonly boundAt: string;
}

/**
 * The receipt of an org admin's decision that a user-bound context repair policy shapes the runs of
 * every user of its org (`allow: true`), or of withdrawing it (`allow: false`). It names one policy
 * record (one version); a later version needs its own.
 */
export interface ContextRepairPolicyCrossUserOptIn {
  /** The receipt id. */
  readonly id: string;
  /** `true`: every user of the policy's org; `false`: withdrawn, only the bound user again. */
  readonly allow: boolean;
  /** The policy record the decision is about. */
  readonly policyRecordId: string;
  /** That record's policy id. */
  readonly policyId: string;
  /** That record's version. */
  readonly version: number;
  /** The policy's org, `null` for a policy bound to no org. */
  readonly orgId: string | null;
  /** The user the policy is bound to. */
  readonly userId: string;
  /** Who decided. */
  readonly actorId: string;
  /** The authority they decided with. */
  readonly actorRole: "org_admin";
  /** The approval reference, when one was given. */
  readonly approvalId?: string;
  /** Why. */
  readonly reason?: string;
  /** When. */
  readonly at: string;
}

/** `ContextRepairPolicyCreateInput` extends it: the binding a promotion derived from its capture. */
export interface ContextRepairPolicyBindingInput {
  /** The org and user the policy is bound to (`bindContextRepairPolicy`). Without it the policy is quarantined. */
  readonly binding?: ContextRepairPolicyBinding;
}

/** `ContextRepairPolicyReviewInput` extends it. */
export interface ContextRepairPolicyCrossUserReviewInput {
  /** A cross-user opt-in receipt to record on the policy (`optInContextRepairPolicyAcrossUsers` writes it). */
  readonly crossUserOptIn?: ContextRepairPolicyCrossUserOptIn;
}

/** `ContextRepairPolicyPromotionInput` extends it. */
export interface ContextRepairPolicyCaptureInput {
  /**
   * The context record the application prefers (its `policyPatch.preferredContextRecordId`). The
   * promotion binds the policy to that capture's org and user; a capture that is not that record makes
   * the promotion not ready. Without it the saved policy has no binding and is quarantined.
   */
  readonly capture?: ContextVersionRecord;
}

/** `ContextRepairPolicyRecord` extends it. */
export interface ContextRepairPolicyRecordTenancy {
  /** The org and user the policy shapes runs of. Absent on a policy promoted before bindings: it is quarantined. */
  readonly binding?: ContextRepairPolicyBinding;
  /** The latest cross-user opt-in receipt, when an org admin made one. */
  readonly crossUserOptIn?: ContextRepairPolicyCrossUserOptIn;
}

/** Why a promoted policy is quarantined instead of applied. */
export type ContextRepairPolicyQuarantineReason = "unbound" | "binding_mismatch";

/** A promoted policy that no run applies, and the command that binds it again. */
export interface ContextRepairPolicyNotice {
  /** Always `"quarantined"`. */
  readonly kind: "quarantined";
  /** `"unbound"`: promoted before policies were bound; `"binding_mismatch"`: its binding is not its preferred context's. */
  readonly reason: ContextRepairPolicyQuarantineReason;
  /** The policy id. */
  readonly policyId: string;
  /** The quarantined policy record. */
  readonly policyRecordId: string;
  /** Its version. */
  readonly version: number;
  /** The application it was promoted from. */
  readonly applicationId: string;
  /** One sentence for an operator, ending with `repromoteCommand`. */
  readonly message: string;
  /** The `omega context repair-policy-promote` command that promotes the application again, bound to its capture. */
  readonly repromoteCommand: string;
}

/** `MemoryRecallDetail` extends it. */
export interface ContextRepairPolicyRecallNotices {
  /** One notice per quarantined promoted policy of the run's agent that prefers a context record of the run's org (of no org, for a run with none); absent when there is none. */
  readonly repairPolicyNotices?: readonly ContextRepairPolicyNotice[];
}

/**
 * The binding of a policy that prefers `capture`: the capture's org (`null` when it had none), its
 * user when it had one, its id, and its capture time.
 */
export function bindContextRepairPolicy(capture: ContextVersionRecord): ContextRepairPolicyBinding {
  return {
    orgId: ownField(capture, "orgId") ?? null, // the capture's own org and user (P-POLL B2)
    ...(ownField(capture, "userId") !== undefined ? { userId: ownField(capture, "userId")! } : {}),
    contextRecordId: capture.id,
    boundAt: capture.capturedAt
  };
}

/**
 * Why `policy` is quarantined, or `undefined` when its binding is sound: `"unbound"` without a
 * binding; `"binding_mismatch"` when `preferred` (its preferred context record) is given and the
 * binding names another record, org or user.
 */
export function contextRepairPolicyQuarantineReason(
  policy: ContextRepairPolicyRecord,
  preferred?: ContextVersionRecord
): ContextRepairPolicyQuarantineReason | undefined {
  const binding = ownField(policy, "binding"); // own fields only (P-POLL B2): an inherited binding or id is none
  if (binding === undefined || !isContextRepairPolicyBinding(binding)) return "unbound";
  if (preferred === undefined) return undefined;
  const same = binding.contextRecordId === preferred.id &&
    binding.orgId === (ownField(preferred, "orgId") ?? null) &&
    (ownField(binding, "userId") ?? null) === (ownField(preferred, "userId") ?? null);
  return same ? undefined : "binding_mismatch";
}

/**
 * True when a policy with a sound binding may shape a run of this org and user: the same org (no org
 * only for no org), and for a policy bound to a user the same user, or a standing cross-user opt-in
 * of its org's admin for this very record.
 */
export function contextRepairPolicyAdmitsRun(
  policy: ContextRepairPolicyRecord,
  run: { readonly orgId?: string | undefined; readonly userId?: string | undefined }
): boolean {
  const binding = ownField(policy, "binding"); // own fields only (P-POLL B2): an inherited binding, org or user admits no run
  if (binding === undefined || !isContextRepairPolicyBinding(binding)) return false;
  if (binding.orgId !== (ownField(run, "orgId") ?? null)) return false;
  const boundUserId = ownField(binding, "userId");
  if (boundUserId === undefined || boundUserId === ownField(run, "userId")) return true;
  const optIn = policy.crossUserOptIn;
  return optIn !== undefined && optIn.allow === true && optIn.actorRole === "org_admin" &&
    optIn.policyRecordId === policy.id && optIn.orgId === binding.orgId && optIn.userId === boundUserId;
}

/** Store and file flags a notice's command names (the CLI passes the ones that differ from its defaults). */
export interface ContextRepairPolicyCommandPaths {
  readonly contextStore?: string;
  readonly applicationStore?: string;
  readonly policyStore?: string;
}

/**
 * The command that promotes `policy`'s application again, so the new record is bound to the org and
 * user of the context it prefers: `omega context repair-policy-promote <applicationId> --status
 * promoted --policy-id <policyId>`, with the store flags in `paths`.
 */
export function contextRepairPolicyRepromoteCommand(policy: ContextRepairPolicyRecord, paths: ContextRepairPolicyCommandPaths = {}): string {
  return [
    "omega context repair-policy-promote", policy.applicationId, "--status promoted", `--policy-id ${policy.policyId}`,
    ...(paths.contextStore !== undefined ? [`--store ${paths.contextStore}`] : []),
    ...(paths.applicationStore !== undefined ? [`--application-store ${paths.applicationStore}`] : []),
    ...(paths.policyStore !== undefined ? [`--policy-store ${paths.policyStore}`] : [])
  ].join(" ");
}

/** The notice for a quarantined `policy` (see `contextRepairPolicyQuarantineReason`). */
export function contextRepairPolicyNotice(
  policy: ContextRepairPolicyRecord,
  reason: ContextRepairPolicyQuarantineReason,
  paths: ContextRepairPolicyCommandPaths = {}
): ContextRepairPolicyNotice {
  const repromoteCommand = contextRepairPolicyRepromoteCommand(policy, paths);
  const why = reason === "unbound"
    ? "it was promoted before context repair policies were bound to the org and user of their capture"
    : "its binding does not match the context record it prefers";
  return {
    kind: "quarantined",
    reason,
    policyId: policy.policyId,
    policyRecordId: policy.id,
    version: policy.version,
    applicationId: policy.applicationId,
    message: `Context repair policy ${policy.policyId} v${String(policy.version)} (${policy.id}) is quarantined: ${why}, so no run applies it. Re-promote it: ${repromoteCommand}`,
    repromoteCommand
  };
}

/** What `optInContextRepairPolicyAcrossUsers` needs: an org admin's explicit, approved decision. */
export interface ContextRepairPolicyCrossUserOptInInput {
  /** The user-bound policy record. */
  readonly policyRecordId: string;
  /** `false` withdraws a standing opt-in. @default true */
  readonly allow?: boolean;
  /** Who decides. */
  readonly actorId: string;
  /** Their authority; only `"org_admin"` is accepted. */
  readonly actorRole: string;
  /** The org they administer; it must be the policy's org (`null` for a policy bound to no org). */
  readonly orgId: string | null;
  /** The explicit approval; anything but `true` is refused. */
  readonly approved: boolean;
  /** An approval reference, recorded on the receipt. */
  readonly approvalId?: string;
  /** Why, recorded on the receipt. */
  readonly reason?: string;
  /** The receipt time. @default now */
  readonly at?: string;
}

/**
 * Records an org admin's same-org cross-user opt-in for a user-bound policy record, or withdraws it, through
 * a store review (the status stays; file stores decide it under their lock), and returns the receipt (who, when, which policy record) the record now carries in `crossUserOptIn`.
 * Refused, with nothing written, unless `approved` is `true`, `actorId` is set, `actorRole` is `"org_admin"`, the record exists, has a
 * binding to a user, and `orgId` is its org: an opt-in never reaches another org. A binding that does not match the preferred context stays quarantined at run time.
 * The `org_admin` role is the caller's claim, and an embedder must authenticate it before calling (the hosted product takes the role from the authenticated session).
 */
export async function optInContextRepairPolicyAcrossUsers(
  store: Pick<ContextRepairPolicyStore, "get" | "review">,
  input: ContextRepairPolicyCrossUserOptInInput
): Promise<{ readonly record: ContextRepairPolicyRecord; readonly receipt: ContextRepairPolicyCrossUserOptIn }> {
  if (input.approved !== true) throw new Error("A cross-user opt-in needs an explicit approval (approved: true, --approved).");
  if (typeof input.actorId !== "string" || input.actorId.trim().length === 0) throw new Error("A cross-user opt-in needs the deciding org admin (actorId, --actor).");
  if (input.actorRole !== "org_admin") throw new Error(`A cross-user opt-in is an org admin's decision; actor role ${JSON.stringify(input.actorRole)} is not org_admin.`);
  const record = await store.get(input.policyRecordId);
  if (record === undefined) throw new Error(`Context repair policy record not found: ${input.policyRecordId}`);
  const decide = (current: ContextRepairPolicyRecord) => {
    const binding = ownField(current, "binding"); // own fields only (P-POLL B2): an inherited binding or user is none
    if (contextRepairPolicyQuarantineReason(current) !== undefined || binding === undefined) {
      throw new Error(`Context repair policy record ${current.id} is quarantined (no binding); re-promote it before opting it in: ${contextRepairPolicyRepromoteCommand(current)}`);
    }
    const boundUserId = ownField(binding, "userId");
    if (boundUserId === undefined) throw new Error(`Context repair policy record ${current.id} is not bound to a user; it already shapes every user's runs in its org.`);
    if (input.orgId !== binding.orgId) {
      throw new Error(`A cross-user opt-in stays within the policy's org: record ${current.id} is bound to ${binding.orgId === null ? "no org" : `org ${binding.orgId}`}, not ${input.orgId === null ? "no org" : `org ${input.orgId}`}.`);
    }
    const at = input.at ?? nowIso();
    const allow = input.allow ?? true;
    const receiptBody = cleanObject({
      allow,
      policyRecordId: current.id,
      policyId: current.policyId,
      version: current.version,
      orgId: binding.orgId,
      userId: boundUserId,
      actorId: input.actorId.trim(),
      actorRole: "org_admin",
      approvalId: input.approvalId,
      reason: input.reason,
      at
    });
    const receipt = { id: `ctxpolicyoptin_${stableFingerprint(receiptBody).slice(0, 20)}`, ...receiptBody } as unknown as ContextRepairPolicyCrossUserOptIn;
    return {
      status: current.status,
      reviewerId: receipt.actorId,
      crossUserOptIn: receipt,
      metadata: { crossUserOptInReceiptId: receipt.id }
    };
  };
  // Discover the optional locked-review capability across independently loaded module copies.
  const currentStore = store as typeof store & Partial<Pick<FileContextRepairPolicyStore, "reviewCurrent">>;
  if (typeof currentStore.reviewCurrent === "function") {
    const reviewed = await currentStore.reviewCurrent(record.id, decide);
    return { record: reviewed, receipt: reviewed.crossUserOptIn! };
  }
  const review = decide(record);
  const reviewed = await store.review(record.id, review);
  return { record: reviewed, receipt: review.crossUserOptIn };
}

/** The receipt `retireContextRepairPolicy` writes. */
export interface ContextRepairPolicyRetireReceipt {
  /** The receipt id. */
  readonly id: string;
  /** The retired policy record. */
  readonly policyRecordId: string;
  /** Its policy id. */
  readonly policyId: string;
  /** Its version. */
  readonly version: number;
  /** Its status before it was retired. */
  readonly previousStatus: ContextRepairPolicyRecordStatus;
  /** Who retired it. */
  readonly actorId: string;
  /** Why. */
  readonly reason?: string;
  /** When. */
  readonly at: string;
}

/** What `retireContextRepairPolicy` needs. */
export interface ContextRepairPolicyRetireInput {
  /** The policy record to retire. */
  readonly policyRecordId: string;
  /** Who retires it; required. */
  readonly actorId: string;
  /** Why, recorded on the receipt and as the record's review notes. */
  readonly reason?: string;
  /** The receipt time. @default now */
  readonly at?: string;
}

/**
 * Retires one context repair policy record through `store.retire`, with the actor as its reviewer and
 * the receipt (who, when, which record, its prior status) under `metadata.retireReceipt`, and returns
 * both. Runs stop applying it from the next one, also in a process that already holds the store (a file
 * store reads its file again when it changed); with no promoted policy of the agent left, they search memory
 * again and get the baseline context. Refused, with nothing written, without an actor, an unknown or retired record.
 */
export async function retireContextRepairPolicy(
  store: Pick<ContextRepairPolicyStore, "get" | "retire">,
  input: ContextRepairPolicyRetireInput
): Promise<{ readonly record: ContextRepairPolicyRecord; readonly receipt: ContextRepairPolicyRetireReceipt }> {
  if (typeof input.actorId !== "string" || input.actorId.trim().length === 0) throw new Error("Retiring a context repair policy needs the actor (actorId, --actor).");
  const current = await store.get(input.policyRecordId);
  if (current === undefined) throw new Error(`Context repair policy record not found: ${input.policyRecordId}`);
  if (current.status === "retired") throw new Error(`Context repair policy record ${current.id} is already retired.`);
  const body = cleanObject({
    policyRecordId: current.id,
    policyId: current.policyId,
    version: current.version,
    previousStatus: current.status,
    actorId: input.actorId.trim(),
    reason: input.reason,
    at: input.at ?? nowIso()
  });
  const receipt = { id: `ctxpolicyretire_${stableFingerprint(body).slice(0, 20)}`, ...body } as unknown as ContextRepairPolicyRetireReceipt;
  const record = await store.retire(current.id, {
    reviewerId: receipt.actorId,
    reviewNotes: input.reason ?? `Retired by ${receipt.actorId}.`,
    metadata: { retireReceipt: receipt as unknown as JsonObject }
  });
  return { record, receipt };
}

/** Where the runs inside `runWithContextRepairPolicies` look their promoted policies up. */
export interface ContextRepairPolicyScope {
  /** The policy records. */
  readonly store: Pick<ContextRepairPolicyStore, "list">;
  /** The context records the policies prefer; absent: the runtime's own `contextVersions`. */
  readonly contextVersions?: Pick<ContextVersionRegistry, "get">;
}

// The shared scope lives in context-repair-policy-scope.ts so the default registry can protect
// the preferred records of scoped policies as well as the runtime's explicitly configured policies.

/**
 * Runs `run` so that every run it starts on a runtime with no `contextRepairPolicies` of its own
 * consults `scope`'s promoted policies, with the same tenancy rules. `omega serve
 * --context-repair-policy-record-store` runs each attempt of a project this way.
 */
export function runWithContextRepairPolicies<T>(scope: ContextRepairPolicyScope, run: () => T): T {
  return contextRepairPolicyScope.run(scope, run);
}

function contextRepairPolicyCaptureReasons(input: ContextRepairPolicyPromotionInput): string[] {
  if (input.capture === undefined) return [];
  const patch = input.application.policyPatch;
  const preferredId = typeof patch["preferredContextRecordId"] === "string" ? patch["preferredContextRecordId"] : input.application.candidateContextRecordId;
  return input.capture.id === preferredId ? [] : [`the capture ${input.capture.id} is not the context record the application prefers (${preferredId})`];
}

function contextRepairPolicyBindingFromCapture(input: ContextRepairPolicyPromotionInput): ContextRepairPolicyBinding | undefined {
  return input.capture === undefined ? undefined : bindContextRepairPolicy(input.capture);
}

function contextRepairPolicyBindingInputFromCapture(input: ContextRepairPolicyPromotionInput): { readonly binding?: ContextRepairPolicyBinding } {
  const binding = contextRepairPolicyBindingFromCapture(input);
  return binding === undefined ? {} : { binding };
}

/** The tenant a record's version numbers and single promoted version are kept per; `undefined` for an unbound record. */
function contextRepairPolicyTenantKey(binding: ContextRepairPolicyBinding | undefined): string | undefined {
  return binding === undefined ? undefined : JSON.stringify([binding.orgId, ownField(binding, "userId") ?? null]);
}

function sameContextRepairPolicyTenantScope(candidate: ContextRepairPolicyRecord, policyId: string, binding: ContextRepairPolicyBinding | undefined): boolean {
  return candidate.policyId === policyId && contextRepairPolicyTenantKey(ownField(candidate, "binding")) === contextRepairPolicyTenantKey(binding);
}

/**
 * The records a promoted write supersedes: the same policy id and tenant, plus an unbound (quarantined)
 * record of the same application that a bound promotion replaces. Another org's or user's version of
 * the same policy id is never touched.
 */
function supersedesContextRepairPolicy(candidate: ContextRepairPolicyRecord, record: ContextRepairPolicyRecord): boolean {
  const binding = ownField(record, "binding"); // own bindings only (P-POLL B2)
  if (sameContextRepairPolicyTenantScope(candidate, record.policyId, binding)) return true;
  return candidate.policyId === record.policyId && ownField(candidate, "binding") === undefined && binding !== undefined &&
    candidate.applicationId === record.applicationId;
}

function contextRepairPolicyTenancyJson(record: ContextRepairPolicyRecord): JsonObject {
  const binding = ownField(record, "binding"); // the record's own binding (P-POLL B2)
  return cleanObject({
    binding: binding !== undefined ? { ...binding } as unknown as JsonObject : undefined,
    crossUserOptIn: record.crossUserOptIn !== undefined ? { ...record.crossUserOptIn } as unknown as JsonObject : undefined
  });
}

function contextRepairPolicyQuarantineLine(record: ContextRepairPolicyRecord): string | undefined {
  return contextRepairPolicyQuarantineReason(record) === undefined ? undefined : contextRepairPolicyNotice(record, "unbound").message;
}

function isContextRepairPolicyBinding(value: unknown): value is ContextRepairPolicyBinding {
  return isJsonObject(value) &&
    (typeof ownField(value, "orgId") === "string" || ownField(value, "orgId") === null) && // own ids only (P-POLL B2)
    (ownField(value, "userId") === undefined || typeof ownField(value, "userId") === "string") &&
    typeof value.contextRecordId === "string" &&
    typeof value.boundAt === "string";
}

/** True when two policy records are bound to the same org and user (or are both unbound): a rollback stays within them. */
function sameContextRepairPolicyTenant(left: ContextRepairPolicyRecord, right: ContextRepairPolicyRecord): boolean {
  return contextRepairPolicyTenantKey(ownField(left, "binding")) === contextRepairPolicyTenantKey(ownField(right, "binding")); // own bindings only (P-POLL B2)
}

/** ` (org <id>, user <id>)`, ` (no org)` or `` for an unbound record: the tenant a rollback check names. */
function contextRepairPolicyTenantLabel(record: ContextRepairPolicyRecord): string {
  const binding = ownField(record, "binding"), userId = binding === undefined ? undefined : ownField(binding, "userId"); // own fields only (P-POLL B2)
  if (binding === undefined) return "";
  return ` (${binding.orgId === null ? "no org" : `org ${binding.orgId}`}${userId !== undefined ? `, user ${userId}` : ""})`;
}

/**
 * A file store's JSON, read again only when the file changed: `undefined` when its signature (device,
 * inode, size, modification and change times) is still `previous`; otherwise the parsed file (`raw`
 * `undefined` for a missing file) and the signature taken before the read, so a write that lands during
 * the read is read on the next call. A file changed less than `CONTEXT_STORE_RACY_MS` before the read gets
 * no signature, so it is read again next time: a second write in the same timestamp tick, with the same
 * size and a reused inode, cannot pass for "unchanged". Synchronous, like the stores' writes
 * (`writeJsonAtomicSync`), so one store's read never lands between its own change and write. A long-lived
 * holder (the worker of `omega serve`, an `omega chat` session, `omega worker --watch`) thereby applies what
 * another instance or process saved (a retire, a rollback, a withdrawn opt-in, a promotion) from its next
 * call, and does not write back the copy it read first.
 */
function readContextStoreFileIfChanged(filePath: string, previous: string | undefined): { readonly signature: string | undefined; readonly raw: unknown } | undefined {
  const stat = contextStoreFileStat(filePath);
  if (previous !== undefined && stat.signature === previous) return undefined;
  const signature = stat.changedAtMs !== undefined && !(Date.now() - stat.changedAtMs >= CONTEXT_STORE_RACY_MS) ? undefined : stat.signature;
  if (stat.signature === "missing") return { signature, raw: undefined };
  try {
    return { signature, raw: JSON.parse(readFileSync(filePath, "utf8")) as unknown };
  } catch (error) {
    if (isMissingFileError(error)) return { signature: undefined, raw: undefined };
    throw error;
  }
}

/** How recently changed a file store's file may be for its signature to be trusted (coarse file-system clocks). */
const CONTEXT_STORE_RACY_MS = 2_000;

function contextStoreFileStat(filePath: string): { readonly signature: string; readonly changedAtMs?: number } {
  try {
    const info = statSync(filePath, { bigint: true });
    return {
      signature: `${String(info.dev)}:${String(info.ino)}:${String(info.size)}:${String(info.mtimeNs)}:${String(info.ctimeNs)}`,
      changedAtMs: Math.max(Number(info.mtimeMs), Number(info.ctimeMs))
    };
  } catch (error) {
    if (isMissingFileError(error)) return { signature: "missing" };
    throw error;
  }
}

// Lead ruling 192 (PPOLL-DECLARED): the shared-block filter (cleanMemoryBlockFilter) and the fence's block side read by rule R
// (declared-field.ts restrictingField): an owner or workspace only a Proxy's get trap answers is refused, never read as
// absent, which would hand another user's owned block to a run that names no user. The run's side reads by ownField.
/** A shared block's owner or workspace, as the fence reads it, by rule R. */
function blockScopeField(block: MemoryBlock, key: "ownerId" | "workspaceId"): string | undefined { return restrictingField(block, key, "A shared memory block"); }
/** A field of the shared-block filter (ids, scope, agent, owner, workspace, namespace), by rule R. */
function filterField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined { return restrictingField(value, key, "The memory block filter"); }

/** An own DATA value, or undefined: an accessor is never invoked and inherited values are never read. */
function ownDataValue(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/** An own DATA boolean, or undefined: an accessor is never invoked and inherited values are never read. */
function ownDataBoolean(value: unknown, key: string): boolean | undefined {
  const data = ownDataValue(value, key);
  return typeof data === "boolean" ? data : undefined;
}

/** Only widen for a known effective budget. If the override requires a dynamic read, leave the
 * ordinary path to resolve it at pack time; never substitute a possibly larger policy default. */
function budgetFirstTokenBudget(options: ContextAssemblyOptions | undefined, policy: NonNullable<AgentSpec["memory"]>): number | undefined {
  let budget: unknown;
  if (options !== undefined) {
    const override = Object.getOwnPropertyDescriptor(options, "tokenBudget");
    if (override !== undefined) {
      if (!Object.hasOwn(override, "value")) return undefined;
      budget = override.value;
    } else if ("tokenBudget" in options) return undefined;
  }
  budget ??= ownDataValue(policy, "contextBudget");
  return typeof budget === "number" && Number.isFinite(budget) ? budget : undefined;
}

type AgentRetrievalPolicy = NonNullable<NonNullable<AgentSpec["memory"]>["retrieval"]>;

/** Without an answer override, search used to receive the policy itself, not its spread. */
function withoutBudgetFirstRecall(policy: AgentRetrievalPolicy | undefined): AgentRetrievalPolicy | undefined {
  const stripped = assemblyOnlyKeysWhere((flags) => flags.stripFirst === true);
  if (policy === undefined || !stripped.some((key) => Object.hasOwn(policy, key))) return policy;
  const descriptors = Object.getOwnPropertyDescriptors(policy);
  for (const key of stripped) Reflect.deleteProperty(descriptors, key);
  const prototype: object | null = Object.getPrototypeOf(policy);
  const copy: AgentRetrievalPolicy = Object.create(prototype, descriptors);
  // With no accessor to defer (every own descriptor is data, and no prototype below Object.prototype
  // declares one), pass a plain data copy: same prototype, key order, enumerability and flags, so
  // the query stays structured-cloneable and proxy-free, as the original object was before budget-first.
  const data = (target: object): boolean => Reflect.ownKeys(target).every((key) =>
    Object.hasOwn(Object.getOwnPropertyDescriptor(target, key)!, "value"));
  let accessorFree = Reflect.ownKeys(descriptors).every((key) => Object.hasOwn(Reflect.get(descriptors, key) as PropertyDescriptor, "value"));
  for (let p = prototype; accessorFree && p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) accessorFree = data(p);
  if (accessorFree) {
    if (!Object.isExtensible(policy)) Object.preventExtensions(copy);
    return copy;
  }
  // Preserve descriptors (including nonconfigurable accessors) and defer ordinary reads to search.
  // A getter on the policy or its prototype may use the original receiver, e.g. as a WeakMap key.
  return new Proxy(copy, { get: (target, key) => Reflect.get(target, key, policy) });
}

/** Without an override, pass the original search policy unless an assembly-only key needs masking. */
function recallRetrievalPolicy(policy: AgentRetrievalPolicy | undefined): AgentRetrievalPolicy | undefined {
  if (policy === undefined) return undefined;
  const masked = assemblyOnlyKeysWhere((flags) => flags.maskFromQuery === "key" || flags.maskFromQuery === "value");
  const strict = Object.getOwnPropertyDescriptor(policy, "strictAnswerSupport");
  // reasonOverMemories and the other "key" rows are checked by key only (an accessor is never invoked) and always dropped.
  const reason = assemblyOnlyKeysWhere((flags) => flags.maskFromQuery === "key").some((key) => Object.hasOwn(policy, key));
  if (strict === undefined && !reason) return policy;
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(policy);
  for (const key of masked) delete descriptors[key];
  const exotic = (): boolean => {
    const prototype: unknown = Object.getPrototypeOf(policy);
    return prototype !== Object.prototype && prototype !== null;
  };
  // Strict support absent or own false must be key-for-key identical to omitted; so must reasonOverMemories.
  // An exotic policy with reasonOverMemories cannot pass through unchanged: it takes the view below.
  if ((strict === undefined || (Object.hasOwn(strict, "value") && strict.value === false)) && !(reason && exotic())) {
    // The copy below is for plain policies (prototype Object.prototype or null). An exotic
    // instance (a class instance, or any other prototype) may keep private fields or internal
    // slots that a re-hosted copy lacks, so its brand-checked getters would throw where omitted
    // works. Pass such a policy through unchanged instead, accepting that recall then sees the
    // own strictAnswerSupport key.
    if (exotic()) return policy;
    // Own false must be key-for-key identical to omitted. Copy descriptors (no getter is
    // invoked) onto a plain object with the same prototype. An accessor keeps running with
    // the copy as receiver, so a getter that mutates this.mode stays coherent with the
    // scorer, and the query stays structured-cloneable (no Proxy).
    const copy: AgentRetrievalPolicy = Object.create(Object.getPrototypeOf(policy) as object | null, descriptors);
    // Descriptors carry writable/configurable; mirror a frozen/sealed policy's extensibility too.
    if (!Object.isExtensible(policy)) Object.preventExtensions(copy);
    return copy;
  }
  // Bind unrelated own accessors lazily; an ordinary policy remains an ordinary,
  // structured-cloneable query (the strict flag itself is never read).
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = Object.getOwnPropertyDescriptor(policy, key)!;
    if (Object.hasOwn(descriptor, "get") && descriptor.get !== undefined) {
      Object.defineProperty(descriptors, key, { value: { ...descriptor, get: () => Reflect.get(policy, key) } });
    }
  }
  const proto: object | null = Object.getPrototypeOf(policy);
  const view: AgentRetrievalPolicy = Object.create(proto, descriptors);
  // An inherited getter must still see the original receiver. In this case a view
  // cannot add own wrappers without changing what Object.hasOwn reports to search.
  const inheritedGetter = (p: object): boolean => Reflect.ownKeys(p).some(key =>
    !Object.hasOwn(view, key) && Object.hasOwn(Object.getOwnPropertyDescriptor(p, key)!, "get"));
  let needsView = proto !== null && assemblyOnlyKeysWhere((flags) => flags.probeInherited === true).some((key) => key in proto);
  for (let p = proto; !needsView && p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) needsView = inheritedGetter(p);
  if (!needsView) return view;
  return new Proxy(view, {
    get(target, key) {
      if (typeof key === "string" && masked.includes(key)) return undefined;
      if (key === "answerFromRecalledEvidence") {
        const answer = Object.getOwnPropertyDescriptor(target, key);
        return answer !== undefined && Object.hasOwn(answer, "value") ? answer.value : undefined;
      }
      // Read only when search asks, on the original instance (including inherited getters).
      return Reflect.get(policy, key);
    }
  });
}

/** How one assembly-only retrieval key is treated at each site that used to hand-list it. Every flag defaults to false. */
export interface AssemblyOnlyKeyFlags {
  /** Read by assembly or the answer contract, never a ranking knob of its own (`assemblyOnlyRetrieval`, the copy skip). */
  readonly assemblyOnly?: boolean;
  /** Never copied into a store query by `withAnswerFlag`. */
  readonly skipInCopy?: boolean;
  /** Dropped from the policy a store query sees (`recallRetrievalPolicy`): "key" by presence alone, "value" only when it is not an own data false. */
  readonly maskFromQuery?: false | "key" | "value";
  /** An inherited declaration of the key forces `recallRetrievalPolicy` to answer through a view. */
  readonly probeInherited?: boolean;
  /** Dropped first, in every path, by `withoutBudgetFirstRecall`. */
  readonly stripFirst?: boolean;
}

/**
 * The one table for the assembly-only retrieval keys. The sites differ on purpose: budgetFirstRecall is stripped first and never
 * masked or probed; answerFromRecalledEvidence is probed but handled by its own branch; strictAnswerSupport is masked by value.
 * A slice that adds an answer-side key adds one row here and no site changes.
 */
export const ASSEMBLY_ONLY_KEYS: Record<string, AssemblyOnlyKeyFlags> = {
  budgetFirstRecall: { assemblyOnly: true, skipInCopy: true, stripFirst: true },
  answerFromRecalledEvidence: { assemblyOnly: true, skipInCopy: true, probeInherited: true },
  strictAnswerSupport: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "value", probeInherited: true },
  reasonOverMemories: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true },
  preferenceAnswerContract: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true },
  derivedNotes: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true },
  jointAnswerSupport: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true },
  preferenceProfile: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true },
  sessionGroupedContext: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, recordTimes: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolve: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveAuto: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveCompressionThreshold: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveExtractor: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveCandidateLimit: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveMaxHops: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveTimeoutMs: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveMode: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, factResolveVerifyBridge: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, onFactResolveDiagnostics: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, reasoningMode: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, sessionDigestReflector: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, sessionDigestMode: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, reconstructive: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }, observationalMemory: { assemblyOnly: true, skipInCopy: true, maskFromQuery: "key", probeInherited: true }
};

/** The table rows a site selects, read at call time. */
function assemblyOnlyKeysWhere(pick: (flags: AssemblyOnlyKeyFlags) => boolean): string[] {
  return Object.entries(ASSEMBLY_ONLY_KEYS).filter(([, flags]) => pick(flags)).map(([key]) => key);
}
const isAssemblyOnlyKey = (key: PropertyKey): boolean => typeof key === "string" && Object.hasOwn(ASSEMBLY_ONLY_KEYS, key) && ASSEMBLY_ONLY_KEYS[key]!.assemblyOnly === true;

/** A nonempty plain policy whose own keys are all assembly-only. Checks keys only, never invokes an accessor. */
function assemblyOnlyRetrieval(policy: AgentRetrievalPolicy | undefined): boolean {
  if (policy === null || typeof policy !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(policy);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(policy);
  return keys.length > 0 && keys.every(key => isAssemblyOnlyKey(key) || key === "sessionSummaries" || isProfileLayerKey(key));
}

/** Read retrieval by own data descriptor: inherited values and getters both mean no override. */
function ownDataRetrieval(source: Pick<MemoryQuery, "retrieval"> | undefined): AgentRetrievalPolicy | undefined {
  const descriptor = source === undefined ? undefined : Object.getOwnPropertyDescriptor(source, "retrieval");
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/**
 * The agent's retrieval policy with the assembly's own-data answer flag: a copy of the policy's own enumerable
 * values that never reads its answerFromRecalledEvidence, omits the assembly-only strictAnswerSupport, budgetFirstRecall and reasonOverMemories, and forwards
 * replyQueryGate/gistBlend only from data descriptors (never evaluating or deferring their accessors), then the
 * validated answer override. Neither opt-in accessor is invoked.
 */
function withAnswerFlag(policy: AgentRetrievalPolicy | undefined, flag: boolean, deferAccessors = false): AgentRetrievalPolicy {
  const copy: Record<PropertyKey, unknown> = {};
  const put = (key: PropertyKey, value: unknown): void => {
    Object.defineProperty(copy, key, { value, enumerable: true, writable: true, configurable: true });
  };
  const skipped = assemblyOnlyKeysWhere((flags) => flags.skipInCopy === true);
  if (policy !== undefined) {
    // As next's spread: own keys in order, each key's current enumerability checked just before its read.
    for (const key of Reflect.ownKeys(policy)) {
      // Budget-first, strict support, reasonOverMemories and derivedNotes are consumed by assembly, not ranking knobs. Never copy them into a store query.
      if (typeof key === "string" && skipped.includes(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(policy, key);
      if (key === "selectionNoPad" || key === "sessionSummaries") {
        if (descriptor !== undefined && Object.hasOwn(descriptor, "value")) put(key, descriptor.value);
        continue;
      }
      if (descriptor?.enumerable !== true) continue;
      if (key === "replyQueryGate" || key === "gistBlend" || key === "ingestSeqTieBreak" || key === "ingestSeqRecency") {
        if (Object.hasOwn(descriptor, "value")) put(key, descriptor.value);
        continue;
      }
      if (deferAccessors && !Object.hasOwn(descriptor, "value")) {
        // Sanitizing an OFF flag must not eagerly read unrelated getters outside recall's try/catch.
        // Preserve the original receiver if a store later elects to read the accessor.
        Object.defineProperty(copy, key, { enumerable: true, configurable: true, get: () => Reflect.get(policy, key) });
      } else put(key, (policy as unknown as Record<PropertyKey, unknown>)[key]);
    }
  }
  put("answerFromRecalledEvidence", flag);
  return copy as unknown as AgentRetrievalPolicy;
}

/** A run's `currentDate` is neither a calendar day nor an ISO 8601 timestamp. The message does not carry the value. */
export class InvalidRunCurrentDateError extends TypeError {
  readonly code = "invalid_run_current_date";
  constructor() {
    super("RunInput.currentDate must be a calendar day (YYYY-MM-DD) or an ISO 8601 timestamp with a UTC offset.");
    this.name = "InvalidRunCurrentDateError";
  }
}

const RUN_CURRENT_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

/**
 * The UTC calendar day a run's `currentDate` names: the value of a canonical day (`YYYY-MM-DD`), or the UTC day of an ISO 8601
 * timestamp that carries `Z` or an offset. `undefined` (no `currentDate`) is `undefined`, so a run keeps the wall clock. Any other
 * value throws `InvalidRunCurrentDateError`, which does not carry the value: there is no fallback to another day.
 * The day is rendered by `memoryAnswerCurrentDate` as the memory answer policy's "Current date (UTC)" line and affects nothing else.
 */
export function runCurrentDay(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const day = canonicalContextDay(value);
  if (day !== undefined) return day;
  const match = typeof value === "string" ? RUN_CURRENT_TIMESTAMP.exec(value) : null;
  if (match !== null && canonicalContextDay(match[1]) !== undefined) {
    const at = Date.parse(value as string);
    const utc = Number.isFinite(at) ? canonicalContextDay(new Date(at).toISOString().slice(0, 10)) : undefined;
    if (utc !== undefined) return utc;
  }
  throw new InvalidRunCurrentDateError();
}

/**
 * `recordTimes` (default off for agent recall; an own data `true` turns it on). The per-record dates are the pack's lowest
 * priority part: the records, the answer contract, the current date line, the basis rows and the derived notes are built as without
 * them, and the dates are added last, only to a source-evidence pack that holds a record and only when the whole pack with them fits
 * the token budget. Else the pack is returned as built, marked `recordTimesOmitted: "budget"` when it holds a record.
 */
function withRecordTimes(pack: ContextPack, request: ContextAssemblyRequest): ContextPack {
  if (!answerOptionOn(request, "recordTimes") || ownField(pack, "answerFromRecalledEvidence") !== true || pack.entries.length === 0) return pack;
  const { version: _version, ...bare } = pack;
  const dated = { ...bare, recordTimes: true as const };
  const withoutChars = renderContextPackForBudget(pack).length, withChars = renderContextPackForBudget(dated as ContextPack).length;
  // Derived notes are counted on their own in the estimate, so add only the dates' characters to it then.
  const totalEstimatedTokens = ownField(pack, "derivedNotes") === undefined ? Math.ceil(withChars / 4) : pack.totalEstimatedTokens + Math.ceil((withChars - withoutChars) / 4);
  if (Number.isFinite(pack.tokenBudget) && totalEstimatedTokens > pack.tokenBudget) return { ...pack, recordTimesOmitted: "budget" };
  const augmented = { ...dated, totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0 }) };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

type RecalledRow = Awaited<ReturnType<MemoryStore["search"]>>[number];

/** A recap row: an own data `reason` of "session-summary". A getter is not called, so a custom port's accessor row counts as ranked. */
function isRecapRow(row: RecalledRow): boolean {
  return ownDataValue(row, "reason") === "session-summary";
}

/**
 * Round 3b: a ranked upstream row whose id the merge holds only as a recap row replaces that recap copy, and takes
 * the upstream position K gives it, so the recap cap cannot drop the id. A recap upstream row replaces nothing.
 */
function rankedOverRecap(results: readonly RecalledRow[], row: RecalledRow): boolean {
  return !isRecapRow(row) && results.some((held) => held.record.id === row.record.id && isRecapRow(held));
}

/**
 * The selectionPool the run-bound selector reads from the same policy: an own enumerable data number (its copy drops a
 * non-enumerable key). An accessor is not called here, so it gets the default pool; the pool bounds only recap rows.
 */
function boundSelectionPool(policy: unknown): number | undefined {
  if (policy === null || typeof policy !== "object") return undefined;
  const descriptor = Reflect.getOwnPropertyDescriptor(policy, "selectionPool");
  return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "number" ? descriptor.value : undefined;
}

/**
 * (fi-security F1): whether the main search asked for session-summary rows, read as the store reads it (an own
 * data `sessionSummaries` of `true` on the retrieval policy the search carries; an accessor is not called). Only then
 * does assembly move recap rows behind ranked rows, cut them, or let a ranked upstream copy replace one. With it off, a
 * custom port's rows with that reason keep their order and count.
 */
function recapSwitchOn(policy: unknown): boolean {
  return ownDataBoolean(policy, "sessionSummaries") === true;
}

export interface ContextAssemblyOptions {
  /**
   * The bare question for recall and the support gate, for a run input that wraps it in a prompt template (instructions,
   * formatting rules, a history preamble). An own non-blank data string of at most 12,000 characters replaces the run input
   * as recall's semantic goal and as the gate's subject. The model still receives the full run input. Any other own value
   * is ignored, and the recall detail reports `recallTextIgnored`; an accessor is not invoked. A run sets it with
   * `RunInput.recallText`.
   * @default undefined
   */
  readonly recallText?: string;
}

export interface MemoryRecallDetail {
  /** The assembly options carried an own `recallText` that was not a usable string, so recall read the run input. Value-free: the text is not reported. */
  readonly recallTextIgnored?: true;
}

/** The bound `projectSemanticGoal` applies to the recall query (its default `maxCharacters`), and so to `recallText`. */
const RECALL_TEXT_MAX_CHARACTERS = 12_000;

/**
 * ranking keys that add to the runtime default recall profile instead of replacing it. A plain policy whose own keys
 * are these, assembly-only keys and `sessionSummaries` keeps `RUNTIME_DEFAULT_RECALL` (its limit and mode included), and the
 * own data values of these keys reach the store query on top of the profile. An accessor is not invoked and does not reach it.
 */
const PROFILE_LAYER_KEYS: readonly string[] = Object.freeze(["ingestSeqTieBreak", "ingestSeqRecency"]);

function isProfileLayerKey(key: PropertyKey): boolean {
  return typeof key === "string" && PROFILE_LAYER_KEYS.includes(key);
}

/** The own data values of {@link PROFILE_LAYER_KEYS} on an agent's retrieval policy, read by descriptor. */
function profileLayerRetrieval(policy: AgentRetrievalPolicy | undefined): Partial<AgentRetrievalPolicy> {
  const layered: Record<string, unknown> = {};
  if (policy === null || typeof policy !== "object") return layered;
  for (const key of PROFILE_LAYER_KEYS) {
    const descriptor = Reflect.getOwnPropertyDescriptor(policy, key);
    if (descriptor !== undefined && Object.hasOwn(descriptor, "value")) layered[key] = descriptor.value;
  }
  return layered as Partial<AgentRetrievalPolicy>;
}

/** answer subject support gate options, read on the assembly options only (not on the agent's retrieval policy or a store query). */
export interface ContextAssemblyOptions {
  /** Within the answer arm and with strictAnswerSupport off, a month or weekday name (January..December, Jan..Dec, Monday..Sunday,
   * Mon..Sun, with or without a dot) is a weak content cue, not a required subject anchor; a calendar word that opens a longer
   * capitalized run ("March Madness") stays part of that anchor. Only an own data true opts in; an accessor is not invoked. @default false */
  readonly answerSupportCalendarWeak?: boolean;
  /** Within the answer arm, the support gate reads each admitted record as its pack row renders it (the speaker, said-at, event-time
   * and valid-from label values, the content and its [dates: ...] note), not the raw content alone. The write time (recorded-at) is
   * not read. The rendered pack is the same bytes. Only an own data true opts in; an accessor is not invoked. @default false */
  readonly answerSupportRenderedRows?: boolean;
  /** Within the answer arm with reasonOverMemories on, an imperative turn that opens with summarize, list, describe, compare, recap,
   * outline, explain or "tell me" and passes the support gate gets the partial-answer line a question-shaped turn gets, in place of
   * the exact refusal. A turn that fails the gate keeps its policy. Only an own data true opts in; an accessor is not invoked. @default false */
  readonly imperativePartialAnswer?: boolean;
  /** Keep strict abstention gating on recalled entries only (do not let broad chronological digests satisfy subject support). @default false */
  readonly strictAbstention?: boolean;
}

/** The calendar-weak subject gate (answerSupportCalendarWeak), joint when jointAnswerSupport is on. */
function calendarWeakSubjectSupport(subject: string, selected: readonly string[], joint: boolean): boolean {
  return hasCalendarWeakAnswerSubjectSupport(subject, selected) || (joint && hasCalendarWeakJointAnswerSubjectSupport(subject, selected));
}

const IMPERATIVE_PARTIAL_LEAD = /^(?:summarize|list|describe|compare|recap|outline|explain|tell\s+me)\b/iu;

/** Whether a user turn opens with one of the imperative verbs imperativePartialAnswer recognizes. */
export function memoryImperativeTurn(query: string): boolean {
  return typeof query === "string" && IMPERATIVE_PARTIAL_LEAD.test(query.trim());
}

/**
 * The answer policy for one gate verdict. With an own data true imperativePartialAnswer, an imperative turn whose admitted
 * evidence passes the gate (`evidence`) takes the reasoned-abstention contract a question-shaped turn takes, under the same
 * preconditions (reasonOverMemories on, the automatic mode, no failed search). Every other turn keeps `reasonedAbstention`.
 */
function answerPolicyFor(request: ContextAssemblyRequest, subject: string, gate: EvidenceGate | undefined,
  policy: (gate: EvidenceGate | undefined, reasonedAbstention: boolean) => string, reasonedAbstention: boolean, abstentionAllowed: boolean): string {
  const imperative = !reasonedAbstention && abstentionAllowed && gate === "evidence"
    && ownDataBoolean(request.options, "imperativePartialAnswer") === true && memoryImperativeTurn(subject);
  return policy(gate, reasonedAbstention || imperative);
}

/**
 * the bare question a caller passes as `ContextAssemblyOptions.recallText`, read as an own data property (an
 * accessor is not invoked, an inherited value is unset). A non-blank string of at most RECALL_TEXT_MAX_CHARACTERS is used
 * as is; any other own value, or no options, gives undefined and the run input applies.
 */
function assemblyRecallText(options: ContextAssemblyOptions | undefined): string | undefined {
  const value = ownRecallTextValue(options);
  return typeof value === "string" && value.trim().length > 0 && value.length <= RECALL_TEXT_MAX_CHARACTERS ? value : undefined;
}

/** The own data value of `recallText`, `undefined` when the key is not own, or `null` for an own accessor. */
function ownRecallTextValue(options: ContextAssemblyOptions | undefined): unknown {
  if (options === null || typeof options !== "object") return undefined;
  const descriptor = Reflect.getOwnPropertyDescriptor(options, "recallText");
  if (descriptor === undefined) return undefined;
  return Object.hasOwn(descriptor, "value") ? descriptor.value : null;
}

/** The value-free recall-detail flag for an own `recallText` that assembly ignored; empty when it is absent or used. */
function recallTextDiagnostic(options: ContextAssemblyOptions | undefined): { readonly recallTextIgnored?: true } {
  if (options === null || typeof options !== "object" || Reflect.getOwnPropertyDescriptor(options, "recallText") === undefined) return {};
  return assemblyRecallText(options) === undefined ? { recallTextIgnored: true } : {};
}

/** the assembly option that lets budget-first recall widen the store's bounded variant pool. */
export interface ContextAssemblyOptions {
  /**
   * With budget-first recall active, set `retrieval.variantPoolFollowsLimit: true` on the recall query, so
   * the store's bounded variant pool follows the full candidate limit budget-first recall asks for (up to
   * 200) instead of holding 50 ("fast") or 100 ("quality"). It pairs with the store-side
   * `variantPoolFollowsLimit` and has no effect without budget-first recall, without bounded query
   * variants, or on an exact recall plan. A retrieval policy with an accessor or a non-plain prototype is
   * passed as it is. Only an own data `true` opts in; an accessor is not invoked.
   * @default false
   */
  readonly wideAnswerBudget?: boolean;
}

/**
 * A plain data copy of a recall query's retrieval policy with `variantPoolFollowsLimit: true`: same
 * prototype, key order and descriptors, extensibility mirrored. The caller's policy object is not mutated.
 * A policy with an accessor, a non-plain prototype or an own `variantPoolFollowsLimit` key is returned as it is.
 */
function withVariantPoolFollowsLimit(policy: AgentRetrievalPolicy): AgentRetrievalPolicy {
  const prototype: unknown = Object.getPrototypeOf(policy);
  if (prototype !== Object.prototype && prototype !== null) return policy;
  const descriptors = Object.getOwnPropertyDescriptors(policy);
  if (Object.hasOwn(descriptors, "variantPoolFollowsLimit")) return policy;
  if (!Reflect.ownKeys(descriptors).every((key) => Object.hasOwn(Reflect.get(descriptors, key) as PropertyDescriptor, "value"))) return policy;
  const copy: AgentRetrievalPolicy = Object.create(prototype as object | null, descriptors);
  Object.defineProperty(copy, "variantPoolFollowsLimit", { value: true, enumerable: true, writable: true, configurable: true });
  if (!Object.isExtensible(policy)) Object.preventExtensions(copy);
  return copy;
}

/**
 * the assembly's opt-in pack forms, passed through to the pack builder as own DATA values only (an accessor is not
 * invoked, an inherited value is unset): `sessionGroupFallback: "utc-day"` and `relativeTimeForms: "extended"`. Absent, the
 * builder options are as without them. At the end so no cited line moves.
 */
function assemblyPackForms(request: ContextAssemblyRequest): Pick<ContextPackOptions, "sessionGroupFallback" | "relativeTimeForms"> {
  const options = request.options;
  return {
    ...(options !== undefined && ownDataValue(options, "sessionGroupFallback") === "utc-day" ? { sessionGroupFallback: "utc-day" as const } : {}),
    ...(options !== undefined && ownDataValue(options, "relativeTimeForms") === "extended" ? { relativeTimeForms: "extended" as const } : {})
  };
}

// ---------------------------------------------------------------------------
// the opt-in standing-directives section (`standingDirectivesSection`)
// ---------------------------------------------------------------------------
import { listStandingDirectiveRecords, liveStandingDirectives, renderStandingDirectivesSection, STANDING_DIRECTIVES_MAX_ENTRIES, STANDING_DIRECTIVES_MAX_TOKENS } from "./standing-directives.js";

/** The assembly option of the standing-directives section. Default off. */
export interface StandingDirectivesAssemblyOptions {
  /**
   * Show the run owner's own live standing directives in a section before the memory section.
   *
   * The directives are user turns the runtime tagged `standing-directive` under its
   * `standingDirectives` option, less the ones a later turn superseded) in a section headed "Your standing preferences (stated
   * by you):" before the memory section. Only records whose owner, organization and workspace equal the run's own ids are read,
   * newest first, at most 10 rows and 600 tokens, each the stored (screened) text quoted as a JSON string; the section fits in
   * the room the token budget leaves, else the pack reports `standingDirectivesOmitted: "budget"`. A run with no user id gets no
   * section. Only an own data `true` opts in; omitted, false, inherited or an accessor build the pack byte for byte as without it.
   * @default false
   */
  readonly standingDirectivesSection?: boolean;
  /** Surface admitted learned/standing rules even when the turn text has zero keyword overlap. @default false */
  readonly includeLearnedRules?: boolean;
  /** Opt-in bounded consolidation trigger when the store meets the threshold and cooldown. */
  readonly autoConsolidate?: AutoConsolidateOptions;
}

/** The score of a row only `memory.alwaysKinds` put in the pack. A row the search also returned keeps its own. */
const ALWAYS_ROW_SCORE = Number.POSITIVE_INFINITY;

/**
 * The always-rows ahead of ranked recall, each record once. They are added after fact resolution and get their own entry
 * slots, so they never take a ranked row's place; tenant and admission gates and the token budget still apply.
 */
function withAlwaysRows(always: readonly MemorySearchResult[], ranked: readonly MemorySearchResult[]): MemorySearchResult[] {
  const alwaysIds = new Set(always.map(({ record }) => record.id));
  const recalled = new Map(ranked.map((row) => [row.record.id, row] as const));
  return [...always.map((row) => recalled.get(row.record.id) ?? row), ...ranked.filter(({ record }) => !alwaysIds.has(record.id))];
}

/**
 * The entries this turn's recall found. A standing rule is an instruction, not an answer to the question, so rows only
 * `memory.alwaysKinds` added count in no evidence gate, answer contract, basis row or resolved fact.
 */
function recalledEntries(entries: ContextPack["entries"]): ContextPack["entries"] {
  return entries.filter(({ score }) => score !== ALWAYS_ROW_SCORE);
}

/** Load policy-selected kinds without keyword overlap, keeping ordinary recall separate. */
async function alwaysKindResults(request: ContextAssemblyRequest, scopes: readonly MemoryRecord["scope"][], query: string): Promise<MemorySearchResult[]> {
  const policy = request.agent.memory;
  const value = policy === undefined ? undefined : ownDataValue(policy, "alwaysKinds");
  if (!Array.isArray(value)) return [];
  const kinds = value.filter((kind): kind is MemoryKind => typeof kind === "string");
  if (kinds.length === 0) return [];
  const ownerId = ownField(request.input, "userId");
  const identity = {
    ...(typeof ownerId === "string" && ownerId.length > 0 ? { ownerId } : {}),
    ...(ownField(request.input, "orgId") !== undefined ? { orgId: ownField(request.input, "orgId")! } : {}),
    ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}),
    agentId: request.agent.id,
    ...(request.context.sessionId !== undefined ? { sessionId: request.context.sessionId } : {})
  };
  try {
    const records = await listAlwaysKindRecords(request.memory, scopes, kinds, identity, query);
    return records.map((record) => ({ record, score: ALWAYS_ROW_SCORE, reason: "always included by memory.alwaysKinds" }));
  } catch {
    return [];
  } finally {
    ownField(request.input, "signal")?.throwIfAborted();
  }
}

/**
 * The run owner's live standing directives, or undefined when the option is off (own data true only, an
 * accessor is not invoked) or the run names no user. Read as the run's own identity, then held to the
 * admission law and to records whose owner, organization and workspace equal the run's. A store that
 * cannot list them gives no section, as a failed recall gives no evidence.
 */
async function standingDirectivesForRequest(request: ContextAssemblyRequest, scopes: readonly MemoryRecord["scope"][], query: string): Promise<readonly MemoryRecord[] | undefined> {
  const autoConsolidate = request.options === undefined ? undefined : ownDataValue(request.options, "autoConsolidate") as AutoConsolidateOptions | undefined;
  if (autoConsolidate !== undefined && autoConsolidate !== null && typeof autoConsolidate === "object") {
    try {
      await maybeRunMemoryConsolidation(request.memory, autoConsolidate);
    } catch {
      /* fail soft so consolidation never blocks recall */
    } finally {
      ownField(request.input, "signal")?.throwIfAborted();
    }
  }
  const wantDirectives = request.options !== undefined && ownDataValue(request.options, "standingDirectivesSection") === true;
  const wantLearnedRules = request.options !== undefined && ownDataValue(request.options, "includeLearnedRules") === true;
  if (!wantDirectives && !wantLearnedRules) return undefined;
  const ownerId = ownField(request.input, "userId"), orgId = ownField(request.input, "orgId"), workspaceId = ownField(request.input, "workspaceId");
  const hasOwner = typeof ownerId === "string" && ownerId.length > 0;
  const baseIdentity = {
    ...(hasOwner ? { ownerId } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    agentId: request.agent.id,
    ...(request.context.sessionId !== undefined ? { sessionId: request.context.sessionId } : {})
  };
  try {
    const combined: MemoryRecord[] = [];
    const seen = new Set<string>();
    if (wantDirectives && hasOwner) {
      const owner = { ownerId, ...(orgId !== undefined ? { orgId } : {}), ...(workspaceId !== undefined ? { workspaceId } : {}) };
      const listed = await listStandingDirectiveRecords(request.memory, scopes, { ...owner, agentId: request.agent.id, sessionId: request.context.sessionId });
      for (const rec of liveStandingDirectives(admittedMemoryRecords(listed, { text: query, scopes: [...scopes], ...owner, agentId: request.agent.id, sessionId: request.context.sessionId }))) {
        if (!seen.has(rec.id)) {
          seen.add(rec.id);
          combined.push(rec);
        }
      }
    }
    if (wantLearnedRules) {
      const learned = await listLearnedStandingRules(request.memory, scopes, baseIdentity, query);
      for (const rec of learned) {
        if (!seen.has(rec.id)) {
          seen.add(rec.id);
          combined.push(rec);
        }
      }
    }
    return combined.length > 0 ? combined : undefined;
  } catch {
    return undefined;
  } finally {
    ownField(request.input, "signal")?.throwIfAborted();
  }
}

/**
 * Adds the section to a finished pack: the newest live directives that fit both the section cap and the
 * room the pack's token budget leaves, counted in `totalEstimatedTokens` and the version. Off, or no live
 * directive, returns the pack as given; live directives with no room mark `standingDirectivesOmitted: "budget"`.
 */
function withStandingDirectivesSection(live: readonly MemoryRecord[] | undefined, pack: ContextPack): ContextPack {
  if (live === undefined || live.length === 0) return pack;
  const { version: _version, ...bare } = pack;
  const before = renderContextPack(pack).length;
  for (let rows = Math.min(STANDING_DIRECTIVES_MAX_ENTRIES, live.length); rows > 0; rows -= 1) {
    const text = renderStandingDirectivesSection(live, STANDING_DIRECTIVES_MAX_TOKENS, rows);
    if (text === undefined) break;
    const draft = { ...bare, standingDirectives: text };
    const totalEstimatedTokens = pack.totalEstimatedTokens + Math.ceil(Math.max(0, renderContextPack({ ...draft, version: pack.version }).length - before) / 4);
    if (Number.isFinite(pack.tokenBudget) && totalEstimatedTokens > pack.tokenBudget) continue;
    const augmented = { ...draft, totalEstimatedTokens,
      ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0 }) };
    return { ...augmented, version: createContextPackVersion(augmented) };
  }
  const reported = { ...bare, standingDirectivesOmitted: "budget" as const };
  return { ...reported, version: createContextPackVersion(reported) };
}

// the opt-in session-digest share of the pack budget, after every line the docs cite.
import { isSessionDigestQuestion, renderSessionDigestSection, runBarMemReconstructiveRetrieval, sessionDigestOf, type BarMemAssemblyOptions } from "@omega/memory";

export interface ContextAssemblyOptions {
  /**
   * Opt-in share of the pack's token budget (above 0, at most 0.25; a larger value counts as 0.25) reserved for
   * session digests (records written by `writeSessionDigests` or the runtime's `sessionDigests`) on a summary or
   * multi-session question: a recap phrasing, or a query that says summarize, overall or across. The digests of the
   * caller's own visible sessions (same owner; the store's tenant rule applies, so a digest of `session`-scoped turns
   * shows in that session only) are rendered after the evidence under
   * `Session <n> - <date>` headers, newest sessions chosen first, within the share; the evidence is built in the
   * budget the section leaves. Any other question, no digest, or a share of 0 builds the pack as without the option.
   * Only an own data number turns it on. @default 0
   */
  readonly sessionDigestShare?: number;
  /**
   * Opt-in deterministic hierarchical reflector for session digests (default `false`).
   * When own data `true` alongside `sessionDigestShare`, oldest session digests beyond cap/budget are
   * deterministically folded via `consolidateSessionDigests` into chronological epoch digests preserving
   * date spans, distinct entities/decisions, and union `sourceRecordIds` (anti-laundering & erasure-safe).
   * Omitted, false, inherited, or an accessor leaves `sessionDigests` byte-identical.
   * @default false
   */
  readonly sessionDigestReflector?: boolean;
  /**
   * Opt-in attachment mode for session digests when `sessionDigestShare` is set.
   * - `"question-gated"` (default): attach only on summary/multi-session questions (`isSessionDigestQuestion`), share clamped to `0.25`.
   * - `"always"`: attach the chronological session digest timeline on every question (Mastra-parity observational memory),
   *   allowing `sessionDigestShare` up to `0.50` and using budget-driven reflection when `sessionDigestReflector` is `true`.
   * Omitted, another value, inherited, or an accessor behaves as `"question-gated"` (byte-identical).
   * @default "question-gated"
   */
  readonly sessionDigestMode?: "question-gated" | "always";
  /**
   * Opt-in compression-adaptive activation of `factResolve` under `sessionDigestMode: "always"`:
   * enables structured `updates-and-conflicts` resolution automatically when the visible timeline
   * compression ratio exceeds `factResolveCompressionThreshold` (default `8.0`) or reflected epochs exist,
   * while staying zero-extractor on low-compression timelines. @default false
   */
  readonly factResolveAuto?: boolean;
  /** Timeline compression ratio (`rawTurnTokens / digestReserve`) threshold for `factResolveAuto`. @default 8 */
  readonly factResolveCompressionThreshold?: number;
  /**
   * Reasoning presentation mode when `reasonOverMemories` is active: `"hidden"` (default, byte-identical)
   * or `"brief-grounded"` (allows briefly listing dated evidence points before final counts, totals, or ordering).
   * @default "hidden"
   */
  readonly reasoningMode?: "hidden" | "brief-grounded";
  /**
   * Opt-in BAR-Mem active reconstructive retrieval (CLS-LSM hippocampal backpointer zoom-in,
   * deterministic bitemporal calendar arithmetic, consolidated participant profile schema, and
   * intent-aware entailment/attribution verification). Default OFF (byte-identical when omitted/false).
   * @default false
   */
  readonly reconstructive?: boolean | BarMemAssemblyOptions;
}

const REASON_OVER_MEMORIES_BRIEF_GROUNDED_LINE = "Before giving your final answer, verify the date each relevant memory refers to "
  + "(use its source time, not its write time), which session it comes from, and who said it. "
  + "For dated changes, use the value valid at the time asked. For multi-session counts, totals, chronological ordering, or date intervals, briefly list each matching dated evidence point before stating the final answer. Keep required units, qualifiers and reasons.";

function reasoningLineFor(request: ContextAssemblyRequest): string {
  return ownDataValue(request.options, "reasoningMode") === "brief-grounded"
    ? REASON_OVER_MEMORIES_BRIEF_GROUNDED_LINE
    : REASON_OVER_MEMORIES_LINE;
}

const AGGREGATE_OR_TIMELINE_DIGEST_CUE = /\b(?:how\s+many|how\s+much|in\s+total|total|altogether|combined|list\s+(?:all|every)|enumerate|chronolog\w*|timeline|order\s+of|which\s+(?:came|happened|occurred)\s+(?:first|earlier|last|later|before|after)|what\s+order|between\b[^?]{0,80}\band\b|across\s+(?:all|multiple|my|our)?\s*sessions?)\b/iu;

function isAggregateOrTimelineDigestQuery(query: string): boolean {
  if (typeof query !== "string" || query.length === 0) return false;
  const bounded = query.slice(0, 2000);
  return isSessionDigestQuestion(bounded) || AGGREGATE_OR_TIMELINE_DIGEST_CUE.test(bounded);
}

const DEFAULT_FACT_RESOLVE_COMPRESSION_THRESHOLD = 8;

function factResolveCompressionThresholdFor(request: ContextAssemblyRequest): number {
  const raw = ownDataValue(request.options, "factResolveCompressionThreshold");
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1.5 ? Math.min(100, raw) : DEFAULT_FACT_RESOLVE_COMPRESSION_THRESHOLD;
}

/** Requests that are the inner build of a digest assembly; they do not reserve a share a second time. */
const sessionDigestInnerRequests = new WeakSet<object>();
/** Digest bullet lines attached to an `always`-mode inner request (dedupes search hits & informs support gate). */
const sessionDigestAttachedLines = new WeakMap<object, readonly string[]>();
const SESSION_DIGEST_MAX_SHARE = 0.25;
const SESSION_DIGEST_ALWAYS_MAX_SHARE = 0.85;

function sessionDigestAlwaysOn(options: ContextAssemblyOptions | undefined): boolean {
  return options !== undefined && ownDataValue(options, "sessionDigestMode") === "always";
}

/** The own data `sessionDigestShare` of the assembly options, clamped to 0.25 (or 0.50 when `sessionDigestMode: "always"`); `undefined` when off. */
function sessionDigestShareOf(request: ContextAssemblyRequest): number | undefined {
  if (sessionDigestInnerRequests.has(request) || request.options === undefined) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(request.options, "sessionDigestShare");
  if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
  const share: unknown = descriptor.value;
  const maxShare = sessionDigestAlwaysOn(request.options) ? SESSION_DIGEST_ALWAYS_MAX_SHARE : SESSION_DIGEST_MAX_SHARE;
  return typeof share === "number" && Number.isFinite(share) && share > 0 ? Math.min(maxShare, share) : undefined;
}

/** A copy of the request (own descriptors, accessors not invoked) marked as an inner build, optionally with overrides. */
function sessionDigestInnerRequest(
  request: ContextAssemblyRequest,
  tokenBudget?: number,
  extraOptions?: Readonly<Record<string, unknown>>
): ContextAssemblyRequest {
  const descriptors = Object.getOwnPropertyDescriptors(request) as PropertyDescriptorMap;
  if (tokenBudget !== undefined || extraOptions !== undefined) {
    const base = request.options;
    const optionDescriptors = (base === undefined ? {} : Object.getOwnPropertyDescriptors(base)) as PropertyDescriptorMap;
    if (tokenBudget !== undefined) {
      optionDescriptors["tokenBudget"] = { value: tokenBudget, enumerable: true, writable: true, configurable: true };
    }
    if (extraOptions !== undefined) {
      for (const [key, value] of Object.entries(extraOptions)) {
        optionDescriptors[key] = { value, enumerable: true, writable: true, configurable: true };
      }
    }
    descriptors["options"] = { value: Object.create(base === undefined ? Object.prototype : Object.getPrototypeOf(base), optionDescriptors),
      enumerable: true, writable: true, configurable: true };
  }
  const inner = Object.create(Object.getPrototypeOf(request), descriptors) as ContextAssemblyRequest;
  sessionDigestInnerRequests.add(inner);
  return inner;
}

function resolveBarMemAssemblyOptions(request: ContextAssemblyRequest): BarMemAssemblyOptions | undefined {
  if (request.options === undefined) return undefined;
  const raw = ownDataValue(request.options, "reconstructive");
  if (raw === undefined || raw === false || raw === null) return undefined;
  if (raw === true) return { enabled: true };
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (ownDataValue(raw, "enabled") === false) return undefined;
  const scoutComplete = ownDataValue(raw, "scoutComplete");
  const verifierComplete = ownDataValue(raw, "verifierComplete");
  const verifyEvidence = ownDataValue(raw, "verifyEvidence");
  const maxFollowUpHops = ownDataValue(raw, "maxFollowUpHops");
  const focusedDigests = ownDataValue(raw, "focusedDigests");
  const scoutTimeoutMs = ownDataValue(raw, "scoutTimeoutMs");
  const zoomNeighborRadius = ownDataValue(raw, "zoomNeighborRadius");
  const maxZoomSessions = ownDataValue(raw, "maxZoomSessions");
  const maxZoomTurns = ownDataValue(raw, "maxZoomTurns");
  const episodicBufferShare = ownDataValue(raw, "episodicBufferShare");
  const currentDate = ownDataValue(raw, "currentDate");
  const onDiagnostics = ownDataValue(raw, "onDiagnostics");
  return {
    enabled: true,
    ...(typeof scoutComplete === "function" ? { scoutComplete: scoutComplete as NonNullable<BarMemAssemblyOptions["scoutComplete"]> } : {}),
    ...(typeof verifierComplete === "function" ? { verifierComplete: verifierComplete as NonNullable<BarMemAssemblyOptions["verifierComplete"]> } : {}),
    ...(verifyEvidence === true ? { verifyEvidence: true } : {}),
    ...(typeof maxFollowUpHops === "number" && Number.isFinite(maxFollowUpHops) ? { maxFollowUpHops } : {}),
    ...(focusedDigests === true ? { focusedDigests: true } : {}),
    ...(typeof scoutTimeoutMs === "number" && Number.isFinite(scoutTimeoutMs) ? { scoutTimeoutMs } : {}),
    ...(typeof zoomNeighborRadius === "number" && Number.isFinite(zoomNeighborRadius) ? { zoomNeighborRadius } : {}),
    ...(typeof maxZoomSessions === "number" && Number.isFinite(maxZoomSessions) ? { maxZoomSessions } : {}),
    ...(typeof maxZoomTurns === "number" && Number.isFinite(maxZoomTurns) ? { maxZoomTurns } : {}),
    ...(typeof episodicBufferShare === "number" && Number.isFinite(episodicBufferShare) ? { episodicBufferShare } : {}),
    ...(typeof currentDate === "string" ? { currentDate } : {}),
    ...(typeof onDiagnostics === "function" ? { onDiagnostics: onDiagnostics as NonNullable<BarMemAssemblyOptions["onDiagnostics"]> } : {})
  };
}

async function assembleWithSessionDigests(request: ContextAssemblyRequest, share: number): Promise<ContextPack> {
  const plain = () => assembleContextPack(sessionDigestInnerRequest(request));
  const memoryPolicy = request.agent.memory;
  if (memoryPolicy === undefined || !memoryPolicy.enabled || memoryPolicy.scopes.length === 0) return plain();
  const alwaysAttach = sessionDigestAlwaysOn(request.options);
  if (!alwaysAttach && !isSessionDigestQuestion(assemblyRecallText(request.options) ?? projectSemanticGoal(request.input.input))) return plain();
  const kinds = (request.options === undefined ? undefined : ownField(request.options, "kinds")) ?? memoryPolicy.kinds;
  if (kinds !== undefined && !kinds.includes("episodic")) return plain();
  const ownerId = ownField(request.input, "userId");
  const identity = {
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(ownField(request.input, "orgId") !== undefined ? { orgId: ownField(request.input, "orgId")! } : {}),
    ...(ownField(request.input, "workspaceId") !== undefined ? { workspaceId: ownField(request.input, "workspaceId")! } : {}),
    agentId: request.agent.id,
    sessionId: request.context.sessionId
  };
  const barMemOpts = alwaysAttach ? resolveBarMemAssemblyOptions(request) : undefined;
  const needsAllVisibleRecords = barMemOpts !== undefined || (alwaysAttach && ownDataValue(request.options, "factResolveAuto") === true);
  const findLive = (request.memory as unknown as Record<symbol, unknown>)[Symbol.for("omega.memory.findLive")];
  const hasFindLive = typeof findLive === "function";
  const useBoundedDigestLookup = !needsAllVisibleRecords && hasFindLive;
  let listed: MemoryRecord[];
  let digests: MemoryRecord[];
  try {
    // The store's own tenant rule first, then the caller's own scopes and exactly the caller's owner (or none).
    if (useBoundedDigestLookup) {
      listed = await (findLive as (q: { readonly hasSessionDigest: true; readonly identity: typeof identity }) => Promise<MemoryRecord[]>).call(
        request.memory,
        { hasSessionDigest: true, identity }
      );
    } else if (hasFindLive) {
      listed = await (findLive as (q: { readonly identity: typeof identity }) => Promise<MemoryRecord[]>).call(
        request.memory,
        { identity }
      );
    } else {
      listed = await request.memory.list(undefined, { identity });
    }
    digests = listed.filter((record) => sessionDigestOf(record) !== undefined
      && memoryPolicy.scopes.includes(record.scope) && (ownField(record, "ownerId") ?? null) === (ownerId ?? null));
  } catch {
    return plain();
  }
  if (digests.length === 0) return plain();
  const descriptor = request.options === undefined ? undefined : Object.getOwnPropertyDescriptor(request.options, "tokenBudget");
  const ownBudget = descriptor !== undefined && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "number" ? descriptor.value : undefined;
  const fullBudget = ownBudget ?? memoryPolicy.contextBudget ?? Number.POSITIVE_INFINITY;
  const reflectorOn = request.options !== undefined && ownDataValue(request.options, "sessionDigestReflector") === true;
  const digestQuery = assemblyRecallText(request.options) ?? projectSemanticGoal(request.input.input);
  // On wide budgets (>24K tokens), keep ~8.8K tokens for verbatim top-K recall + resolved facts and let
  // always-on reflected timelines expand cleanly up to 76% of the window; for aggregation/timeline queries
  // under bounded budgets, also allow a mild +10pp digest reserve boost so cross-session enumerations fit cleanly.
  const baseReserve = Number.isFinite(fullBudget) ? Math.floor(fullBudget * share) : Number.POSITIVE_INFINITY;
  const aggBoostShare = alwaysAttach && reflectorOn && isAggregateOrTimelineDigestQuery(digestQuery)
    ? Math.min(0.76, share + 0.10)
    : share;
  const boostedReserve = Number.isFinite(fullBudget) ? Math.floor(fullBudget * aggBoostShare) : Number.POSITIVE_INFINITY;
  const reserve = alwaysAttach && reflectorOn && Number.isFinite(fullBudget) && fullBudget > 24000
    ? Math.max(boostedReserve, Math.min(Math.floor(fullBudget * 0.76), fullBudget - 8800))
    : boostedReserve;
  let erasedIds: ReadonlySet<string> | undefined;
  if (reflectorOn) {
    let liveIds: Set<string>;
    if (useBoundedDigestLookup) {
      const referencedIds = new Set<string>();
      for (const digest of digests) {
        const parsed = sessionDigestOf(digest);
        if (parsed === undefined) continue;
        for (const sentence of parsed.sentences) {
          referencedIds.add(sentence.sourceId);
        }
      }
      const liveSources = referencedIds.size > 0
        ? await (findLive as (q: { readonly ids: readonly string[]; readonly identity: typeof identity }) => Promise<MemoryRecord[]>).call(
            request.memory,
            { ids: [...referencedIds], identity }
          )
        : [];
      liveIds = new Set(liveSources.map((record) => record.id));
    } else {
      liveIds = new Set(listed.map((record) => record.id));
    }
    const missing = new Set(storeErasedIdsFor(request.memory) ?? []);
    for (const digest of digests) {
      const parsed = sessionDigestOf(digest);
      if (parsed === undefined) continue;
      for (const sentence of parsed.sentences) {
        if (!liveIds.has(sentence.sourceId)) missing.add(sentence.sourceId);
      }
    }
    if (missing.size > 0) erasedIds = missing;
  }
  let barMemBuffer: Awaited<ReturnType<typeof runBarMemReconstructiveRetrieval>> | undefined;
  if (barMemOpts !== undefined) {
    const visibleForBarMem = listed.filter(
      (record) => memoryPolicy.scopes.includes(record.scope) && (ownField(record, "ownerId") ?? null) === (ownerId ?? null)
    );
    const bufferShare = Math.max(0.15, Math.min(0.60, barMemOpts.episodicBufferShare ?? 0.36));
    const bufferBudget = Number.isFinite(fullBudget) ? Math.max(1200, Math.floor(fullBudget * bufferShare)) : Number.POSITIVE_INFINITY;
    const reqCurrentDate = typeof ownDataValue(request.options, "currentDate") === "string"
      ? (ownDataValue(request.options, "currentDate") as string)
      : undefined;
    const reqSignal = ownField(request.input, "signal");
    try {
      barMemBuffer = await runBarMemReconstructiveRetrieval({
        query: digestQuery,
        admittedRecords: visibleForBarMem,
        ...(erasedIds === undefined ? {} : { erasedRecordIds: erasedIds }),
        tokenBudget: bufferBudget,
        options: {
          ...barMemOpts,
          ...(barMemOpts.currentDate === undefined && reqCurrentDate !== undefined ? { currentDate: reqCurrentDate } : {})
        },
        ...(reqSignal !== undefined ? { signal: reqSignal } : {})
      });
    } catch {
      // Fail-open: keep standard observational memory assembly intact.
      barMemBuffer = undefined;
    }
  }

  const barMemTokens = barMemBuffer === undefined ? 0 : barMemBuffer.estimatedTokens;
  const focusedOn = barMemBuffer !== undefined && barMemOpts?.focusedDigests === true && Number.isFinite(fullBudget);
  const focusedStrongHit = focusedOn
    && barMemBuffer!.clusters.length > 0
    && barMemBuffer!.diagnostics.evidenceStatus === "found"
    && barMemBuffer!.diagnostics.intent !== "aggregate";
  const focusedDigestCap = focusedStrongHit
    ? Math.max(3200, Math.floor(fullBudget * 0.22))
    : Math.max(7000, Math.floor(fullBudget * 0.44));
  const effectiveDigestReserve = barMemBuffer !== undefined && Number.isFinite(fullBudget)
    ? Math.max(
        1200,
        Math.min(
          reserve,
          focusedOn ? focusedDigestCap : reserve,
          Math.max(1200, fullBudget - barMemTokens - Math.min(4800, Math.floor(fullBudget * 0.16)))
        )
      )
    : reserve;

  const section = reflectorOn
    ? renderSessionDigestSection(digests, effectiveDigestReserve, {
        reflector: true,
        ...(alwaysAttach ? { maxDigests: 99, epochSize: 4, maxSentencesPerEpoch: 14 } : {}),
        ...(digestQuery.trim().length > 0 ? { query: digestQuery } : {}),
        ...(erasedIds === undefined ? {} : { erasedRecordIds: erasedIds })
      })
    : renderSessionDigestSection(digests, effectiveDigestReserve);
  if (section === undefined && barMemBuffer === undefined) return plain();
  const combinedSectionText = barMemBuffer !== undefined
    ? (section !== undefined ? `${barMemBuffer.text}\n\n${section.text}` : barMemBuffer.text)
    : section!.text;
  const sectionTokens = Math.ceil((combinedSectionText.length + 1) / 4);

  // Compression-adaptive factResolve activation: enable structured updates-and-conflicts resolution automatically
  // when the visible conversation history is heavily compressed into the digest reserve or folded into reflected epochs.
  let adaptiveOverrides: Record<string, unknown> | undefined;
  if (alwaysAttach && ownDataValue(request.options, "factResolveAuto") === true) {
    let rawTurnTokens = 0;
    for (const record of listed) {
      if (sessionDigestOf(record) !== undefined) continue;
      if (!memoryPolicy.scopes.includes(record.scope) || (ownField(record, "ownerId") ?? null) !== (ownerId ?? null)) continue;
      rawTurnTokens += Math.ceil((record.content.length + 1) / 4);
    }
    const hasReflectedEpochs = digests.some((d) => sessionDigestOf(d)?.sessionId.startsWith("reflected-epoch-") === true);
    const effectiveDenom = Number.isFinite(reserve) && reserve > 0 ? reserve : Math.max(1, sectionTokens);
    const compressionRatio = rawTurnTokens / effectiveDenom;
    const threshold = factResolveCompressionThresholdFor(request);
    const activate = hasReflectedEpochs || compressionRatio >= threshold;
    adaptiveOverrides = {
      factResolve: activate,
      ...(activate && ownDataValue(request.options, "factResolveMode") === undefined
        ? { factResolveMode: "updates-and-conflicts" }
        : {})
    };
  }

  const remainingBudget = Number.isFinite(fullBudget) ? Math.max(0, fullBudget - sectionTokens) : undefined;
  const focusedInnerBudget = remainingBudget !== undefined && focusedOn
    ? Math.min(remainingBudget, focusedStrongHit ? 2800 : 4000)
    : remainingBudget;
  const inner = focusedInnerBudget !== undefined
    ? sessionDigestInnerRequest(request, focusedInnerBudget, adaptiveOverrides)
    : sessionDigestInnerRequest(request, undefined, adaptiveOverrides);
  if (alwaysAttach) {
    const bulletLines = combinedSectionText.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    sessionDigestAttachedLines.set(inner, bulletLines);
  }
  const pack = await assembleContextPack(inner);
  const { version: _version, ...rest } = pack;
  const isPrefRec = (alwaysAttach && answerOptionOn(inner, "preferenceAnswerContract") && memoryQuestionAsksRecommendation(digestQuery).fires)
    || barMemBuffer?.gate.mode === "preference";
  const isOpenInf = barMemBuffer?.gate.mode === "open-inference";
  const baseAnswerPolicy = (isPrefRec || isOpenInf || barMemBuffer !== undefined) && typeof pack.answerPolicy === "string"
    ? pack.answerPolicy
        .replace(isPrefRec || isOpenInf ? `\n${MEMORY_PARTIAL_ANSWER_LINE}` : "", "")
        .replace("\nIf the memories do not contain the answer, say exactly: not in memory.", "")
    : pack.answerPolicy;
  const digestSynthesisLine =
    alwaysAttach && typeof baseAnswerPolicy === "string"
      ? barMemBuffer !== undefined
        ? `\n${barMemBuffer.gate.policyAddendum}`
        : isPrefRec
          ? "\nFor this recommendation or advice request, provide concrete, helpful suggestions explicitly tailored to the user's stated preferences, habits, background, and constraints from Session digests and Relevant memory (explain how each suggestion fits their preferences; never refuse merely because the suggested item itself was not previously mentioned)."
          : typeof pack.resolvedFacts === "string"
            ? "\nResolved facts highlight extracted updates and conflicts, not an exhaustive summary; consult Session digests (chronological timeline) and Relevant memory (verbatim turns) together for complete timelines, multi-session counts/lists, preferences, and standing instructions."
            : "\nConsult Session digests (chronological timeline) and Relevant memory (verbatim turns) together: verify dates and chronological ordering across all relevant sessions, enumerate every matching item when counting or aggregating, and prefer the most recent stated value on updates unless an earlier time is asked."
      : "";
  const answerPolicy = digestSynthesisLine.length > 0 ? `${baseAnswerPolicy}${digestSynthesisLine}` : baseAnswerPolicy;
  const deltaPolicyTokens = typeof answerPolicy === "string" && typeof pack.answerPolicy === "string"
    ? Math.ceil(Math.max(0, answerPolicy.length - pack.answerPolicy.length) / 4)
    : 0;
  const totalEstimatedTokens = pack.totalEstimatedTokens + sectionTokens + deltaPolicyTokens;
  const augmented = { ...rest, ...(answerPolicy === undefined ? {} : { answerPolicy }), sessionDigests: combinedSectionText, tokenBudget: fullBudget, totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(fullBudget) ? Math.max(0, totalEstimatedTokens - fullBudget) : 0 }) };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

// ---------------------------------------------------------------------------
// the opt-in update wording of the memory answer contract (`updateWording`)
// ---------------------------------------------------------------------------

/** The assembly option of the update wording. Default off. */
export interface UpdateWordingAssemblyOptions {
  /**
   * Add a contract sentence that the later said-at statement of the user is the current one.
   *
   * With `"latest-said-at"`, a pack whose answer policy holds the memory answer contract gets, after its sentence on
   * validated facts ("A newer write alone does not settle conflicting facts."), the sentence {@link LATEST_SAID_AT_SENTENCE}
   * for raw conversation turns; the validated-fact sentence stays as it is. The sentence is counted in the token
   * estimate and the version, and it is left out when the token budget has no room for it. Only an own data
   * `"latest-said-at"` opts in; omitted, another value, inherited or an accessor build the pack byte for byte as without it.
   * @default undefined
   */
  readonly updateWording?: "latest-said-at";
}

/** The contract sentence on validated facts after which the update wording goes. */
const VALIDATED_FACT_UPDATE_SENTENCE = "A newer write alone does not settle conflicting facts.";

/** The update wording for raw conversation turns (rows with `said-at=`). */
export const LATEST_SAID_AT_SENTENCE = "For raw conversation turns (rows with said-at=): when two of the user's own statements on the same subject differ, the one with the later said-at date is the current one, unless the question asks about an earlier time.";

/** Adds the update wording to a finished pack's answer policy (own data `"latest-said-at"` only); else the pack as given. */
function withUpdateWording(request: ContextAssemblyRequest, pack: ContextPack): ContextPack {
  if (request.options === undefined || ownDataValue(request.options, "updateWording") !== "latest-said-at") return pack;
  const policy = ownField(pack, "answerPolicy");
  if (typeof policy !== "string" || !policy.includes(VALIDATED_FACT_UPDATE_SENTENCE) || policy.includes(LATEST_SAID_AT_SENTENCE)) return pack;
  const answerPolicy = policy.replace(VALIDATED_FACT_UPDATE_SENTENCE, `${VALIDATED_FACT_UPDATE_SENTENCE} ${LATEST_SAID_AT_SENTENCE}`);
  // As withRecordTimes: a fresh complete render, unless derived notes are counted on their own in the estimate.
  const totalEstimatedTokens = ownField(pack, "derivedNotes") === undefined
    ? Math.ceil(renderContextPackForBudget({ ...pack, answerPolicy }).length / 4)
    : pack.totalEstimatedTokens + Math.ceil((answerPolicy.length - policy.length) / 4);
  if (Number.isFinite(pack.tokenBudget) && totalEstimatedTokens > pack.tokenBudget) return pack;
  const { version: _version, ...bare } = pack;
  const augmented = { ...bare, answerPolicy, totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0 }) };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

// ---- assembly-time fact resolution, opt-in and off by default ----
// Declared at the end so that no line above moves (the docs cite this file by line number).

import { factResolveExtractorFromProvider } from "./memory-extraction-provider.js";
import type { ModelProvider } from "./types.js";

export interface ContextAssemblyOptions {
  /**
   * Opt-in assembly-time fact resolution over recalled records (default `false`).
   * Own data `true` plus an injectable {@link factResolveExtractor} enables intent-routed grouping
   * by `(subject, attribute)` using record provenance order. Omitted or `false` leaves the pack byte-identical.
   * @default false
   */
  readonly factResolve?: boolean;
  /** Injectable memory-side extractor callback used when `factResolve` is enabled (disclosed as a memory-side call). */
  readonly factResolveExtractor?: FactResolveExtractor;
  /**
   * Optional wider candidate pool size for assembly-time fact resolution (default unset).
   * Active only when `factResolve` is enabled with a resolved extractor (`factResolveExtractor`,
   * `memoryModel`, or `agentModel`). When larger than the pack's entry limit, widens store search
   * before packing, resolves over the wider pool, and promotes cited records into the bounded pack
   * without calling the extractor twice. Clamped to `[1, 64]`. Own finite positive integer only;
   * assembly-only (kept out of the store query).
   */
  readonly factResolveCandidateLimit?: number;
}

const MAX_FACT_RESOLVE_CANDIDATE_LIMIT = 64;

export interface ContextAssemblyRequest {
  /**
   * The host's configured memory model: the provider memory-side model calls use (conversation-fact extraction and
   * the procedural learner take theirs the same way, already budgeted by the host). With `factResolve` on and no
   * `factResolveExtractor` override, fact resolution calls this model (temperature 0). Read as own data only.
   */
  readonly memoryModel?: ModelProvider;
  /**
   * The agent's own model provider as the host bound it for this run: the fact-resolve model when no `memoryModel`
   * is set. With neither (and no override), fact resolution is skipped and the pack carries
   * `resolvedFactsSkipped: "no-model"`. Read as own data only.
   */
  readonly agentModel?: ModelProvider;
}

/** Own-data opt-in check: `factResolve: true` in the assembly options, else in the agent's own retrieval policy. */
function factResolveEnabled(request: ContextAssemblyRequest): boolean {
  return (ownDataBoolean(request.options, "factResolve") ?? ownDataBoolean(ownDataRetrieval(request.agent.memory), "factResolve")) === true;
}

/**
 * The fact-resolve model when `factResolve` is on and no extractor override is given: the request's own data
 * `memoryModel`, else its own data `agentModel`. `undefined` when neither holds a provider; no model is named here.
 */
function factResolveModelFor(request: ContextAssemblyRequest): ModelProvider | undefined {
  for (const key of ["memoryModel", "agentModel"] as const) {
    const provider = ownDataValue(request, key);
    if (provider !== null && typeof provider === "object" && typeof (provider as { id?: unknown }).id === "string") return provider as ModelProvider;
  }
  return undefined;
}

/**
 * The fact-resolve extractor, or `undefined` when fact resolution does not run. Off unless own data `factResolve: true`.
 * Then: the callable own data `factResolveExtractor` override; else an extractor on the configured memory model, else on
 * the agent's own model ({@link factResolveModelFor}); else `undefined` (skipped, see `resolvedFactsSkipped`).
 */
function factResolveExtractorFor(request: ContextAssemblyRequest): FactResolveExtractor | undefined {
  return factResolveEnabled(request) ? enabledFactResolveExtractor(request) : undefined;
}

/** {@link factResolveExtractorFor} once `factResolve` is known to be on. */
function enabledFactResolveExtractor(request: ContextAssemblyRequest): FactResolveExtractor | undefined {
  const options = request.options;
  const extractor = options === undefined ? undefined : ownDataValue(options, "factResolveExtractor");
  if (typeof extractor === "function") return extractor as FactResolveExtractor;
  if (extractor !== undefined) {
    throw new TypeError("ContextAssemblyOptions.factResolveExtractor must be a callable FactResolveExtractor function; configure a model id through memoryModel or agent.memory.extractionModel.");
  }
  const model = factResolveModelFor(request);
  return model === undefined ? undefined : factResolveExtractorFromProvider(model);
}

/** Own-data positive integer check for `factResolveCandidateLimit`, clamped to `[1, 64]`. */
function factResolveCandidateLimitFor(request: ContextAssemblyRequest): number | undefined {
  const fromOptions = ownDataValue(request.options, "factResolveCandidateLimit");
  const raw = fromOptions !== undefined ? fromOptions : ownDataValue(ownDataRetrieval(request.agent.memory), "factResolveCandidateLimit");
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return undefined;
  return Math.min(MAX_FACT_RESOLVE_CANDIDATE_LIMIT, Math.floor(raw));
}

/** The store search limit: `base`, widened to the fact-resolve candidate pool when one is set. */
function factResolveSearchLimit(base: number, resolveCandidateLimit: number | undefined): number {
  return resolveCandidateLimit === undefined ? base : Math.max(base, resolveCandidateLimit);
}

/**
 * With a wider `factResolveCandidateLimit` opted in, resolve once over the wider candidate pool before
 * truncation and promote cited records into the compact pack window. `preResolved` is `null` when the
 * extractor gave nothing, so the pack stage does not call it again.
 */
async function preResolveFactCandidates<T extends { readonly record: MemoryRecord }>(
  results: T[],
  query: string,
  extractor: FactResolveExtractor,
  resolveCandidateLimit: number,
  windowLimit: number | undefined,
  signal: AbortSignal | undefined
): Promise<{ readonly preResolved: ResolvedFactsResult | null; readonly results: T[] }> {
  const resolved = await resolveRecalledFacts({
    query,
    records: results.slice(0, resolveCandidateLimit).map(({ record }) => record),
    extractor,
    ...(signal === undefined ? {} : { signal })
  });
  if (resolved !== undefined && resolved.citedRecordIds.length > 0 && windowLimit !== undefined && windowLimit < results.length) {
    return { preResolved: resolved, results: promoteResolvedCitations(results, resolved.citedRecordIds, windowLimit) };
  }
  return { preResolved: resolved ?? null, results };
}

/**
 * Pure permutation of `results`: promotes any out-of-window record cited by `citedRecordIds` into
 * the leading `windowLimit` slots (ordered by citation priority so primary/current evidence fits
 * even under a tight token budget) while returning the same order when all citations already fit.
 */
function promoteResolvedCitations<T extends { readonly record: MemoryRecord }>(
  results: readonly T[],
  citedRecordIds: readonly string[],
  windowLimit: number
): T[] {
  if (windowLimit <= 0 || windowLimit >= results.length || citedRecordIds.length === 0) {
    return [...results];
  }
  const inWindow = results.slice(0, windowLimit);
  const beyond = results.slice(windowLimit);
  const inWindowIds = new Set(inWindow.map((row) => row.record.id));
  const beyondById = new Map<string, T>();
  for (const row of beyond) {
    if (!beyondById.has(row.record.id)) beyondById.set(row.record.id, row);
  }
  const toPromote: T[] = [];
  const promotedIds = new Set<string>();
  for (const id of citedRecordIds) {
    if (inWindowIds.has(id) || promotedIds.has(id)) continue;
    const hit = beyondById.get(id);
    if (hit !== undefined) {
      toPromote.push(hit);
      promotedIds.add(id);
      if (toPromote.length >= windowLimit) break;
    }
  }
  if (toPromote.length === 0) return [...results];

  const citedPriority = new Map<string, number>();
  citedRecordIds.forEach((id, idx) => {
    if (!citedPriority.has(id)) citedPriority.set(id, idx);
  });
  const windowCited = inWindow.filter((row) => citedPriority.has(row.record.id));
  const windowUncited = inWindow.filter((row) => !citedPriority.has(row.record.id));
  const allCited = [...windowCited, ...toPromote].sort(
    (a, b) => (citedPriority.get(a.record.id) ?? Number.MAX_SAFE_INTEGER) - (citedPriority.get(b.record.id) ?? Number.MAX_SAFE_INTEGER)
  );
  const keptCited = allCited.slice(0, windowLimit);
  const overflowCited = allCited.slice(windowLimit);
  const keptUncitedCount = Math.max(0, windowLimit - keptCited.length);
  const keptUncited = windowUncited.slice(0, keptUncitedCount);
  const displacedUncited = windowUncited.slice(keptUncitedCount);
  const remainingBeyond = beyond.filter((row) => !promotedIds.has(row.record.id));
  return [...keptCited, ...keptUncited, ...overflowCited, ...displacedUncited, ...remainingBeyond];
}

/**
 * Opt-in assembly-time fact resolution (default OFF). Runs the injectable extractor over admitted
 * pack entries (or reuses a pre-pack candidate-pool resolution, re-projecting deterministically if
 * a finite budget trimmed entries), routes by query intent (current vs history/aggregate), and
 * attaches `resolvedFacts` only if it fits `pack.tokenBudget`. Off or empty returns `pack` untouched.
 */
async function withFactResolution(
  pack: ContextPack,
  request: ContextAssemblyRequest,
  preResolved?: ResolvedFactsResult | null,
  plan?: FactResolveSectionPlan
): Promise<ContextPack> {
  if (!factResolveEnabled(request)) return pack;
  const extractor = enabledFactResolveExtractor(request);
  if (extractor === undefined) return { ...pack, resolvedFactsSkipped: "no-model" as const };
  if (strictAbstentionNoSupport.has(request)) {
    const prev = factResolveState.get(request);
    if (prev?.diagnostics !== undefined) {
      factResolveState.set(request, { ...prev, diagnostics: { ...prev.diagnostics, resolvedFactsPresent: false } });
    }
    return plan !== undefined ? attachResolvedFactsSection(pack, plan, true) : withoutNewestWinsWording(pack);
  }
  if (plan !== undefined) return attachResolvedFactsSection(pack, plan);
  const evidence = recalledEntries(pack.entries).map(({ record }) => record);
  if (evidence.length === 0) return withoutNewestWinsWording(pack);
  const multiHopSteps = factResolveState.get(request)?.steps;
  let resolved: ResolvedFactsResult | undefined;
  if (preResolved === null) {
    return withoutNewestWinsWording(pack);
  } else if (preResolved !== undefined) {
    const inPack = new Set(evidence.map((record) => record.id));
    const packRecords = evidence;
    if (preResolved.citedRecordIds.every((id) => inPack.has(id))) {
      resolved = preResolved;
    } else if (multiHopSteps !== undefined && multiHopSteps.length >= 2) {
      resolved = reprojectMultiHopResolvedFacts({ steps: multiHopSteps, records: packRecords });
    } else {
      resolved = resolveExtractedFactClaims({
        query: pack.query,
        records: packRecords,
        claims: preResolved.extractedClaims,
        ...(preResolved.model === undefined ? {} : { model: preResolved.model })
      });
    }
  } else {
    resolved = await resolveRecalledFacts({
      query: pack.query,
      records: evidence,
      extractor,
      ...(ownField(request.input, "signal") === undefined ? {} : { signal: ownField(request.input, "signal")! })
    });
  }
  if (resolved === undefined) return withoutNewestWinsWording(pack);
  const withoutChars = renderContextPackForBudget(pack).length;
  const totalFor = (text: string): number => {
    const withChars = renderContextPackForBudget({ ...pack, resolvedFacts: text }).length;
    return ownField(pack, "derivedNotes") === undefined
      ? Math.ceil(withChars / 4)
      : pack.totalEstimatedTokens + Math.ceil((withChars - withoutChars) / 4);
  };
  let chosen = resolved;
  let totalEstimatedTokens = totalFor(chosen.text);
  if (Number.isFinite(pack.tokenBudget) && totalEstimatedTokens > pack.tokenBudget && multiHopSteps !== undefined && multiHopSteps.length >= 2) {
    const compact = fitMultiHopResolvedFacts(
      multiHopSteps,
      evidence,
      (candidate) => totalFor(candidate.text) <= pack.tokenBudget
    );
    if (compact !== undefined) {
      chosen = compact;
      totalEstimatedTokens = totalFor(chosen.text);
    }
  }
  const { version: _dropped, ...bare } = pack;
  if (Number.isFinite(pack.tokenBudget) && totalEstimatedTokens > pack.tokenBudget) {
    const reported = { ...bare, resolvedFactsOmitted: "budget" as const };
    return withoutNewestWinsWording({ ...reported, version: createContextPackVersion(reported) });
  }
  const augmented = {
    ...bare,
    resolvedFacts: fenceUntrustedMemorySection(chosen.text),
    totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0 })
  };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

// ---- resolved facts kept under a token budget (factResolve on only) ----
// Declared at the end so that no line above moves (the docs cite this file by line number).

import { trimResolvedFacts } from "@omega/memory/machinery";

export interface ContextAssemblyOptions {
  /**
   * The largest share of a finite token budget the resolved-facts section may take when `factResolve` is on
   * (default `0.25`). The section's tokens are reserved before memory rows are packed, so rows fill the rest;
   * a section larger than the share drops its lowest-priority groups (`resolvedFactsTrimmed`) and is dropped
   * whole (`resolvedFactsOmitted: "budget"`) only when not even one group fits. Own data number in `(0, 1]`;
   * any other value uses the default. Ignored when `factResolve` is off or the budget is not finite.
   * @default 0.25
   */
  readonly factResolveBudgetShare?: number;
  /**
   * Opt-in maximum number of bounded fact-resolution hops including Hop 1 (default `1` = single-hop,
   * hard ceiling `3`). Own positive integer data only; assembly-only (never forwarded to store search).
   * @default 1
   */
  readonly factResolveMaxHops?: number;
  /**
   * Opt-in total wall-clock timeout in milliseconds across bounded multi-hop fact resolution
   * (default `8000` when multi-hop is active, clamped `[10, 30000]`). Own finite positive number only.
   */
  readonly factResolveTimeoutMs?: number;
  /**
   * Opt-in Hop-1 bridge completeness check (default `false`). When true with `factResolveMaxHops >= 2`,
   * runs one targeted store.search for `${bridgeSubject} ${bridgeAttribute}` before bridging so compound-query
   * dilution cannot bridge on a stale update. Own boolean data only; assembly-only.
   */
  /** Opt-in: when `"updates-and-conflicts"`, omit the resolved-facts banner when no update, conflict, history, or multi-hop chain was detected (preserving citation promotion while preventing abstention/broad-recall short-circuiting). */
  readonly factResolveMode?: "all" | "updates-and-conflicts";
  readonly factResolveVerifyBridge?: boolean;
  /**
   * Optional value-free diagnostics callback invoked after fact resolution completes. Receives strictly
   * counts, booleans, enum `stopReason`, and latency (zero query text, record content, or extracted values).
   */
  readonly onFactResolveDiagnostics?: (diagnostics: MultiHopFactResolveDiagnostics) => void;
  /**
   * Unified opt-in observational-memory preset composing C+ (`factResolveMaxHops: 2`), session digests
   * with hierarchical reflector, standing directives, update wording, extended pack forms, and wide budget
   * options. Default OFF (byte-identical when omitted, `false`, inherited, or an accessor).
   * @default false
   */
  readonly observationalMemory?: boolean | ObservationalMemoryPresetInput;
}

export interface MemoryRecallDetail {
  /** Value-free fact-resolution counters and termination status (present only when `factResolve` ran). */
  readonly factResolve?: MultiHopFactResolveDiagnostics;
}

/** The default share of a finite token budget the resolved-facts section may take. */
const DEFAULT_FACT_RESOLVE_BUDGET_SHARE = 0.25;
const MAX_ASSEMBLY_FACT_RESOLVE_HOPS = 3;
const MIN_ASSEMBLY_FACT_RESOLVE_TIMEOUT_MS = 10;
const MAX_ASSEMBLY_FACT_RESOLVE_TIMEOUT_MS = 90_000;

/** The resolved-facts section planned before the pack is built: present only with factResolve on, claims and a finite budget. */
interface FactResolveSectionPlan {
  /** The pack's token budget; rows are packed into it less the section's reserved tokens. */
  readonly fullBudget: number;
  /** Absent when not even one group fits the share: the section is dropped as `resolvedFactsOmitted: "budget"`. */
  readonly section?: PlannedResolvedFactsSection;
}

interface PlannedResolvedFactsSection {
  readonly fullBudget: number;
  /** The section trimmed to its share, resolved once over the candidate records before the pack was built. */
  readonly resolved: ResolvedFactsResult;
  /** The candidate records `resolved` was resolved over, in rank order (its groups re-resolve over the same list). */
  readonly records: readonly MemoryRecord[];
  /** Groups dropped to fit the share. */
  readonly dropped: number;
  /** The share of `fullBudget` the section may take, in tokens. */
  readonly capTokens: number;
  /** Multi-hop step metadata preserved for pure, zero-call re-projection on budget trim. */
  readonly steps?: readonly ResolvedFactStep[];
}

interface FactResolveRequestState {
  readonly steps?: readonly ResolvedFactStep[];
  readonly diagnostics?: MultiHopFactResolveDiagnostics;
}

/** Whether the contract carries the newest-wins wording: false once the planned section is known not to attach. */
const factResolveWording = new WeakMap<ContextAssemblyRequest, boolean>();
/** Multi-hop steps and value-free diagnostics carried across pack assembly stages for one request. */
const factResolveState = new WeakMap<ContextAssemblyRequest, FactResolveRequestState>();
/** Requests whose optional per-entry JSON `memoryAnswerBasis` rows were deferred to run after `withFactResolution` (F4). */
const factResolveBasisDeferred = new WeakSet<ContextAssemblyRequest>();
/** Requests where `strictAbstention` determined `grounded-no-support`, suppressing any resolved-facts banner. */
const strictAbstentionNoSupport = new WeakSet<ContextAssemblyRequest>();

function factResolveWordingOn(request: ContextAssemblyRequest): boolean {
  return factResolveWording.get(request) ?? true;
}

/** Own data `factResolveBudgetShare` in `(0, 1]`, else the default share. */
function factResolveBudgetShareFor(request: ContextAssemblyRequest): number {
  const raw = ownDataValue(request.options, "factResolveBudgetShare");
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : DEFAULT_FACT_RESOLVE_BUDGET_SHARE;
}

/** Own-data positive integer check for `factResolveMaxHops`: returns `1` unless own finite integer >= 2, clamped to `3`. */
function factResolveMaxHopsFor(request: ContextAssemblyRequest): number {
  const fromOptions = ownDataValue(request.options, "factResolveMaxHops");
  const raw = fromOptions !== undefined ? fromOptions : ownDataValue(ownDataRetrieval(request.agent.memory), "factResolveMaxHops");
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 2) return 1;
  return Math.min(MAX_ASSEMBLY_FACT_RESOLVE_HOPS, raw);
}

/** Own-data positive finite number check for `factResolveTimeoutMs`, clamped `[10, 30000]`. */
function factResolveTimeoutMsFor(request: ContextAssemblyRequest): number | undefined {
  const fromOptions = ownDataValue(request.options, "factResolveTimeoutMs");
  const raw = fromOptions !== undefined ? fromOptions : ownDataValue(ownDataRetrieval(request.agent.memory), "factResolveTimeoutMs");
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.max(MIN_ASSEMBLY_FACT_RESOLVE_TIMEOUT_MS, Math.min(MAX_ASSEMBLY_FACT_RESOLVE_TIMEOUT_MS, Math.floor(raw)));
}

function factResolveUpdatesAndConflictsOnlyFor(request: ContextAssemblyRequest): boolean {
  const fromOptions = ownDataValue(request.options, "factResolveMode");
  if (fromOptions !== undefined) return fromOptions === "updates-and-conflicts";
  return ownDataValue(ownDataRetrieval(request.agent.memory), "factResolveMode") === "updates-and-conflicts";
}

function factResolveVerifyBridgeFor(request: ContextAssemblyRequest): boolean {
  const fromOptions = ownDataValue(request.options, "factResolveVerifyBridge");
  if (fromOptions !== undefined) return fromOptions === true;
  return ownDataValue(ownDataRetrieval(request.agent.memory), "factResolveVerifyBridge") === true;
}

/** Own-data callable check for `onFactResolveDiagnostics`. */
function factResolveDiagnosticsCallbackFor(
  request: ContextAssemblyRequest
): ((diagnostics: MultiHopFactResolveDiagnostics) => void) | undefined {
  const raw = ownDataValue(request.options, "onFactResolveDiagnostics");
  return typeof raw === "function" ? (raw as (diagnostics: MultiHopFactResolveDiagnostics) => void) : undefined;
}

/** Value-free recall-detail extension when fact resolution ran on this request. */
function factResolveDetailFor(request: ContextAssemblyRequest): { readonly factResolve?: MultiHopFactResolveDiagnostics } {
  const diagnostics = factResolveState.get(request)?.diagnostics;
  return diagnostics === undefined ? {} : { factResolve: diagnostics };
}

/** True when a grounded multi-hop chain (`steps.length >= 2`) has every step's primary record in `entries`. */
function hasGroundedMultiHopSupport(request: ContextAssemblyRequest, entries: ContextPack["entries"]): boolean {
  const steps = factResolveState.get(request)?.steps;
  if (steps === undefined || steps.length < 2) return false;
  const inPack = new Set(entries.map(({ record }) => record.id));
  return steps.every((step) => {
    const primaryId = step.resolved.citedRecordIds[0];
    return primaryId !== undefined && inPack.has(primaryId);
  });
}

/** Try deterministic zero-call compaction modes (`none` -> `bridge-only` -> `all-current`) for a multi-hop chain. */
function fitMultiHopResolvedFacts(
  steps: readonly ResolvedFactStep[],
  records: readonly MemoryRecord[],
  fits: (candidate: ResolvedFactsResult) => boolean
): ResolvedFactsResult | undefined {
  for (const compactSuperseded of ["none", "bridge-only", "all-current"] as const) {
    const candidate = reprojectMultiHopResolvedFacts({ steps, records, compactSuperseded });
    if (candidate !== undefined && fits(candidate)) return candidate;
  }
  return undefined;
}

/**
 * F4: append optional per-entry JSON `memoryAnswerBasis` rows after `withFactResolution`
 * using only leftover `pack.tokenBudget`, so greedy basis rows never evict `resolvedFacts`.
 */
function appendDeferredMemoryAnswerBasis(pack: ContextPack, request: ContextAssemblyRequest): ContextPack {
  if (!factResolveBasisDeferred.has(request)) return pack;
  const policy = ownField(pack, "answerPolicy");
  if (typeof policy !== "string" || pack.entries.length === 0) return pack;
  let content = policy;
  let renderedChars = renderContextPackForBudget(pack).length;
  const hasDerivedNotes = ownField(pack, "derivedNotes") !== undefined;
  let addedChars = 0;
  let appended = false;
  for (const { citation, record } of recalledEntries(pack.entries)) {
    const row = JSON.stringify({ citation, ...memoryAnswerBasis(record) });
    if (row.length > 2048) continue;
    const nextChars = renderedChars + 1 + row.length;
    const nextTokens = hasDerivedNotes
      ? pack.totalEstimatedTokens + Math.ceil((addedChars + 1 + row.length) / 4)
      : Math.ceil(nextChars / 4);
    if (Number.isFinite(pack.tokenBudget) && nextTokens > pack.tokenBudget) continue;
    content += `\n${row}`;
    renderedChars = nextChars;
    addedChars += 1 + row.length;
    appended = true;
  }
  if (!appended) return pack;
  const { version: _dropped, ...bare } = pack;
  const renderedPack = { ...bare, answerPolicy: content };
  const totalEstimatedTokens = hasDerivedNotes
    ? pack.totalEstimatedTokens + Math.ceil(addedChars / 4)
    : Math.ceil(renderContextPackForBudget({ ...renderedPack, version: pack.version }).length / 4);
  const augmented = {
    ...renderedPack,
    totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0 })
  };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

/** Finalize and emit strictly value-free diagnostics after `withFactResolution` completes. */
function emitFactResolveDiagnostics(request: ContextAssemblyRequest, pack: ContextPack): ContextPack {
  const state = factResolveState.get(request);
  if (state?.diagnostics === undefined) return pack;
  const finalDiagnostics: MultiHopFactResolveDiagnostics = {
    ...state.diagnostics,
    resolvedFactsPresent: ownDataValue(pack, "resolvedFacts") !== undefined,
    ...(ownDataValue(pack, "resolvedFactsOmitted") === "budget" ? { resolvedFactsOmitted: "budget" as const } : {})
  };
  factResolveState.set(request, { ...state, diagnostics: finalDiagnostics });
  const cb = factResolveDiagnosticsCallbackFor(request);
  if (cb !== undefined) {
    try {
      cb(finalDiagnostics);
    } catch {
      // Telemetry callbacks must never fail pack assembly.
    }
  }
  return pack;
}

/** Read erased record IDs from a store when it exposes `erasedIds()` (for erasure-safe digest reflection). */
function storeErasedIdsFor(memory: MemoryStore): ReadonlySet<string> | undefined {
  const candidate = (memory as unknown as { erasedIds?: unknown }).erasedIds;
  const fn = ownDataValue(memory, "erasedIds") ?? (typeof candidate === "function" ? candidate : undefined);
  if (typeof fn !== "function") return undefined;
  try {
    const raw = (fn as () => unknown).call(memory);
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const ids = new Set<string>();
    for (const item of raw) {
      if (typeof item === "string" && item.length > 0) ids.add(item);
      else if (item !== null && typeof item === "object" && typeof ownDataValue(item, "id") === "string") {
        ids.add(ownDataValue(item, "id") as string);
      }
    }
    return ids.size > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

/** The tokens a resolved-facts section adds as its own text (one joining newline included). */
function resolvedFactsSectionTokens(text: string): number {
  return Math.ceil((text.length + 1) / 4);
}

/**
 * With factResolve on and an extractor: resolve once over the candidate records before the pack is budgeted
 * (`factResolveCandidateLimit`, else the pack's entry limit, else every recalled row), running bounded
 * multi-hop lookup when `factResolveMaxHops >= 2`, then, under a finite budget, plan the section:
 * trimmed/compacted to its share of the budget, or dropped when not even one group fits.
 */
async function prepareFactResolveSection<T extends { readonly record: MemoryRecord }>(
  request: ContextAssemblyRequest,
  results: T[],
  query: string,
  extractor: FactResolveExtractor,
  resolveCandidateLimit: number | undefined,
  windowLimit: number | undefined,
  fullBudget: number,
  signal: AbortSignal | undefined,
  primaryQuery?: MemoryQuery,
  fallbackMode?: MemoryRetrievalPolicy["mode"]
): Promise<{ readonly preResolved: ResolvedFactsResult | null; readonly results: T[]; readonly plan?: FactResolveSectionPlan }> {
  const maxHops = factResolveMaxHopsFor(request);
  const timeoutMs = factResolveTimeoutMsFor(request);
  const candidateLimit = resolveCandidateLimit ?? windowLimit ?? results.length;

  let resolved: ResolvedFactsResult | null;
  let mergedResults: T[];
  let steps: readonly ResolvedFactStep[] | undefined;
  let diagnostics: MultiHopFactResolveDiagnostics | undefined;

  if (maxHops >= 2 || factResolveDiagnosticsCallbackFor(request) !== undefined || timeoutMs !== undefined) {
    const effectiveQuery: MemoryQuery = primaryQuery ?? {
      text: query,
      scopes: request.agent.memory?.scopes ?? ["user"],
      limit: candidateLimit
    };
    const mh = await resolveMultiHopFacts({
      store: request.memory,
      query: effectiveQuery,
      initialResults: results as unknown as readonly MemorySearchResult[],
      extractor,
      maxHops,
      candidateLimit,
      ...(factResolveVerifyBridgeFor(request) ? { verifyBridge: true } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal === undefined ? {} : { signal }),
      ...(fallbackMode === undefined ? {} : { fallbackMode })
    });
    resolved = mh.resolved ?? null;
    mergedResults = mh.results as unknown as T[];
    steps = mh.steps.length > 0 ? mh.steps : undefined;
    diagnostics = mh.diagnostics;

    // MH-3: ALWAYS promote resolved citations when multi-hop resolved or when bounded by windowLimit.
    if (resolved !== null && resolved.citedRecordIds.length > 0) {
      if (steps !== undefined && steps.length >= 2) {
        mergedResults = citedRowsFirst(mergedResults, resolved.citedRecordIds);
      } else if (windowLimit !== undefined && windowLimit < mergedResults.length) {
        mergedResults = promoteResolvedCitations(mergedResults, resolved.citedRecordIds, windowLimit);
      }
    }
  } else {
    const pool = await preResolveFactCandidates(results, query, extractor, candidateLimit, windowLimit, signal);
    resolved = pool.preResolved;
    mergedResults = pool.results;
  }

  const records = mergedResults.slice(0, Math.max(candidateLimit, resolved?.citedRecordIds.length ?? 0)).map(({ record }) => record);
  if (resolved !== null && factResolveUpdatesAndConflictsOnlyFor(request)) {
    const hasResolutionValue =
      (steps !== undefined && steps.length >= 2) ||
      resolved.groups.some((g) =>
        g.contested ||
        g.superseded.length > 0 ||
        (g.intent === "history" && new Set(g.history.map((c) => c.value.trim().toLowerCase())).size >= 2)
      );
    if (!hasResolutionValue) {
      resolved = null;
    } else if (windowLimit === undefined && resolved.citedRecordIds.length > 0) {
      mergedResults = citedRowsFirst(mergedResults, resolved.citedRecordIds);
    }
  }
  if (resolved === null) {
    factResolveWording.set(request, false);
    if (diagnostics !== undefined || steps !== undefined) {
      factResolveState.set(request, {
        ...(steps === undefined ? {} : { steps }),
        ...(diagnostics === undefined ? {} : { diagnostics: { ...diagnostics, resolvedFactsPresent: false } })
      });
    }
    return { preResolved: null, results: mergedResults };
  }

  if (typeof fullBudget !== "number" || !Number.isFinite(fullBudget)) {
    if (diagnostics !== undefined || steps !== undefined) {
      factResolveState.set(request, {
        ...(steps === undefined ? {} : { steps }),
        ...(diagnostics === undefined ? {} : { diagnostics: { ...diagnostics, resolvedFactsPresent: true } })
      });
    }
    return { preResolved: resolved, results: mergedResults };
  }

  const capTokens = Math.floor(Math.max(0, fullBudget) * factResolveBudgetShareFor(request));
  let fit: { readonly resolved: ResolvedFactsResult; readonly dropped: number } | undefined;
  if (steps !== undefined && steps.length >= 2) {
    const compacted = fitMultiHopResolvedFacts(steps, records, (candidate) => resolvedFactsSectionTokens(candidate.text) <= capTokens);
    if (compacted !== undefined) {
      fit = { resolved: compacted, dropped: 0 };
    } else {
      const compactAll = reprojectMultiHopResolvedFacts({ steps, records, compactSuperseded: "all-current" }) ?? resolved;
      fit = trimResolvedFacts({ query, records, resolved: compactAll, fits: (candidate) => resolvedFactsSectionTokens(candidate.text) <= capTokens });
    }
  } else {
    fit = trimResolvedFacts({ query, records, resolved, fits: (candidate) => resolvedFactsSectionTokens(candidate.text) <= capTokens });
  }

  factResolveWording.set(request, fit !== undefined);
  if (diagnostics !== undefined || steps !== undefined) {
    factResolveState.set(request, {
      ...(steps === undefined ? {} : { steps }),
      ...(diagnostics === undefined
        ? {}
        : {
            diagnostics: {
              ...diagnostics,
              resolvedFactsPresent: fit !== undefined,
              ...(fit === undefined ? { resolvedFactsOmitted: "budget" as const } : {})
            }
          })
    });
  }

  return {
    preResolved: resolved,
    results: mergedResults,
    plan: {
      fullBudget,
      ...(fit === undefined
        ? {}
        : {
            section: {
              fullBudget,
              resolved: fit.resolved,
              records,
              dropped: fit.dropped,
              capTokens,
              ...(steps === undefined ? {} : { steps })
            }
          })
    }
  };
}

/**
 * Pack memory rows into the budget less the planned section's tokens. When a record the section cites is
 * left out, the cited records move ahead of uncited rows and the rows are packed again (also with no entry
 * limit, on the budget-first path). The reservation grows by any overrun the section's header and row
 * sequence labels add, so rows plus section fit the budget.
 */
function buildWithResolvedSection<T extends { readonly record: MemoryRecord }>(
  blocks: ContextPackBlockEntry[],
  buildRows: (blocks: ContextPackBlockEntry[], rows: T[], rowBudget: number) => ContextPack,
  results: T[],
  section: PlannedResolvedFactsSection
): ContextPack {
  const { fullBudget, resolved } = section;
  let reserve = resolvedFactsSectionTokens(resolved.text);
  let rows = results;
  let pack = buildRows(blocks, rows, fullBudget - reserve);
  const inPack = new Set(pack.entries.map(({ record }) => record.id));
  const recalled = new Set(results.map(({ record }) => record.id));
  if (resolved.citedRecordIds.some((id) => !inPack.has(id) && recalled.has(id))) {
    rows = citedRowsFirst(results, resolved.citedRecordIds);
    pack = buildRows(blocks, rows, fullBudget - reserve);
  }
  for (let round = 0; round < 3; round += 1) {
    const overrun = Math.ceil(renderContextPackForBudget({ ...pack, resolvedFacts: resolved.text }).length / 4) - fullBudget;
    if (overrun <= 0) break;
    reserve += overrun;
    pack = buildRows(blocks, rows, fullBudget - reserve);
  }
  return pack;
}

/** The rows the section cites, in citation order (current evidence first), ahead of the uncited rows in rank order. */
function citedRowsFirst<T extends { readonly record: MemoryRecord }>(results: readonly T[], citedRecordIds: readonly string[]): T[] {
  const byId = new Map<string, T>();
  for (const row of results) if (!byId.has(row.record.id)) byId.set(row.record.id, row);
  const cited: T[] = [];
  const moved = new Set<string>();
  for (const id of citedRecordIds) {
    const row = byId.get(id);
    if (row === undefined || moved.has(id)) continue;
    cited.push(row);
    moved.add(id);
  }
  return [...cited, ...results.filter((row) => !moved.has(row.record.id))];
}

/**
 * Attach the planned section to the finished pack and report the full token budget. A section citing a record
 * the pack left out is re-resolved over the pack's records from the same claims (no second extractor call); a
 * section that overruns its share or the budget drops its lowest-priority groups (or compacts multi-hop
 * superseded previews first); with no group left the section is dropped as `resolvedFactsOmitted: "budget"`
 * and the contract keeps its default wording.
 */
function attachResolvedFactsSection(pack: ContextPack, plan: FactResolveSectionPlan, suppress = false): ContextPack {
  const { version: _dropped, ...bare } = pack;
  const fullBudget = plan.fullBudget;
  const withFullBudget = (extra: Partial<ContextPack>): ContextPack => {
    const next = {
      ...bare,
      tokenBudget: fullBudget,
      ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Math.max(0, pack.totalEstimatedTokens - fullBudget) }),
      ...extra
    };
    return withoutNewestWinsWording({ ...next, version: createContextPackVersion(next) });
  };
  if (suppress) return withFullBudget({});
  const section = plan.section;
  if (section === undefined) return withFullBudget({ resolvedFactsOmitted: "budget" });
  const packRecords = recalledEntries(pack.entries).map(({ record }) => record);
  if (packRecords.length === 0) return withFullBudget({});
  const inPack = new Set(packRecords.map((record) => record.id));
  const withoutChars = renderContextPackForBudget(pack).length;
  const totalWith = (text: string): number => {
    const withChars = renderContextPackForBudget({ ...pack, resolvedFacts: text }).length;
    return ownField(pack, "derivedNotes") === undefined ? Math.ceil(withChars / 4) : pack.totalEstimatedTokens + Math.ceil((withChars - withoutChars) / 4);
  };
  const fitsFinal = (candidate: ResolvedFactsResult): boolean =>
    resolvedFactsSectionTokens(candidate.text) <= section.capTokens && totalWith(candidate.text) <= fullBudget;

  const reproject = !section.resolved.citedRecordIds.every((id) => inPack.has(id));
  if (section.steps !== undefined && section.steps.length >= 2) {
    const candidateRecords = reproject ? packRecords : section.records;
    const fitted = !reproject && fitsFinal(section.resolved)
      ? section.resolved
      : fitMultiHopResolvedFacts(section.steps, candidateRecords, fitsFinal);
    if (fitted !== undefined) {
      const totalEstimatedTokens = totalWith(fitted.text);
      const augmented = {
        ...bare,
        tokenBudget: fullBudget,
        resolvedFacts: fitted.text,
        ...(section.dropped > 0 ? { resolvedFactsTrimmed: section.dropped } : {}),
        totalEstimatedTokens,
        ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Math.max(0, totalEstimatedTokens - fullBudget) })
      };
      return { ...augmented, version: createContextPackVersion(augmented) };
    }
    const compactAll = reprojectMultiHopResolvedFacts({ steps: section.steps, records: packRecords, compactSuperseded: "all-current" });
    if (compactAll === undefined) return withFullBudget({ resolvedFactsOmitted: "budget" });
    const trimFit = trimResolvedFacts({ query: pack.query, records: packRecords, resolved: compactAll, fits: fitsFinal });
    if (trimFit === undefined) return withFullBudget({ resolvedFactsOmitted: "budget" });
    const dropped = section.dropped + trimFit.dropped;
    const totalEstimatedTokens = totalWith(trimFit.resolved.text);
    const augmented = {
      ...bare,
      tokenBudget: fullBudget,
      resolvedFacts: trimFit.resolved.text,
      ...(dropped > 0 ? { resolvedFactsTrimmed: dropped } : {}),
      totalEstimatedTokens,
      ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Math.max(0, totalEstimatedTokens - fullBudget) })
    };
    return { ...augmented, version: createContextPackVersion(augmented) };
  }

  const resolved = reproject
    ? resolveExtractedFactClaims({
        query: pack.query,
        records: packRecords,
        claims: section.resolved.extractedClaims,
        ...(section.resolved.model === undefined ? {} : { model: section.resolved.model })
      })
    : section.resolved;
  if (resolved === undefined) return withFullBudget({ resolvedFactsOmitted: "budget" });
  const fit = trimResolvedFacts({
    query: pack.query,
    records: reproject ? packRecords : section.records,
    resolved,
    fits: fitsFinal
  });
  if (fit === undefined) return withFullBudget({ resolvedFactsOmitted: "budget" });
  const dropped = section.dropped + fit.dropped;
  const totalEstimatedTokens = totalWith(fit.resolved.text);
  const augmented = {
    ...bare,
    tokenBudget: fullBudget,
    resolvedFacts: fit.resolved.text,
    ...(dropped > 0 ? { resolvedFactsTrimmed: dropped } : {}),
    totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Math.max(0, totalEstimatedTokens - fullBudget) })
  };
  return { ...augmented, version: createContextPackVersion(augmented) };
}

/** The contract line that differs with `sameSourceNewestWins`, and the line it replaces. */
const NEWEST_WINS_CONTRACT_LINES = ((): { readonly on: string; readonly off: string } => {
  const on = memoryAnswerContract("factual-recall", false, { sameSourceNewestWins: true }).split("\n");
  const off = memoryAnswerContract("factual-recall").split("\n");
  const index = on.findIndex((line, at) => line !== off[at]);
  return { on: on[index] ?? "", off: off[index] ?? "" };
})();

/** The pack with the contract's default wording when the resolved-facts section is not attached; a pack without the newest-wins line is returned as is. */
function withoutNewestWinsWording(pack: ContextPack): ContextPack {
  const policy = ownField(pack, "answerPolicy");
  const { on, off } = NEWEST_WINS_CONTRACT_LINES;
  if (typeof policy !== "string" || on.length === 0 || !policy.includes(on)) return pack;
  const answerPolicy = policy.replace(on, off);
  const saved = Math.ceil(renderContextPackForBudget(pack).length / 4) - Math.ceil(renderContextPackForBudget({ ...pack, answerPolicy }).length / 4);
  const totalEstimatedTokens = Math.max(0, pack.totalEstimatedTokens - saved);
  const { version: _dropped, ...bare } = pack;
  const next = {
    ...bare,
    answerPolicy,
    totalEstimatedTokens,
    ...(pack.overflowTokens === undefined ? {} : { overflowTokens: Number.isFinite(pack.tokenBudget) ? Math.max(0, totalEstimatedTokens - pack.tokenBudget) : 0 })
  };
  return { ...next, version: createContextPackVersion(next) };
}

// ---------------------------------------------------------------------------
// Unified Opt-In Observational Memory Preset (`resolveObservationalMemoryOptions`)
// ---------------------------------------------------------------------------

/** Configuration for the unified opt-in `observationalMemory` preset (default OFF). */
export interface ObservationalMemoryPresetInput {
  /** Explicitly toggle the preset. Default `true` when passing a config object; `false` disables all options. */
  readonly enabled?: boolean;
  /** Enable answer-time structured fact resolution (default `true`; `"auto"` activates automatically when timeline compression ratio exceeds threshold or reflected epochs exist; `false` disables for pure zero-extractor mode). */
  readonly factResolve?: boolean | "auto";
  /** Timeline compression ratio (`rawTurnTokens / digestReserve`) threshold when `factResolve: "auto"`. @default 8 */
  readonly factResolveCompressionThreshold?: number;
  /** Reasoning presentation mode when `reasonOverMemories` is active: `"hidden"` (default) or `"brief-grounded"`. */
  readonly reasoningMode?: "hidden" | "brief-grounded";
  /** Maximum multi-hop resolution hops (default `2`, clamped `[1, 3]`). */
  readonly factResolveMaxHops?: number;
  /** Candidate pool limit for fact resolution (default `24`, clamped `[1, 64]`). */
  readonly factResolveCandidateLimit?: number;
  /** Wall-clock timeout in milliseconds for multi-hop resolution (clamped `[10, 30000]`). */
  readonly factResolveTimeoutMs?: number;
  /** Opt-in Hop-1 bridge completeness check before Hop-2 (default `false`). */
  /** Opt-in: when `"updates-and-conflicts"`, omit the resolved-facts banner when no update, conflict, history, or multi-hop chain was detected (preserving citation promotion while preventing abstention/broad-recall short-circuiting). */
  readonly factResolveMode?: "all" | "updates-and-conflicts";
  readonly factResolveVerifyBridge?: boolean;
  /** Optional injectable fact-resolve extractor callback. */
  readonly factResolveExtractor?: FactResolveExtractor;
  /** Optional value-free diagnostics callback for fact resolution. */
  readonly onFactResolveDiagnostics?: (diagnostics: MultiHopFactResolveDiagnostics) => void;
  /** Token budget share reserved for session digests (default `0.25`, or `0.45` when `sessionDigestMode: "always"`). */
  readonly sessionDigestShare?: number;
  /** Attachment mode for session digests: `"question-gated"` (default) or `"always"`. */
  readonly sessionDigestMode?: "question-gated" | "always";
  /** Enable hierarchical epoch reflector for session digests (default `true`). */
  readonly sessionDigestReflector?: boolean;
  /** Enable automatic session digests on runtime writes (default `true`). */
  readonly sessionDigests?: boolean;
  /** Enable standing directives capture and section rendering (default `true`). */
  readonly standingDirectives?: boolean;
  /** Update wording for raw conversation turns (default `"latest-said-at"`, or `false` to omit). */
  readonly updateWording?: "latest-said-at" | false;
  /** Enable BM25 fallback when the store has no embedder (default `true`). */
  readonly lexicalWhenUnembedded?: boolean;
  /**
   * Keep the strict abstention answer-support gate by omitting `answerSupportCalendarWeak` and
   * `imperativePartialAnswer` (default `false` when omitted for backward compatibility).
   */
  readonly strictAbstention?: boolean;
  /**
   * Opt-in BAR-Mem active reconstructive retrieval (hippocampal backpointer zoom-in, deterministic
   * bitemporal calendar arithmetic, consolidated participant profile schema, and grounded
   * entailment/attribution verification). Default OFF.
   */
  readonly reconstructive?: boolean | BarMemAssemblyOptions;
}

/** Resolved opt-in options ready to spread onto stores, runtimes, retrieval policies, and assembly options. */
export interface ObservationalMemoryResolvedOptions {
  readonly enabled: boolean;
  readonly storeOptions: {
    readonly ingestSeq?: boolean;
    readonly lexicalWhenUnembedded?: boolean;
  };
  readonly runtimeOptions: {
    readonly conversationProvenance?: boolean;
    readonly sessionDigests?: boolean;
    readonly standingDirectives?: boolean;
    readonly standingDirectivesSection?: boolean;
  };
  readonly retrievalOptions: Partial<MemoryRetrievalPolicy>;
  readonly assemblyOptions: Partial<ContextAssemblyOptions>;
}

const EMPTY_OBSERVATIONAL_MEMORY_OPTIONS: ObservationalMemoryResolvedOptions = Object.freeze({
  enabled: false,
  storeOptions: Object.freeze({}),
  runtimeOptions: Object.freeze({}),
  retrievalOptions: Object.freeze({}),
  assemblyOptions: Object.freeze({})
});

/**
 * Resolve the unified opt-in `observationalMemory` preset into clean, composable option bags for
 * `InMemoryMemoryStore`/`FileMemoryStore`, `OmegaRuntime`, `MemoryRetrievalPolicy`, and `ContextAssemblyOptions`.
 *
 * Strictly default OFF: omitted, `false`, non-object values, `{ enabled: false }`, inherited properties,
 * and getters return empty option bags (100% byte-identical when absent).
 */
export function resolveObservationalMemoryOptions(
  preset?: boolean | ObservationalMemoryPresetInput
): ObservationalMemoryResolvedOptions {
  if (preset === undefined || preset === false || preset === null) {
    return EMPTY_OBSERVATIONAL_MEMORY_OPTIONS;
  }
  const isObject = typeof preset === "object" && !Array.isArray(preset);
  if (preset !== true && !isObject) {
    return EMPTY_OBSERVATIONAL_MEMORY_OPTIONS;
  }
  if (isObject && ownDataValue(preset, "enabled") === false) {
    return EMPTY_OBSERVATIONAL_MEMORY_OPTIONS;
  }

  const rawFactResolve = isObject ? ownDataValue(preset, "factResolve") : undefined;
  const factResolveAuto = rawFactResolve === "auto";
  const factResolveEnabled = factResolveAuto ? false : rawFactResolve !== false;
  const factResolveConfigured = factResolveEnabled || factResolveAuto;
  const rawCompressionThreshold = isObject ? ownDataValue(preset, "factResolveCompressionThreshold") : undefined;
  const factResolveCompressionThreshold = typeof rawCompressionThreshold === "number" && Number.isFinite(rawCompressionThreshold) && rawCompressionThreshold >= 1.5
    ? Math.min(100, rawCompressionThreshold)
    : undefined;
  const rawReasoningMode = isObject ? ownDataValue(preset, "reasoningMode") : undefined;
  const reasoningMode = rawReasoningMode === "brief-grounded" || rawReasoningMode === "hidden" ? rawReasoningMode : undefined;
  const rawMaxHops = isObject ? ownDataValue(preset, "factResolveMaxHops") : undefined;
  const maxHops = typeof rawMaxHops === "number" && Number.isFinite(rawMaxHops) && Number.isInteger(rawMaxHops) && rawMaxHops >= 1
    ? Math.min(MAX_ASSEMBLY_FACT_RESOLVE_HOPS, rawMaxHops)
    : 2;
  const rawCandidateLimit = isObject ? ownDataValue(preset, "factResolveCandidateLimit") : undefined;
  const candidateLimit = typeof rawCandidateLimit === "number" && Number.isFinite(rawCandidateLimit) && rawCandidateLimit >= 1
    ? Math.min(MAX_FACT_RESOLVE_CANDIDATE_LIMIT, Math.floor(rawCandidateLimit))
    : DEFAULT_MULTIHOP_CANDIDATE_LIMIT;
  const rawTimeoutMs = isObject ? ownDataValue(preset, "factResolveTimeoutMs") : undefined;
  const timeoutMs = typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
    ? Math.max(MIN_ASSEMBLY_FACT_RESOLVE_TIMEOUT_MS, Math.min(MAX_ASSEMBLY_FACT_RESOLVE_TIMEOUT_MS, Math.floor(rawTimeoutMs)))
    : undefined;
  const rawVerifyBridge = isObject ? ownDataValue(preset, "factResolveVerifyBridge") : undefined;
  const verifyBridge = rawVerifyBridge === true;
  const rawMode = isObject ? ownDataValue(preset, "factResolveMode") : undefined;
  const factResolveMode = rawMode === "updates-and-conflicts" || rawMode === "all" ? rawMode : undefined;
  const rawExtractor = isObject ? ownDataValue(preset, "factResolveExtractor") : undefined;
  const extractor = typeof rawExtractor === "function" ? (rawExtractor as FactResolveExtractor) : undefined;
  const rawOnDiag = isObject ? ownDataValue(preset, "onFactResolveDiagnostics") : undefined;
  const onDiag = typeof rawOnDiag === "function" ? (rawOnDiag as (diagnostics: MultiHopFactResolveDiagnostics) => void) : undefined;
  const rawDigestMode = isObject ? ownDataValue(preset, "sessionDigestMode") : undefined;
  const sessionDigestMode = rawDigestMode === "always" ? ("always" as const) : undefined;
  const maxShare = sessionDigestMode === "always" ? SESSION_DIGEST_ALWAYS_MAX_SHARE : SESSION_DIGEST_MAX_SHARE;
  const defaultShare = sessionDigestMode === "always" ? 0.45 : SESSION_DIGEST_MAX_SHARE;
  const rawShare = isObject ? ownDataValue(preset, "sessionDigestShare") : undefined;
  const sessionDigestShare = typeof rawShare === "number" && Number.isFinite(rawShare) && rawShare > 0
    ? Math.min(maxShare, rawShare)
    : defaultShare;
  const sessionDigestReflector = isObject ? ownDataValue(preset, "sessionDigestReflector") !== false : true;
  const sessionDigests = isObject ? ownDataValue(preset, "sessionDigests") !== false : true;
  const standingDirectives = isObject ? ownDataValue(preset, "standingDirectives") !== false : true;
  const rawUpdateWording = isObject ? ownDataValue(preset, "updateWording") : undefined;
  const updateWording = rawUpdateWording === false ? undefined : ("latest-said-at" as const);
  const lexicalWhenUnembedded = isObject ? ownDataValue(preset, "lexicalWhenUnembedded") !== false : true;
  const strictAbstention = isObject && ownDataValue(preset, "strictAbstention") === true;
  const rawReconstructive = isObject ? ownDataValue(preset, "reconstructive") : undefined;
  const reconstructive = rawReconstructive === true
    ? true
    : rawReconstructive !== null && typeof rawReconstructive === "object" && !Array.isArray(rawReconstructive) && ownDataValue(rawReconstructive, "enabled") !== false
      ? (rawReconstructive as BarMemAssemblyOptions)
      : undefined;

  const storeOptions: ObservationalMemoryResolvedOptions["storeOptions"] = {
    ingestSeq: true,
    ...(lexicalWhenUnembedded ? { lexicalWhenUnembedded: true } : {})
  };
  const runtimeOptions: ObservationalMemoryResolvedOptions["runtimeOptions"] = {
    conversationProvenance: true,
    ...(sessionDigests ? { sessionDigests: true } : {}),
    ...(standingDirectives ? { standingDirectives: true, standingDirectivesSection: true } : {})
  };
  const retrievalOptions: Partial<MemoryRetrievalPolicy> = {
    ...(factResolveEnabled
      ? {
          factResolve: true,
          factResolveMaxHops: maxHops,
          factResolveCandidateLimit: candidateLimit,
          ...(timeoutMs === undefined ? {} : { factResolveTimeoutMs: timeoutMs })
        }
      : {}),
    ingestSeqTieBreak: true,
    ingestSeqRecency: true,
    recencyAnchor: "newest-admitted",
    sessionDiversity: true,
    variantPoolFollowsLimit: true,
    boundedQueryVariants: "quality",
    temporalCoverage: true
  };
  const assemblyOptions: Partial<ContextAssemblyOptions> = {
    ...(factResolveConfigured
      ? {
          ...(factResolveEnabled ? { factResolve: true } : { factResolveAuto: true }),
          ...(factResolveCompressionThreshold === undefined ? {} : { factResolveCompressionThreshold }),
          factResolveMaxHops: maxHops,
          factResolveCandidateLimit: candidateLimit,
          ...(timeoutMs === undefined ? {} : { factResolveTimeoutMs: timeoutMs }),
          ...(factResolveMode === undefined ? {} : { factResolveMode }),
          ...(verifyBridge ? { factResolveVerifyBridge: true } : {}),
          ...(extractor === undefined ? {} : { factResolveExtractor: extractor }),
          ...(onDiag === undefined ? {} : { onFactResolveDiagnostics: onDiag })
        }
      : {}),
    ...(reasoningMode === undefined ? {} : { reasoningMode }),
    ...(reconstructive === undefined ? {} : { reconstructive }),
    ...(sessionDigests ? { sessionDigestShare } : {}),
    ...(sessionDigests && sessionDigestMode !== undefined ? { sessionDigestMode } : {}),
    ...(sessionDigests && sessionDigestReflector ? { sessionDigestReflector: true } : {}),
    ...(standingDirectives ? { standingDirectivesSection: true } : {}),
    ...(updateWording === undefined ? {} : { updateWording }),
    sessionGroupedContext: true,
    sessionGroupFallback: "utc-day",
    relativeTimeForms: "extended",
    wideAnswerBudget: true,
    ...(strictAbstention ? { strictAbstention: true } : { answerSupportCalendarWeak: true }),
    answerSupportRenderedRows: true,
    ...(strictAbstention ? {} : { imperativePartialAnswer: true })
  };

  return {
    enabled: true,
    storeOptions,
    runtimeOptions,
    retrievalOptions,
    assemblyOptions
  };
}

const observationalMemoryExpanded = new WeakSet<object>();

/**
 * Expand own-data `options.observationalMemory` onto a shallow own-descriptor copy of `request`
 * so explicit caller options always take precedence and getters are never invoked.
 * Returns `request` unchanged (byte-identical) when absent, `false`, inherited, or an accessor.
 */
function expandObservationalMemoryRequest(request: ContextAssemblyRequest): ContextAssemblyRequest {
  if (observationalMemoryExpanded.has(request) || request.options === undefined) return request;
  const raw = ownDataValue(request.options, "observationalMemory");
  if (raw === undefined || raw === false || raw === null) return request;
  const resolved = resolveObservationalMemoryOptions(raw as boolean | ObservationalMemoryPresetInput);
  if (!resolved.enabled) return request;

  const baseOptions = request.options;
  const optionDescriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(resolved.assemblyOptions)) {
    if (value !== undefined) {
      optionDescriptors[key] = { value, enumerable: true, writable: true, configurable: true };
    }
  }
  for (const key of Reflect.ownKeys(baseOptions)) {
    if (key === "observationalMemory") continue;
    const desc = Object.getOwnPropertyDescriptor(baseOptions, key);
    if (desc !== undefined) optionDescriptors[key as string] = desc;
  }
  const mergedOptions = Object.create(Object.getPrototypeOf(baseOptions), optionDescriptors) as ContextAssemblyOptions;

  const reqDescriptors = Object.getOwnPropertyDescriptors(request) as PropertyDescriptorMap;
  reqDescriptors["options"] = { value: mergedOptions, enumerable: true, writable: true, configurable: true };

  // Layer preset retrieval options underneath an existing plain retrieval policy (preserving RUNTIME_DEFAULT_RECALL when absent/assembly-only).
  const memoryPolicy = request.agent.memory;
  if (memoryPolicy !== undefined) {
    const ownRet = ownDataRetrieval(memoryPolicy);
    const proto: unknown = ownRet === undefined ? Object.prototype : Object.getPrototypeOf(ownRet);
    if (ownRet === undefined || proto === Object.prototype || proto === null) {
      const retDescriptors: PropertyDescriptorMap = {};
      if (ownRet === undefined || assemblyOnlyRetrieval(ownRet)) {
        const { limit: _defaultLimit, ...defaultProfile } = RUNTIME_DEFAULT_RECALL;
        for (const [key, value] of Object.entries(defaultProfile)) {
          retDescriptors[key] = { value, enumerable: true, writable: true, configurable: true };
        }
      }
      for (const [key, value] of Object.entries(resolved.retrievalOptions)) {
        if (value !== undefined) {
          retDescriptors[key] = { value, enumerable: true, writable: true, configurable: true };
        }
      }
      if (ownRet !== undefined) {
        for (const key of Reflect.ownKeys(ownRet)) {
          const desc = Object.getOwnPropertyDescriptor(ownRet, key);
          if (desc !== undefined) retDescriptors[key as string] = desc;
        }
      }
      const mergedRetrieval = Object.create(proto as object | null, retDescriptors);
      const memDescriptors = Object.getOwnPropertyDescriptors(memoryPolicy) as PropertyDescriptorMap;
      memDescriptors["retrieval"] = { value: mergedRetrieval, enumerable: true, writable: true, configurable: true };
      const mergedMemory = Object.create(Object.getPrototypeOf(memoryPolicy), memDescriptors);
      const agentDescriptors = Object.getOwnPropertyDescriptors(request.agent) as PropertyDescriptorMap;
      agentDescriptors["memory"] = { value: mergedMemory, enumerable: true, writable: true, configurable: true };
      reqDescriptors["agent"] = { value: Object.create(Object.getPrototypeOf(request.agent), agentDescriptors), enumerable: true, writable: true, configurable: true };
    }
  }

  const expanded = Object.create(Object.getPrototypeOf(request), reqDescriptors) as ContextAssemblyRequest;
  observationalMemoryExpanded.add(expanded);
  return expanded;
}

// ---- prompt-injection fencing for untrusted memory sections in contexts.ts ----
// Declared at the end so that no line above moves (the docs cite this file by line number).
import { fenceUntrustedMemoryData, renderFencedContextPack } from "@omega/memory/stores";
export { fenceUntrustedMemoryData, renderFencedContextPack };

const MEMORY_SECTION_LINE_NEEDS_FENCE = /<\/|<\|[^|]*|\|>|<<\/?SYS>>|\[\/?INST\]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/u;

/** Escapes any line in a derived/resolved memory section carrying tag breakouts or control tokens while leaving benign lines byte-identical. */
export function fenceUntrustedMemorySection(text: string): string {
  if (!MEMORY_SECTION_LINE_NEEDS_FENCE.test(text)) return text;
  return text.split("\n").map((line) => (MEMORY_SECTION_LINE_NEEDS_FENCE.test(line) ? fenceUntrustedMemoryData(line) : line)).join("\n");
}

const MEMORY_RECALL_CUE = /\b(?:remember|recall|memor(?:y|ies)|told\s+(?:you|me)|said\s+earlier|earlier|previous(?:ly)?|last\s+time|mentioned|discussed|my\b|mine\b|our\b|we\b|i\s+(?:told|said|asked|mentioned|prefer|like|use|work|live)|do\s+you\s+know\s+(?:my|our|who\s+my|what\s+my))\b/iu;
const WORKSPACE_FILE_REF = /\b[a-z0-9_-]+\.(?:txt|md|json|ya?ml|toml|ini|cfg|conf|csv|tsv|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|sh|sql|html|css|xml|log)\b/iu;

function isExplicitMemoryRecallQuestion(subject: string): boolean {
  const trimmed = subject.trim();
  if (trimmed.length === 0) return false;
  if (WORKSPACE_FILE_REF.test(trimmed) && !/\b(?:remember|recall|memor(?:y|ies)|told\s+you|earlier|previous(?:ly)?)\b/iu.test(trimmed)) {
    return false;
  }
  return MEMORY_RECALL_CUE.test(trimmed);
}

function shouldSkipOpenBookNoSupportContract(
  request: ContextAssemblyRequest,
  pack: ContextPack,
  configured: unknown,
  subject: string,
  gateFor: (entries: ContextPack["entries"]) => EvidenceGate | undefined
): boolean {
  if (configured !== undefined || pack.entries.length === 0) return false;
  const tags = ownDataValue(request.agent.memory, "tags");
  const isConversationChat = Array.isArray(tags) && tags.includes("conversation");
  if (!isConversationChat) return false;
  const explicitAnswerArm = (request.options !== undefined && ownDataBoolean(request.options, "answerFromRecalledEvidence") === true)
    || ownDataBoolean(ownDataRetrieval(request.agent.memory), "answerFromRecalledEvidence") === true;
  if (explicitAnswerArm) return false;
  return gateFor(pack.entries) === "grounded-no-support" && !isExplicitMemoryRecallQuestion(subject);
}

export { listAlwaysKindRecords, listLearnedStandingRules, maybeRunMemoryConsolidation, STANDING_RULE_TAGS, type AutoConsolidateOptions } from "./standing-rules-consolidation.js";
