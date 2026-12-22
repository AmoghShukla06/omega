/**
 * W1-12 — session identity switching. One concern: which persisted chat session is the LIVE one
 * for a given session store, and how a `--continue[=title]` launch resolves to a session id.
 *
 * Before this module, `/resume` copied a loaded transcript INTO the current session's durable
 * record (a silent identity fork: continued turns persisted under the OLD id), and `/fork`
 * created the new record but left the process writing to the old one. The live-session binding
 * here makes a switch real: the lifecycle surface rebinds on `/resume`/`/fork`, and every
 * persistence helper in `session-controls.ts` resolves a stale (pre-switch) record id to the
 * live record via {@link resolveLiveChatSessionRecordId} — so "new turns save there" is true
 * across the line-mode loop, the TUI live controller, and every composition call site without
 * each of them threading a new parameter.
 *
 * Bindings are keyed by the store INSTANCE (WeakMap), so parallel sessions over different stores
 * (tests, the backend bridge) never interfere; re-binding the same store resets the aliases.
 *
 * It also owns the resume order (TUI-B04): which saved sessions `--continue`, the TUI resume picker
 * and the TUI's typed `/resume <n>` offer, and in what order (see {@link orderResumableSessions}).
 */

/** The live session identity for one store: the session id + durable record new turns save to. */
export interface ChatLiveSessionRef {
  readonly sessionId: string;
  readonly recordId: string;
}

interface LiveSessionState {
  sessionId: string;
  recordId: string;
  /** Record ids that WERE the live record before a switch — persists carrying them are redirected. */
  readonly aliasRecordIds: Set<string>;
}

const liveSessionsByStore = new WeakMap<object, LiveSessionState>();
/** The most recently bound live session in this process (for the TUI exit epilogue). */
let lastBoundLiveSession: LiveSessionState | undefined;

/** Bind (or re-bind, resetting aliases) the live session for this store. Called once per session start. */
export function bindLiveChatSession(store: object, ref: ChatLiveSessionRef): void {
  const state: LiveSessionState = {
    sessionId: ref.sessionId,
    recordId: ref.recordId,
    aliasRecordIds: new Set<string>()
  };
  liveSessionsByStore.set(store, state);
  lastBoundLiveSession = state;
}

/** The current live session for this store, if one was bound. */
export function liveChatSessionRef(store: object): ChatLiveSessionRef | undefined {
  const state = liveSessionsByStore.get(store);
  return state === undefined ? undefined : { sessionId: state.sessionId, recordId: state.recordId };
}

/**
 * Switch the live session to `target` (used by `/resume` and `/fork`). The previous record id
 * becomes an alias so in-flight call sites still holding it keep writing to the LIVE record.
 * Returns the previous ref (undefined when nothing was bound — the target is then simply bound).
 */
export function switchLiveChatSession(store: object, target: ChatLiveSessionRef): ChatLiveSessionRef | undefined {
  const state = liveSessionsByStore.get(store);
  if (state === undefined) {
    bindLiveChatSession(store, target);
    return undefined;
  }
  const previous: ChatLiveSessionRef = { sessionId: state.sessionId, recordId: state.recordId };
  if (state.recordId !== target.recordId) {
    state.aliasRecordIds.add(state.recordId);
  }
  state.sessionId = target.sessionId;
  state.recordId = target.recordId;
  state.aliasRecordIds.delete(target.recordId);
  return previous;
}

/**
 * Resolve a persistence target: a record id that was the live record BEFORE a switch maps to the
 * live record id; anything else (including ids for other sessions' records) passes through.
 */
export function resolveLiveChatSessionRecordId(store: object, recordId: string): string {
  const state = liveSessionsByStore.get(store);
  if (state === undefined) {
    return recordId;
  }
  return state.aliasRecordIds.has(recordId) ? state.recordId : recordId;
}

/** The most recently bound live session id in this process (TUI exit epilogue; honest post-switch). */
export function currentLiveChatSessionId(): string | undefined {
  return lastBoundLiveSession?.sessionId;
}

/**
 * The most recently bound live session ref (session id + record id) in this process. The TUI exit
 * epilogue needs the RECORD id too: an ephemeral record (`chat-ephemeral-…`, store-create failed)
 * saved nothing durable, so "session saved" must not be claimed for it.
 */
export function currentLiveChatSessionRef(): ChatLiveSessionRef | undefined {
  return lastBoundLiveSession === undefined
    ? undefined
    : { sessionId: lastBoundLiveSession.sessionId, recordId: lastBoundLiveSession.recordId };
}

// ---------------------------------------------------------------------------
// The resume order (pure): which saved sessions are worth resuming, and in what order. One order for
// `--continue`, the TUI resume picker and the TUI's typed `/resume <n>` (TUI-B04 X04, X31); bare
// `--continue` takes only a session with a saved turn, the picker also lists a titled one.
// ---------------------------------------------------------------------------

/**
 * Structural session row: the fields the resume order reads. `ChatSessionSummary` satisfies it, so
 * this module needs no import from session-controls (no module cycle).
 */
export interface ResumableSessionRow {
  readonly id: string;
  /** User turns saved in the session's transcript. */
  readonly turns: number;
  /**
   * The list gave no turn count (a hosted conversation list carries none): `turns` is 0 only as a
   * placeholder, so the row is never taken for an empty launch.
   */
  readonly turnsUnknown?: boolean;
  readonly createdAt: string;
  /** Last activity: when the session's durable record was last written. Absent: `createdAt`. */
  readonly updatedAt?: string;
  /** The operator-set `/title`, if any. */
  readonly title?: string;
  /** The session this process is in. */
  readonly current?: boolean;
}

/** Does this session have a saved user turn? A row whose list gave no turn count is taken to. */
export function hasSavedTurn(row: Pick<ResumableSessionRow, "turns" | "turnsUnknown">): boolean {
  return row.turns > 0 || row.turnsUnknown === true;
}

/**
 * Is this session worth listing for resume? Yes when it has a saved turn, or when the operator named
 * it with `/title`. A launch that ended before any turn (open, then Ctrl-C twice) still registers a
 * session row; it has neither, so it is an empty launch and the picker never lists it (audit PAR-01).
 */
export function isResumableSession(row: Pick<ResumableSessionRow, "turns" | "turnsUnknown" | "title">): boolean {
  return hasSavedTurn(row) || (row.title !== undefined && row.title.length > 0);
}

/** A row's last activity in epoch ms: `updatedAt`, else `createdAt`; unparseable sorts last. */
function lastActivityMs(row: Pick<ResumableSessionRow, "createdAt" | "updatedAt">): number {
  const updated = row.updatedAt !== undefined ? Date.parse(row.updatedAt) : Number.NaN;
  const at = Number.isNaN(updated) ? Date.parse(row.createdAt) : updated;
  return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
}

/**
 * Most recently active first. Ties go to the newer `createdAt`, then to the id, so the order is
 * total and the same on every surface that numbers it.
 */
export function compareByLastActivity(
  left: Pick<ResumableSessionRow, "id" | "createdAt" | "updatedAt">,
  right: Pick<ResumableSessionRow, "id" | "createdAt" | "updatedAt">
): number {
  const activity = lastActivityMs(right) - lastActivityMs(left);
  if (activity !== 0 && !Number.isNaN(activity)) {
    return activity;
  }
  const created = right.createdAt.localeCompare(left.createdAt);
  return created !== 0 ? created : left.id.localeCompare(right.id);
}

/**
 * The resume list: every resumable session except the current one, most recently active first,
 * then the current one last when it is resumable. The TUI resume picker shows exactly this list,
 * and the TUI's typed `/resume <n>` numbers it, so row 1 is the session you were in before this one
 * and Enter on open never "resumes" the conversation you are already in (audit PAR-09, PWR-15).
 */
export function orderResumableSessions<T extends ResumableSessionRow>(rows: readonly T[]): T[] {
  const resumable = rows.filter(isResumableSession).sort(compareByLastActivity);
  return [...resumable.filter((row) => row.current !== true), ...resumable.filter((row) => row.current === true)];
}

// ---------------------------------------------------------------------------
// `--continue[=title]` resolution (pure — rows come from chatSessionSummaries).
// ---------------------------------------------------------------------------

/** Structural session row for `--continue` (matches ChatSessionSummary without importing it). */
export type ContinueSessionRow = ResumableSessionRow;

export interface ChatContinueFlag {
  readonly requested: boolean;
  readonly title?: string;
}

/**
 * Parse `--continue` from argv. A title is `--continue=<title>`: the word after a bare `--continue` is the
 * prompt (`omega chat --continue "fix the failing test"`), unless a prompt follows it or it matches a saved title.
 */
export function parseChatContinueFlag(args: readonly string[]): ChatContinueFlag {
  let requested = false;
  let title: string | undefined;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg !== "--continue" && !arg.startsWith("--continue=")) continue;
    requested = true;
    const value = arg.slice("--continue=".length).trim();
    if (value.length > 0) title = value;
  }
  return requested ? { requested, ...(title !== undefined ? { title } : {}) } : { requested: false };
}

export type ChatContinueResolution =
  | { readonly kind: "resolved"; readonly sessionId: string; readonly title?: string }
  | { readonly kind: "none" }
  | { readonly kind: "no-match"; readonly requested: string; readonly candidates: readonly ContinueSessionRow[] }
  | { readonly kind: "ambiguous"; readonly requested: string; readonly candidates: readonly ContinueSessionRow[] };

/**
 * Resolve the `--continue` target: bare → the most recently active session that has a saved turn
 * (a launch that ended before any turn is skipped, audit PAR-01, and so is one that was only given
 * a `/title`, which would reopen with nothing to restore); with a title → the session whose
 * persisted `/title` matches (exact first, then substring, case-insensitive). One
 * match resolves; several is `ambiguous` (candidates listed, nothing guessed); zero is `no-match`
 * (titled rows listed so the operator can see what exists). Rows are ordered by last activity
 * (`updatedAt`, else `createdAt`), never by creation alone: a session continued today outranks one
 * created after it and left.
 */
export function resolveContinueTarget(
  rows: readonly ContinueSessionRow[],
  title?: string
): ChatContinueResolution {
  const ordered = rows.slice().sort(compareByLastActivity);
  const requested = title?.trim() ?? "";
  if (requested.length === 0) {
    const latest = ordered.find(hasSavedTurn);
    return latest === undefined
      ? { kind: "none" }
      : { kind: "resolved", sessionId: latest.id, ...(latest.title !== undefined ? { title: latest.title } : {}) };
  }
  const query = requested.toLowerCase();
  const titled = ordered.filter((row) => row.title !== undefined && row.title.length > 0);
  const exact = titled.filter((row) => row.title!.toLowerCase() === query);
  if (exact.length === 1) {
    return { kind: "resolved", sessionId: exact[0]!.id, title: exact[0]!.title! };
  }
  if (exact.length > 1) {
    return { kind: "ambiguous", requested, candidates: exact };
  }
  const partial = titled.filter((row) => row.title!.toLowerCase().includes(query));
  if (partial.length === 1) {
    return { kind: "resolved", sessionId: partial[0]!.id, title: partial[0]!.title! };
  }
  if (partial.length > 1) {
    return { kind: "ambiguous", requested, candidates: partial };
  }
  return { kind: "no-match", requested, candidates: titled.slice(0, 5) };
}

/** Human/JSON copy for a failed `--continue="title"` resolution (the process exits without starting). */
export function formatContinueResolutionFailure(
  resolution: Extract<ChatContinueResolution, { kind: "no-match" | "ambiguous" }>,
  json: boolean
): string {
  const candidates = resolution.candidates.map((row) => ({
    id: row.id,
    ...(row.title !== undefined ? { title: row.title } : {}),
    createdAt: row.createdAt
  }));
  if (json) {
    return `${JSON.stringify({
      continue: {
        ok: false,
        reason: resolution.kind === "ambiguous" ? "ambiguous_title" : "title_not_found",
        requested: resolution.requested,
        candidates,
        // `newest` is a JSON key consumers read; its command opens the most recently active session.
        next: { resume: "omega chat --session <id>", newest: "omega chat --continue" }
      }
    })}\n`;
  }
  const rows = candidates.map((row) =>
    `   · ${row.id}${row.title !== undefined ? `  "${row.title}"` : ""}  ${row.createdAt.slice(0, 10)}`
  );
  const headline = resolution.kind === "ambiguous"
    ? `--continue="${resolution.requested}" matches ${candidates.length} session${candidates.length === 1 ? "" : "s"}:`
    : `no saved session titled "${resolution.requested}" in this project.`;
  return [
    "",
    `  ${headline}`,
    ...(rows.length > 0 ? rows : ["   (no titled sessions yet — /title names one in-session)"]),
    "  pick one: omega chat --session <id> · most recently active: omega chat --continue",
    ""
  ].join("\n");
}

/** Where the word after a bare `--continue` is, or -1. Words after `--` are always the prompt, and `-p` is chat's own flag. */
export function chatContinueWordIndex(args: readonly string[]): number {
  const end = args.indexOf("--");
  return args.findIndex((word, index) =>
    index > 0 && args[index - 1] === "--continue" && (end < 0 || index < end) &&
    word.trim().length > 0 && word !== "-p" && !word.startsWith("--"));
}

/** The word right after a bare `--continue`, or undefined. */
export function chatContinueWord(args: readonly string[]): string | undefined {
  return args[chatContinueWordIndex(args)]?.trim();
}

/** The id chat gives a new session. */
const CHAT_SESSION_ID = /^chat-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export type ChatContinueWordChoice =
  | { readonly kind: "prompt" }
  | { readonly kind: "title"; readonly sessionId: string; readonly notice: string }
  | { readonly kind: "refused"; readonly word: string; readonly reason: "ambiguous_title" | "title_not_found" | "sessions_unreadable"; readonly detail: string; readonly prompt: string; /** The session whose id the word is. */ readonly sessionId?: string; readonly candidates?: readonly { readonly id: string; readonly title: string; readonly createdAt: string }[] };

/**
 * Whether the word after a bare `--continue` names a session. It is matched as `--continue=<title>` is, by
 * {@link resolveContinueTarget}: one match reopens that session. It is refused when several sessions match, and when no
 * title matches but some sessions could not be read (`unreadable`, or `rows` undefined). `words` is the word and the prompt
 * beside it, or undefined when the word is alone. A word with a prompt beside it is always a title: when nothing matches it
 * is refused, so the prompt never reaches another session. The same goes for a word alone that is a session id, that starts
 * with `-` (chat never reads one as a prompt), or that no terminal (`atTerminal`) sent, as from a script or a pipe.
 */
export function resolveContinueWordAsTitle(rows: readonly ContinueSessionRow[] | undefined, word: string, launch: { readonly words?: string | undefined; readonly unreadable?: number; readonly atTerminal: boolean }): ChatContinueWordChoice {
  const { words, unreadable = 0, atTerminal } = launch;
  const prompt = words ?? word;
  const refused = (reason: Extract<ChatContinueWordChoice, { kind: "refused" }>["reason"], detail: string): Extract<ChatContinueWordChoice, { kind: "refused" }> =>
    ({ kind: "refused", word, reason, detail, prompt });
  if (rows === undefined) return refused("sessions_unreadable", "the saved sessions could not be read, so it may be a session title or a prompt");
  const match = resolveContinueTarget(rows, word);
  if (match.kind === "ambiguous") {
    const candidates = listed(match.candidates);
    return { kind: "refused", word, prompt, reason: "ambiguous_title", detail: `it matches the titles of ${candidates.length} saved sessions`, candidates };
  }
  const sessionId = rows.find((row) => row.id === word)?.id;
  if (match.kind === "no-match" && sessionId !== undefined) return { ...refused("title_not_found", "it is the id of a saved session, not a title"), sessionId, candidates: listed(match.candidates) };
  if (match.kind !== "resolved" && unreadable > 0) return refused("sessions_unreadable", `${unreadable} saved session${unreadable === 1 ? "" : "s"} could not be read, so it may be a session title or a prompt`);
  if (match.kind === "no-match" && (words !== undefined || !atTerminal || word.startsWith("-") || regExpTest(CHAT_SESSION_ID, word))) {
    const detail = `no saved session in this project has that ${regExpTest(CHAT_SESSION_ID, word) ? "id or title" : "title"}`;
    return { ...refused("title_not_found", words === undefined && !atTerminal ? `${detail}, and without a terminal a prompt needs \`--\` before it` : detail), candidates: listed(match.candidates) };
  }
  if (match.kind !== "resolved") return { kind: "prompt" };
  const title = quotedForShell(match.title ?? word);
  return {
    kind: "title",
    sessionId: match.sessionId,
    notice: `Reopening session ${match.sessionId}: ${quotedForShell(word)} matches its title ${title}. To send ${words === undefined ? "those words" : "all the words"} as a prompt: omega chat --continue -- ${quotedForShell(prompt)}\n`
  };
}

/** The sessions a refusal names. */
function listed(rows: readonly ContinueSessionRow[]): { readonly id: string; readonly title: string; readonly createdAt: string }[] {
  return rows.map((row) => ({ id: row.id, title: replaceControlCharsWithSpaces(row.title ?? ""), createdAt: row.createdAt }));
}

/** Human/JSON copy for a refused `--continue "<word>"` (the process exits without starting a turn). */
export function formatContinueWordRefusal(choice: Extract<ChatContinueWordChoice, { kind: "refused" }>, json: boolean): string {
  const sessionId = ownField(choice, "sessionId");
  const next = {
    title: sessionId !== undefined ? `omega chat --session ${regExpTest(/^[\w.:-]+$/u, sessionId) ? sessionId : quotedForShell(sessionId)}` : choice.reason === "sessions_unreadable" ? `omega chat --continue=${quotedForShell(choice.word)}` : "omega chat --session <id>",
    prompt: `omega chat --continue -- ${quotedForShell(choice.prompt)}`
  };
  if (json) return `${JSON.stringify({ continue: { ok: false, reason: choice.reason, requested: choice.word, detail: choice.detail, ...(choice.candidates !== undefined ? { candidates: choice.candidates } : {}), next: { resume: "omega chat --session <id>", newest: "omega chat --continue", ...next } } })}\n`;
  return [
    "",
    `  --continue ${quotedForShell(choice.word)} ${choice.reason === "title_not_found" ? "found nothing" : "is not clear"}: ${choice.detail}. No turn ran.`,
    ...(sessionId === undefined ? choice.candidates ?? [] : []).map((row) => `   · ${row.id}  "${row.title}"`),
    ...(choice.reason === "title_not_found" && sessionId === undefined && !choice.candidates?.length ? [] : [`  Reopen ${choice.reason === "title_not_found" && sessionId === undefined ? "one of these sessions" : "the session"}: ${next.title}`]),
    `  Send ${choice.prompt === choice.word ? "it as a prompt" : "all the words as a prompt to the last-active session"}: ${next.prompt}`,
    ""
  ].join("\n");
}

/** In double quotes, safe to paste into a shell and to print: no expansion, no control characters. */
function quotedForShell(text: string): string {
  return `"${replaceControlCharsWithSpaces(text).replace(/["\\$`]/gu, "\\$&")}"`;
}

// Appended so no line above moves.
import { ownField, regExpTest } from "../own-fields.js";
import { replaceControlCharsWithSpaces } from "./terminal-text-sanitizer.js";
