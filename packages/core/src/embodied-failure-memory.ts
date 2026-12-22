/**
 * embodied-failure-memory.ts
 *
 * Protocol: `omega-embodied-failure-memory/v0`.
 *
 * A PURE distiller that turns a tool/command OUTCOME into a STRUCTURED lesson
 * suitable to hand to {@link EmbodiedMemoryLoop.remember}.
 *
 * PROBLEM IT SOLVES:
 *   Today the embodied agent writes raw conversation messages to memory. On a
 *   re-run, raw chat transcript is low-signal — what actually helps is a
 *   structured lesson drawn from what a tool/command actually DID:
 *     - "command `X` FAILED with error `Y` — avoid / try an alternative"  →
 *       a HIGH-importance NEGATIVE memory (so decay/recall keep it around so the
 *       agent does not repeat the failing command), and
 *     - "command `X` SUCCEEDED for goal `Z`"                              →
 *       a lower-importance POSITIVE memory (a known-good path worth recalling).
 *   That structured, outcome-derived content is what makes "getting better over
 *   time" real.
 *
 * DESIGN INVARIANTS:
 *   - PURE + COMPOSED, NOT REIMPLEMENTED: this module produces the input shape
 *     ({@link FailureMemoryLesson} ⊆ `Omit<MemoryBackendItem, "id">`) that the
 *     existing {@link EmbodiedMemoryLoop.remember} accepts. It does NOT touch the
 *     store, ACT-R activation, decay, or consolidation — those stay in the
 *     composed memory organs.
 *   - DETERMINISTIC: no clock, no randomness, no model call. Same `ToolResult` +
 *     context ⇒ byte-identical lesson. (An optional `now` is injectable purely to
 *     stamp `createdAt`; omit it and no timestamp is emitted.)
 *   - DEFAULT-OFF: importing this module writes nothing anywhere; it only maps
 *     data → data. The caller decides whether/when to `remember(...)` the lesson.
 *   - IMPORTANCE ORDERING: importance(failure) > importance(success), by
 *     construction, so a negative lesson survives more decay rounds than a
 *     positive one — the agent keeps recalling what to AVOID.
 *   - NO JUNK: a trivial / empty / contentless outcome yields NO lesson
 *     (returns `undefined`) so the store is not polluted with noise.
 *   - exactOptionalPropertyTypes + noUncheckedIndexedAccess ON (conditional
 *     spreads + guarded indexing throughout).
 */

import type { JsonObject, JsonValue, ToolResult } from "./types.js";
import type { MemoryBackendItem } from "@omega/memory/machinery";
import { toolApprovalWasRejected } from "./tool-approval-rejection.js"; import { errorRefusedBeforeRunning } from "./tool-refused-before-running.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_EMBODIED_FAILURE_MEMORY_PROTOCOL =
  "omega-embodied-failure-memory/v0" as const;

// ---------------------------------------------------------------------------
// Importance constants (the values the ordering CLAIM is about)
// ---------------------------------------------------------------------------

/**
 * Importance for a FAILURE lesson. High by design (amygdala emotional tagging):
 * a negative lesson must survive more decay rounds than routine memory so the
 * agent keeps recalling the command/error to AVOID. Stays < 1 so a truly
 * critical operator-flagged memory can still outrank it.
 */
export const FAILURE_LESSON_IMPORTANCE = 0.9 as const;

/**
 * Importance for a SUCCESS lesson. Moderate — a known-good path is worth keeping
 * but not at the expense of the failures it competes with under decay. STRICTLY
 * less than {@link FAILURE_LESSON_IMPORTANCE}: failures win.
 */
export const SUCCESS_LESSON_IMPORTANCE = 0.55 as const;

// ---------------------------------------------------------------------------
// Lesson shape
// ---------------------------------------------------------------------------

/** Polarity of a distilled lesson. */
export type LessonPolarity = "failure" | "success";

/**
 * A structured lesson distilled from a tool/command outcome. This is EXACTLY the
 * shape {@link EmbodiedMemoryLoop.remember} accepts (it is an
 * `Omit<MemoryBackendItem, "id">`), with the polarity, command and outcome also
 * surfaced verbatim in `metadata` so a downstream consumer can re-key on them
 * without re-parsing `content`.
 */
export interface FailureMemoryLesson {
  /** Human-readable lesson sentence (what the agent should recall next time). */
  readonly content: string;
  /**
   * Sparse tags: always includes the polarity (`"failure"` | `"success"`) and a
   * sanitized command token, plus any caller-supplied tags. Used by the
   * activation store's partial-match / index layer.
   */
  readonly tags: readonly string[];
  /**
   * Salience in [0, 1]. {@link FAILURE_LESSON_IMPORTANCE} for failures,
   * {@link SUCCESS_LESSON_IMPORTANCE} for successes — failures > successes so
   * they survive decay.
   */
  readonly importance: number;
  /** ISO timestamp, only present when a `now` clock was injected. */
  readonly createdAt?: string;
  /** Structured provenance carried verbatim into the memory record. */
  readonly metadata: JsonObject;
}

// Compile-time guarantee: a lesson is a valid `remember(...)` input.
type _LessonIsRememberInput = FailureMemoryLesson extends Omit<MemoryBackendItem, "id">
  ? true
  : never;
const _lessonShapeOk: _LessonIsRememberInput = true;
void _lessonShapeOk;

// ---------------------------------------------------------------------------
// Distiller context
// ---------------------------------------------------------------------------

/** Inputs the distiller needs that are NOT on the `ToolResult` itself. */
export interface FailureMemoryContext {
  /**
   * The goal/intent the tool call was serving (e.g. "install deps and build").
   * Used to phrase a success lesson ("succeeded for goal Z") and to give a
   * failure lesson context. Optional — when absent the lesson is phrased
   * goal-free.
   */
  readonly goal?: string;
  /**
   * The literal command/argument string the tool was invoked with, when the
   * runtime knows it (e.g. the shell command, or a serialized arg). When absent
   * the distiller falls back to the tool NAME as the command identity — a tool
   * name alone is still an actionable "avoid this tool with these conditions"
   * signal.
   */
  readonly command?: string;
  /** Extra tags to attach to the lesson (e.g. task id, environment). */
  readonly tags?: readonly string[];
  /**
   * Optional injected clock (epoch ms) used ONLY to stamp `createdAt`. Omit for
   * a fully timestamp-free, deterministic lesson. Inject a fixed function in
   * tests for determinism.
   */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Internal helpers (pure)
// ---------------------------------------------------------------------------

/** Max characters of error/outcome text to carry into a lesson (keep memory compact). */
const MAX_OUTCOME_CHARS = 280;

/** Collapse whitespace and trim. */
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Truncate with an ellipsis marker so a recalled lesson stays compact. */
function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * A sanitized, low-cardinality tag token for the command identity so the index
 * layer can cluster lessons about the same command. Takes the first whitespace
 * token (the program name for a shell command), lower-cased, alnum/.-_ only.
 */
function commandTag(command: string): string | undefined {
  const head = command.trim().split(/\s+/)[0];
  if (head === undefined) return undefined;
  const cleaned = head.toLowerCase().replace(/[^a-z0-9._-]/g, "");
  return cleaned.length > 0 ? `cmd:${cleaned}` : undefined;
}

/**
 * Render a `JsonValue` outcome into a short human string for the lesson body.
 * Strings pass through; everything else is JSON-serialized. Returns `""` when
 * the value carries no information (null / empty string / empty container).
 */
function renderOutcome(content: JsonValue): string {
  if (content === null) return "";
  if (typeof content === "string") return normalize(content);
  if (typeof content === "number" || typeof content === "boolean") {
    return String(content);
  }
  if (Array.isArray(content)) {
    if (content.length === 0) return "";
    return normalize(JSON.stringify(content));
  }
  // object
  const keys = Object.keys(content);
  if (keys.length === 0) return "";
  return normalize(JSON.stringify(content));
}

/**
 * Best-available command identity for a result+context: prefer the explicit
 * command string, else the tool name. Returns `""` when neither is usable.
 */
function commandIdentity(result: ToolResult, context: FailureMemoryContext): string {
  const explicit = context.command !== undefined ? normalize(context.command) : "";
  if (explicit.length > 0) return explicit;
  const name = normalize(result.name);
  return name;
}

/** Best-available error text for a failed result. */
function errorText(result: ToolResult): string {
  const explicit = result.error !== undefined ? normalize(result.error) : "";
  if (explicit.length > 0) return explicit;
  // Fall back to the (rendered) content — a failed tool often puts the message there.
  return renderOutcome(result.content);
}

// ---------------------------------------------------------------------------
// Triviality gate (the NEGATIVE-case contract)
// ---------------------------------------------------------------------------

/**
 * True when a result carries NO distillable signal and must yield NO lesson.
 *
 * The two polarities have ASYMMETRIC gates because what counts as signal differs:
 *
 *   - SUCCESS is trivial when it produced NO observable outcome (empty/null/blank
 *     content) AND NO artifacts. "Some command succeeded but we can say nothing
 *     about what it did" is junk — even when we know the tool/command name, a
 *     bare command-identity does NOT rescue a contentless success (otherwise every
 *     no-op would mint a memory). An artifact IS signal worth recording.
 *
 *   - FAILURE is trivial only when we can name NOTHING to avoid — no command
 *     identity AND no error AND no content. Knowing that a NAMED command failed is
 *     itself the lesson, so a command identity (or an error, or content) is enough
 *     signal to keep it.
 */
function isTrivial(result: ToolResult, context: FailureMemoryContext): boolean {
  const outcome = renderOutcome(result.content);
  const hasArtifacts = (result.artifacts?.length ?? 0) > 0;

  if (result.ok) {
    // Success with nothing observable ⇒ junk (command identity does NOT rescue it).
    return outcome.length === 0 && !hasArtifacts;
  }
  // Failure: trivial only when we can name NOTHING — no command, no error, no content.
  const command = commandIdentity(result, context);
  const err = errorText(result);
  return command.length === 0 && err.length === 0 && outcome.length === 0;
}

// ---------------------------------------------------------------------------
// Core distiller
// ---------------------------------------------------------------------------

/**
 * Distill a single tool/command OUTCOME into a structured memory lesson.
 *
 * Returns:
 *   - a HIGH-importance NEGATIVE lesson naming the command + error when the
 *     result FAILED ("command `X` failed with error `Y` — avoid or try an
 *     alternative"),
 *   - a moderate-importance POSITIVE lesson when it SUCCEEDED ("command `X`
 *     succeeded for goal `Z`"),
 *   - `undefined` when the result is trivial/empty (no junk).
 *
 * PURE: no side effects. The returned lesson is ready to pass to
 * {@link EmbodiedMemoryLoop.remember}.
 */
export function failureMemoryFromToolResult(
  result: ToolResult,
  context: FailureMemoryContext = {}
): FailureMemoryLesson | undefined {
  // An approval refusal is a control decision, not evidence that an executed method failed.
  // Teaching "try an alternative" here would train the agent to route around operator consent.
  if (toolApprovalWasRejected(result) || (!result.ok && errorRefusedBeforeRunning(errorText(result)))) return undefined; // refused arguments or a refused sandbox path say nothing about the tool; judged on the text the lesson would quote
  if (isTrivial(result, context)) return undefined;

  const polarity: LessonPolarity = result.ok ? "success" : "failure";
  const command = commandIdentity(result, context);
  const goal = context.goal !== undefined ? normalize(context.goal) : "";

  // --- content -------------------------------------------------------------
  let content: string;
  const outcomeBody = renderOutcome(result.content);
  if (polarity === "failure") {
    const err = clamp(errorText(result), MAX_OUTCOME_CHARS);
    const cmdPhrase = command.length > 0 ? `command \`${command}\`` : `tool \`${result.name}\``;
    const errPhrase = err.length > 0 ? ` with error \`${err}\`` : "";
    const goalPhrase = goal.length > 0 ? ` (goal: ${goal})` : "";
    content = `AVOID: ${cmdPhrase} FAILED${errPhrase}${goalPhrase} — try an alternative.`;
  } else {
    const cmdPhrase = command.length > 0 ? `command \`${command}\`` : `tool \`${result.name}\``;
    const goalPhrase = goal.length > 0 ? ` for goal: ${goal}` : "";
    const outPhrase =
      outcomeBody.length > 0 ? ` (result: ${clamp(outcomeBody, MAX_OUTCOME_CHARS)})` : "";
    content = `OK: ${cmdPhrase} SUCCEEDED${goalPhrase}${outPhrase}.`;
  }

  // --- tags ----------------------------------------------------------------
  const tags: string[] = [polarity];
  const cTag = command.length > 0 ? commandTag(command) : undefined;
  if (cTag !== undefined) tags.push(cTag);
  if (context.tags !== undefined) {
    for (const t of context.tags) {
      const nt = normalize(t);
      if (nt.length > 0 && !tags.includes(nt)) tags.push(nt);
    }
  }

  // --- importance (the ordering claim) -------------------------------------
  const importance =
    polarity === "failure" ? FAILURE_LESSON_IMPORTANCE : SUCCESS_LESSON_IMPORTANCE;

  // --- metadata (structured provenance, carried verbatim) ------------------
  const metadata: JsonObject = {
    protocol: OMEGA_EMBODIED_FAILURE_MEMORY_PROTOCOL,
    polarity,
    toolName: result.name,
    toolCallId: result.id,
    ok: result.ok,
    ...(command.length > 0 ? { command } : {}),
    ...(goal.length > 0 ? { goal } : {}),
    ...(polarity === "failure"
      ? { error: clamp(errorText(result), MAX_OUTCOME_CHARS) }
      : {}),
    ...(polarity === "success" && outcomeBody.length > 0
      ? { outcome: clamp(outcomeBody, MAX_OUTCOME_CHARS) }
      : {})
  };

  // --- createdAt (only when a clock was injected) --------------------------
  const createdAt = context.now !== undefined ? new Date(context.now()).toISOString() : undefined;

  return {
    content,
    tags,
    importance,
    metadata,
    ...(createdAt !== undefined ? { createdAt } : {})
  };
}

// ---------------------------------------------------------------------------
// Sequence helper
// ---------------------------------------------------------------------------

/**
 * Given a SEQUENCE of tool results (e.g. one turn's, or a whole run's), return
 * the lessons worth writing — in input order, with trivial results dropped.
 *
 * This is the batch the caller loops over and hands to
 * {@link EmbodiedMemoryLoop.remember} (which itself de-dupes / reinforces repeats
 * by content fingerprint, so writing the same failing-command lesson twice
 * REINFORCES it rather than bloating the store — exactly the desired behavior).
 *
 * The `context` is applied to every result. Pass a per-result context by
 * supplying a `contextFor` resolver instead.
 */
export function lessonsFromToolResults(
  results: readonly ToolResult[],
  context: FailureMemoryContext | ((result: ToolResult, index: number) => FailureMemoryContext) = {}
): FailureMemoryLesson[] {
  const resolve =
    typeof context === "function" ? context : (): FailureMemoryContext => context;
  const lessons: FailureMemoryLesson[] = [];
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i]!;
    const lesson = failureMemoryFromToolResult(result, resolve(result, i));
    if (lesson !== undefined) lessons.push(lesson);
  }
  return lessons;
}
