import { imageDimensionsFromBase64, responsesImageTokenUpperBound } from "./image-token-bound.js";
import type { ContentPart, Message } from "./types.js";
import { replayedReasoningChars } from "./chat-completions-reasoning.js";

/**
 * Context-budget governor. The chat/runtime carry a growing `Message[]` history across turns with NO
 * pruning, so a long session marches toward the model's context limit and eventually blows it. This
 * primitive estimates the token load of a transcript and produces a COMPACTION PLAN — which older
 * messages to fold into a summary and which recent ones to keep verbatim — so a caller (the `/compact`
 * command, or a mid-loop auto-compactor) can replace the old span with a model-written summary.
 *
 * Pure + dependency-free: it only PLANS (estimate + partition); the caller does the actual
 * summarization model call and rewrites the history. Token estimation is a chars/4 heuristic by
 * default (overridable) — good enough to decide WHEN to compact without a tokenizer dependency.
 */

export interface ContextBudgetOptions {
  /** Soft budget in tokens; the plan flags `overBudget` when the estimate exceeds this. */
  readonly maxTokens: number;
  /** How many of the most-recent messages to keep verbatim (never summarized). Default 6. */
  readonly keepRecent?: number;
  /** Tokens per character for the estimate. Default 0.25 (≈ chars/4). */
  readonly tokensPerChar?: number;
  /** Compact even when under budget (manual `/compact`). Default false. */
  readonly force?: boolean;
}

export interface ContextCompactionPlan {
  /** Did the transcript exceed the budget (or was compaction forced)? */
  readonly overBudget: boolean;
  /** Estimated token load of the full transcript. */
  readonly estimatedTokens: number;
  /** Older messages to fold into a single summary (empty when nothing to compact). */
  readonly toSummarize: Message[];
  /** Recent messages to keep verbatim. */
  readonly keep: Message[];
}

const DEFAULT_KEEP_RECENT = 6;
const DEFAULT_TOKENS_PER_CHAR = 0.25;
const PER_MESSAGE_OVERHEAD = 4; // role/formatting tokens, roughly

export function estimateMessageTokens(message: Message, tokensPerChar = DEFAULT_TOKENS_PER_CHAR): number {
  return Math.ceil(messageChars(message) * tokensPerChar) + PER_MESSAGE_OVERHEAD;
}

export function estimateContextTokens(messages: readonly Message[], tokensPerChar = DEFAULT_TOKENS_PER_CHAR): number {
  let total = 0;
  for (const message of messages) {
    total += estimateMessageTokens(message, tokensPerChar);
  }
  return total;
}

export interface PromptOverheadInput {
  /** The agent's system prompt / instructions the provider serializes ahead of the transcript. */
  readonly instructions?: string;
  /** The tool schemas offered this turn — serialized into the provider prompt in full. */
  readonly tools?: readonly unknown[];
}

/**
 * Estimate the NON-TRANSCRIPT part of the real provider prompt: the system
 * instructions plus the serialized tool schemas. The transcript estimators above
 * deliberately measure only `Message[]`, but the provider request the model
 * actually reads is `instructions + tool schemas + messages` — for tool-loop
 * agents with rich toolsets the untracked part is routinely tens of thousands of
 * chars, so a budget that ignores it trips compaction far too late (measured
 * live 2026-07-04: transcript estimate max ~21k tokens while real prompts hit
 * p90 ≈ 145k chars ≈ 36k tokens). Callers add this to the transcript estimate
 * wherever a budget compares against the model's context window.
 *
 * Fail-soft + pure: a tool schema that cannot be stringified contributes a small
 * fixed cost instead of throwing; no tokenizer dependency (chars/4 heuristic,
 * same as the transcript estimators).
 */
export function estimatePromptOverheadTokens(
  input: PromptOverheadInput,
  tokensPerChar = DEFAULT_TOKENS_PER_CHAR
): number {
  let chars = typeof input.instructions === "string" ? input.instructions.length : 0;
  for (const tool of input.tools ?? []) {
    try {
      chars += JSON.stringify(tool)?.length ?? UNSTRINGIFIABLE_TOOL_CHARS;
    } catch {
      chars += UNSTRINGIFIABLE_TOOL_CHARS;
    }
  }
  return Math.ceil(chars * tokensPerChar);
}

/** Char cost charged for a tool schema JSON.stringify cannot serialize (circular etc.). */
const UNSTRINGIFIABLE_TOOL_CHARS = 256;

export function planContextCompaction(messages: readonly Message[], options: ContextBudgetOptions): ContextCompactionPlan {
  const tokensPerChar = options.tokensPerChar ?? DEFAULT_TOKENS_PER_CHAR;
  const keepRecent = Math.max(0, Math.floor(options.keepRecent ?? DEFAULT_KEEP_RECENT));
  const estimatedTokens = estimateContextTokens(messages, tokensPerChar);
  const overBudget = estimatedTokens > options.maxTokens;

  // Nothing to do: within budget and not forced, or too few messages to meaningfully compact.
  if ((!overBudget && !options.force) || messages.length <= keepRecent) {
    return { overBudget, estimatedTokens, toSummarize: [], keep: [...messages] };
  }
  let splitAt = messages.length - keepRecent;
  // TOOL-UNIT SAFE: never start `keep` on a tool result whose assistant call would be summarized away
  // (providers reject an orphaned tool message); walk back to the owning assistant turn.
  while (splitAt > 0 && splitAt < messages.length && isToolResultMessage(messages[splitAt]!)) splitAt -= 1;
  return {
    overBudget: overBudget || Boolean(options.force),
    estimatedTokens,
    toSummarize: messages.slice(0, splitAt),
    keep: messages.slice(splitAt)
  };
}

// ---------------------------------------------------------------------------
// Organized compaction — well-organized [anchor] + [progress summary] + [recent]
// ---------------------------------------------------------------------------
//
// `planContextCompaction` above answers WHEN/WHAT to compact (over-budget +
// older/recent split). The two helpers below answer HOW to REWRITE the persistent
// transcript into a WELL-ORGANIZED bounded shape rather than blunt truncation or a
// destructive full reset:
//
//   [system/developer anchor]  +  [a concise PROGRESS SUMMARY of the elided turns]
//                              +  [the last N raw turns]  (+ pointers to durable memory)
//
// The summary itself is produced by a model summarizer the caller injects (async,
// fail-soft); these helpers stay pure so they are deterministic + unit-testable:
// `partitionForOrganizedCompaction` carves the three spans (the caller feeds the
// `toSummarize` span to the summarizer), and `assembleOrganizedContext` stitches the
// returned summary back into the bounded transcript.
//
// ── RESEARCH & MATH (≈1920→today) ──
// The mechanism below IS memory consolidation: hold a small high-fidelity recent span,
// distil the rest into a compact reconstruction, and pin what must survive.
//   - Ebbinghaus forgetting curve + spacing effect (1885): retention decays ~exponentially
//     with time/interference unless re-exposed. Mirrored by keeping the last N turns
//     VERBATIM (freshest, highest value) while older turns decay INTO a summary, not away.
//   - Bartlett, reconstructive / schema memory (1932): recall is reconstruction from a
//     schema, not verbatim replay — so a model-written PROGRESS SUMMARY (a schema of the
//     elided turns) is the faithful analogue, never a lossless tail buffer.
//   - Miller, 7±2 (1956) & Cowan, focus-of-attention ≈4 chunks (2001): immediate memory has
//     a hard cardinality bound → the working set admits only a handful of chunks (the
//     `maxChunks` / `keepRecent` caps), not the whole transcript.
//   - Atkinson–Shiffrin modal model (1968): sensory → short-term → long-term stores, with
//     rehearsal as the transfer. The bounded transcript is short-term; the durable-memory
//     pointers under the summary are the long-term store it rehearses a path back to.
//   - Baddeley & Hitch, working memory (1974): a central executive over separable buffers —
//     the [anchor] + [summary] + [recent] partition is that executive choosing what each holds.
//   - Systems consolidation, hippocampus → neocortex (McGaugh 2000; complementary learning
//     systems — McClelland, McNaughton & O'Reilly 1995): fast episodic encoding is slowly
//     re-coded into stable semantic memory. Compaction IS that re-coding — the episodic
//     transcript is distilled to a semantic summary; the pointers retain the index back.
//   - Transformer self-attention is O(n²) in sequence length (Vaswani et al. 2017) and the
//     context window is finite — that quadratic cost is the hard wall that FORCES a bound;
//     everything above is how a bounded store stays useful once the wall is unavoidable.
//
// ── GITA / PURANA GROUNDING ──
//   - smṛti — "memory" as a faculty / that-which-is-retained: the discipline of carrying
//     forward the essential rather than the entire stream.
//   - Patañjali, Yoga Sūtra 1.2: "yogaś citta-vṛtti-nirodhaḥ" — yoga is the stilling
//     (nirodha) of the fluctuations (vṛtti) of the mind-field (citta). Pruning the
//     proliferating transcript down to its essence is exactly nirodha of the vṛtti-sprawl.
//   - dhāraṇā, Yoga Sūtra 3.1: "deśa-bandhaś cittasya dhāraṇā" — concentration is binding
//     the mind to a single locus. The bounded [anchor] + [summary] + [recent] context IS
//     that single locus we bind the model's attention to, turn after turn.
//   - viveka via the haṃsa (swan): nīra-kṣīra-viveka — the legendary swan that, given milk
//     mixed with water, drinks the milk and leaves the water. Compaction is that discernment:
//     drop the non-essential (nīra), retain the essential (kṣīra).

/** Roles pinned at the FRONT of a transcript (the anchor block) — never summarized. */
const ANCHOR_ROLES: ReadonlySet<Message["role"]> = new Set(["system", "developer"]);

/** Default header prefixing the synthesized progress-summary message. */
export const ORGANIZED_COMPACTION_SUMMARY_HEADER =
  "[PROGRESS SUMMARY — earlier turns were compacted to keep the working context bounded and organized]";

/** Default number of most-recent raw messages kept verbatim after the summary. */
export const ORGANIZED_COMPACTION_DEFAULT_KEEP_RECENT = 8;

/**
 * Metadata flag stamped on the injected PROGRESS SUMMARY message so a downstream
 * per-turn relevance-ingest gate treats it as PINNED (anchor-class) and can never
 * evict it as the "oldest non-anchor" candidate. The summary stays a `user` message
 * (a system/developer role would be stripped + lost on the next assemble pass — see
 * `summaryRole` below), so this metadata bit is what carries the "do not evict" signal
 * across turns. Consolidation-survival in the Ebbinghaus/CLS sense: the distilled trace
 * must persist while raw turns decay around it.
 */
export const ORGANIZED_COMPACTION_PINNED_METADATA_KEY = "omegaContextPinned" as const;

/**
 * Is this message the pinned PROGRESS SUMMARY (carries the pin flag set by
 * {@link assembleOrganizedContext})? Used by the runtime context manager's `assemble`
 * to pull the summary out of the ingest-gate candidate stream so it survives verbatim.
 */
export function isPinnedSummaryMessage(message: Message): boolean {
  return message.metadata?.[ORGANIZED_COMPACTION_PINNED_METADATA_KEY] === true;
}

export interface OrganizedCompactionPartition {
  /** Leading system/developer messages, preserved verbatim at the front. */
  readonly anchor: Message[];
  /**
   * A PRIOR pinned progress summary that led the body (from an earlier compaction). Pulled OUT
   * so it is neither re-emitted verbatim (which would accumulate one summary per compaction) nor
   * buried in `toSummarize` and lossily re-compressed. The caller feeds its text to the summarizer
   * as the base to MERGE and then drops it — the fresh summary supersedes it. Absent on the first
   * compaction.
   */
  readonly priorSummary?: Message;
  /** The older non-anchor messages to fold into a single progress summary. */
  readonly toSummarize: Message[];
  /** The most-recent non-anchor messages kept verbatim. */
  readonly recent: Message[];
}

/** True when a message is a tool RESULT whose owning tool_use may sit in an earlier message. */
function isToolResultMessage(m: Message): boolean {
  return m.role === "tool";
}

/**
 * Partition a transcript for organized compaction: pull the leading anchor block
 * (system/developer) off the front, keep the last `keepRecent` non-anchor messages
 * verbatim, and mark everything in between for summarization. Order-preserving; pure.
 *
 * Two invariants beyond the naive split:
 *  - PIN-AWARE: a leading pinned PROGRESS SUMMARY (from a prior compaction) is pulled out as
 *    `priorSummary` so it is merged, not re-summarized (avoids summary-of-summary decay + growth).
 *  - TOOL-UNIT SAFE: the recent boundary never starts on an orphaned tool RESULT whose tool_use
 *    fell into `toSummarize` — the boundary walks back to include the owning assistant turn, so a
 *    result (e.g. a decisive test traceback) is never dropped by tool-pair repair.
 *
 * When there is nothing meaningful to summarize (every non-anchor message fits inside
 * `keepRecent`), `toSummarize` is empty and the caller should skip compaction.
 */
export function partitionForOrganizedCompaction(
  messages: readonly Message[],
  keepRecent: number = ORGANIZED_COMPACTION_DEFAULT_KEEP_RECENT
): OrganizedCompactionPartition {
  const keep = Math.max(0, Math.floor(keepRecent));
  let anchorEnd = 0;
  while (anchorEnd < messages.length && ANCHOR_ROLES.has(messages[anchorEnd]!.role)) {
    anchorEnd += 1;
  }
  const anchor = messages.slice(0, anchorEnd);
  let body = messages.slice(anchorEnd);
  // Pull a leading prior pinned summary out of the body so it is merged, not re-summarized.
  let priorSummary: Message | undefined;
  if (body.length > 0 && isPinnedSummaryMessage(body[0]!)) {
    priorSummary = body[0]!;
    body = body.slice(1);
  }
  let splitAt = Math.max(0, body.length - keep);
  // TOOL-UNIT SAFE: if the recent block would start on a tool result, walk the boundary back to the
  // owning assistant turn so the whole [assistant(tool_use), tool result…] unit stays in recent.
  while (splitAt > 0 && splitAt < body.length && isToolResultMessage(body[splitAt]!)) {
    splitAt -= 1;
  }
  return {
    anchor,
    ...(priorSummary !== undefined ? { priorSummary } : {}),
    toSummarize: body.slice(0, splitAt),
    recent: body.slice(splitAt)
  };
}

export interface AssembleOrganizedContextInput {
  /** Leading anchor (system/developer) messages — preserved verbatim. */
  readonly anchor: readonly Message[];
  /** The model-written progress summary of the elided older turns. */
  readonly progressSummary: string;
  /** The most-recent raw messages kept verbatim. */
  readonly recent: readonly Message[];
  /** Optional pointers (ids/keys/paths) to durable memory, surfaced under the summary. */
  readonly memoryPointers?: readonly string[];
  /**
   * Role for the summary message. Default "user": a developer/system summary would be
   * stripped as "anchor" by the next assemble pass, and providers require at least one
   * user/assistant message in the request.
   */
  readonly summaryRole?: Message["role"];
  /** Header line prefixing the summary body. Default {@link ORGANIZED_COMPACTION_SUMMARY_HEADER}. */
  readonly summaryHeader?: string;
}

/**
 * Stitch a partition + the model-written summary into a WELL-ORGANIZED bounded transcript:
 *   [anchor]  +  [progress-summary message]  +  [recent raw turns].
 *
 * Pure + deterministic. Degrades safely: when the progress summary is blank, returns
 * `[...anchor, ...recent]` (no empty summary message injected) so a failed/empty
 * summarizer never produces a malformed transcript. The caller is responsible for any
 * tool_use/tool_result repair on the result (recent may begin with an orphaned tool
 * message whose tool_use was summarized away).
 */
export function assembleOrganizedContext(input: AssembleOrganizedContextInput): readonly Message[] {
  const summary = input.progressSummary.trim();
  if (summary.length === 0) {
    return [...input.anchor, ...input.recent];
  }
  const header = input.summaryHeader ?? ORGANIZED_COMPACTION_SUMMARY_HEADER;
  const pointers = (input.memoryPointers ?? []).filter((p) => p.trim().length > 0);
  const pointerBlock =
    pointers.length > 0
      ? `\n\n[DURABLE MEMORY — recall for detail]\n${pointers.map((p) => `- ${p}`).join("\n")}`
      : "";
  const summaryMessage: Message = {
    role: input.summaryRole ?? "user",
    content: `${header}\n\n${summary}${pointerBlock}`,
    // PIN the distilled summary: a later per-turn ingest gate must treat it as anchor-class
    // and never evict it as the "oldest non-anchor" candidate (haṃsa keeps the kṣīra).
    metadata: { [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true }
  };
  return [...input.anchor, summaryMessage, ...input.recent];
}

function messageChars(message: Message, tokensPerChar = DEFAULT_TOKENS_PER_CHAR): number {
  const contentChars =
    typeof message.content === "string"
      ? message.content.length
      : message.content.reduce((sum, part) => sum + contentPartChars(part, tokensPerChar), 0);
  // Count assistant tool_use ARGUMENTS: for tool-loop agents these can dominate the real request
  // (whole diffs passed as tool args), and omitting them makes the compaction trip fire far too late.
  let toolChars = 0;
  if (message.toolCalls !== undefined) {
    for (const c of message.toolCalls) {
      try {
        toolChars += (c.name?.length ?? 0) + JSON.stringify(c.arguments ?? {}).length;
      } catch {
        toolChars += c.name?.length ?? 0;
      }
    }
  }
  // Captured reasoning a Chat Completions route sends back with this message (interleaved reasoning) is input too.
  return contentChars + toolChars + replayedReasoningChars(message);
}

function contentPartChars(part: ContentPart, tokensPerChar = DEFAULT_TOKENS_PER_CHAR): number {
  if (part.type === "text") {
    return part.text.length;
  }
  if (part.type === "event") {
    return JSON.stringify(part.payload).length;
  }
  if (part.type === "search_result") {
    return part.content.reduce((total, block) => total + block.text.length, part.source.length + part.title.length);
  }
  if (part.type === "image") {
    // Image bytes are not part of the provider's text prompt. Convert the provider-neutral visual
    // token bound into the chars/4 estimate so images cannot masquerade as a 32-character URL.
    const inline = part.url?.startsWith("data:") === true ? part.url : part.data;
    const visualTokens = responsesImageTokenUpperBound(
      inline === undefined ? undefined : imageDimensionsFromBase64(inline)
    );
    return visualTokens / tokensPerChar;
  }
  // binary/audio/file referenced by url or base64 — count a small fixed cost, not the bytes
  return Object.hasOwn(part, "url") && part.url ? part.url.length : 32;
}
