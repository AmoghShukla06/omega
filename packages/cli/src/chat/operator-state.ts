import { planTerminalExecCommand } from "@omega/core";
import { hasHiddenApprovalText } from "./terminal-text-sanitizer.js";
import { formatChatEmptyStateReceipt } from "./empty-state-next-steps.js";
import {
  canonicalChatEffortMode,
  effectiveChatEffort,
  isEffortMode,
  normalizeChatEffortMode,
  type ChatEffortMode,
  type ChatNativeReasoningEffort
} from "./operator-effort.js";
import type { MutableChatEffortPosture } from "./operator-effort-posture.js";
import type { ChatLocale } from "./locale.js";

export type { ChatEffortMode } from "./operator-effort.js";
export type ChatThemeMode = "auto" | "plain" | "color";
export type ChatKeymapMode = "default" | "vim";

/**
 * Named permission posture (Phase Y) — the single source of truth the HUD shows and Shift+Tab (Phase W) cycles,
 * mirroring Claude Code / Codex. Each maps to a concrete approval-gate policy (see approval-gate.ts):
 *  - `default`     ask on every risky action (file edit/delete, shell exec) — the safe baseline.
 *  - `auto-edit`   auto-approve in-workspace FILE EDITS; still prompt for delete + shell.
 *  - `plan`        read-only: block ALL mutations/exec (the agent proposes, never acts).
 *  - `full-access` auto-approve everything (loud RED HUD; opt-in only, never the default).
 */
export type ChatPermissionMode = "default" | "auto-edit" | "plan" | "full-access";

/** Browser-tool autonomy is deliberately independent from file and shell permission posture. */
export type ChatBrowserAutonomy = "auto" | "approve";
export const CHAT_BROWSER_AUTONOMY_MODES: readonly ChatBrowserAutonomy[] = ["auto", "approve"] as const;

/**
 * The shipped posture. Named so `createDefaultChatOperatorState` and the approval gate's fallback for a
 * caller that supplies no getter (background lanes) cannot disagree about what "no choice made" means —
 * GATE-CMP-003 was read off exactly that pair. `auto` is safe to ship only because the gate's waiver is
 * scoped to explicitly read-only browser tools in a non-reduced directory (browser-approval-posture.ts).
 */
export const DEFAULT_CHAT_BROWSER_AUTONOMY: ChatBrowserAutonomy = "auto";

export function normalizeBrowserAutonomy(token: string): ChatBrowserAutonomy | undefined {
  const value = token.trim().toLowerCase();
  if (value === "auto" || value === "autonomous" || value === "on" || value === "yes") return "auto";
  if (value === "approve" || value === "ask" || value === "gate" || value === "off" || value === "manual") return "approve";
  return undefined;
}

export const CHAT_PERMISSION_MODES: readonly ChatPermissionMode[] = ["default", "auto-edit", "plan", "full-access"] as const;

/** The opt-in "grant full tool access at launch" flags. `--dangerously-allow-all-tools` is the canonical
 *  spelling; `--yolo` / `--full-access` are documented aliases. Kept here so BOTH the line-mode path
 *  (chat-command.ts) and the interactive TUI (live-controller.ts) resolve them identically. */
export const FULL_ACCESS_LAUNCH_FLAGS: readonly string[] = ["--dangerously-allow-all-tools", "--yolo", "--full-access"] as const;

/** True when any full-access launch flag is present. Opt-in only; never inferred — the gate stays
 *  fail-closed without one. Pure so it can be unit-tested without spinning up a controller. */
export function launchRequestsFullAccess(args: readonly string[]): boolean {
  return FULL_ACCESS_LAUNCH_FLAGS.some((flag) => args.includes(flag));
}
/** The Shift+Tab cycle order — `full-access` is intentionally EXCLUDED (reachable only via explicit `/mode
 *  full-access`) so a careless cycle can't drop the user into auto-approve-everything. */
export const CHAT_PERMISSION_CYCLE: readonly ChatPermissionMode[] = ["default", "auto-edit", "plan"] as const;

/**
 * A one-line, user-facing gloss of what each permission mode actually does (for the HUD/`/mode` feedback).
 *
 * GATE-CMP-019 recorded `default`'s line as an OVERSTATEMENT, and it was. It read "prompt before every
 * risky action" and the word that failed was EVERY — twice over:
 *   - the nine read-only browser tools, each annotated `risk: "high"` (`personal-tools.ts`
 *     `personal.browser`), run unattended under it, which is exactly what the `auto` browser autonomy
 *     default buys (`browser-approval-posture.ts`);
 *   - a `/approve <prefix>` session entry and a saved durable "always" rule skip the prompt for a
 *     HIGH-risk command line (`approval-gate.ts` `approveTerminalCommand`), which is the whole point
 *     of them — and the thing a reduced directory withholds.
 * The line below claims what the gate actually enforces, and names both exceptions rather than
 * denying them. Deliberately NOT "every risky action, except …": `approveNonShellTool` auto-approves
 * a tool assessed `moderate` too, so a universal claim with two carve-outs would still be false. The
 * full picture is the `/safety` receipt, which already itemises the session prefixes.
 */
export function describePermissionMode(mode: ChatPermissionMode): string {
  switch (mode) {
    case "default": return "default (ask) — high-risk actions prompt, except read-only browser steps (/browser) and approvals you already granted";
    case "auto-edit": return "auto-edit — file edits auto-approved; delete & shell still ask";
    case "plan": return "plan (read-only) — propose only; no edits or commands run";
    case "full-access": return "FULL ACCESS — everything auto-approved (use with care)";
  }
}

/** Every plan-mode refusal starts with this, so a surface can tell the posture from a failure. */
export const PLAN_MODE_REFUSAL_PREFIX = "plan mode (read-only):";

/**
 * Tokens that look like a permission mode but must NEVER grant full access, on any surface. `/yolo`
 * is a safety receipt (it does not turn off confirmations), and `/mode` advertises only
 * `default|auto-edit|plan|full-access`; a hidden `yolo`, `bypass` or `all` alias would be a quiet
 * weaken path. Full access takes the loud, named `/mode full-access` (or the launch flag).
 */
const HIDDEN_FULL_ACCESS_ALIASES: ReadonlySet<string> = new Set(["yolo", "bypass", "all"]);

/** Is this user-typed token one of the hidden full-access aliases every surface refuses? */
export function isHiddenFullAccessAlias(token: string): boolean {
  return HIDDEN_FULL_ACCESS_ALIASES.has(token.trim().toLowerCase());
}

/**
 * The one refusal every surface prints for a hidden full-access alias. `surface` names the surface
 * ("TUI" → "is not a TUI mode name", the words the TUI has always printed); line mode omits it.
 */
export function hiddenFullAccessRefusal(token: string, surface?: string): string {
  const noun = surface === undefined ? "mode name" : `${surface} mode name`;
  return `"${token}" is not a ${noun}. /yolo does not turn off approvals. To opt into full auto-approve, type /mode full-access (loud, named).`;
}

/**
 * Normalize a user-typed mode token (with common aliases) to a ChatPermissionMode, or undefined if
 * unknown. The hidden full-access aliases are unknown here, so no caller can grant full access by them.
 */
export function normalizePermissionMode(token: string): ChatPermissionMode | undefined {
  const t = token.trim().toLowerCase();
  switch (t) {
    case "default": case "ask": case "normal": return "default";
    case "auto-edit": case "autoedit": case "edit": case "edits": case "accept-edits": return "auto-edit";
    case "plan": case "read-only": case "readonly": case "ro": return "plan";
    case "full-access": case "full": return "full-access";
    default: return undefined;
  }
}

export interface ChatFeedbackItem {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
}

// GATE-RW-204 — fastMode/effort/effortBeforeFast come in from `operator-effort-posture`, which owns every transition over them.
export interface ChatOperatorState extends MutableChatEffortPosture {
  rawMode: boolean;
  verboseMode: boolean;
  /** `/personality` — the voice to answer in ("terse", "skeptical"). */
  personality: string;
  /**
   * `/output-style` (`/style`) — the shape of the answer ("bullet points", "sections"). Its own
   * setting: it used to write `personality`, so setting a style silently replaced the personality.
   */
  outputStyle: string;
  goal: string | undefined;
  title: string | undefined;
  /**
   * Line mode sets one of {@link ChatThemeMode} (`/theme auto|plain|color`); the interactive TUI owns its
   * theme and mirrors its own name here (`nebula`, `forge`, … — see `syncDisplayPreferences`), so every
   * receipt that reports the theme names the one on screen. Only `"plain"` changes behaviour.
   */
  theme: string;
  statusline: boolean;
  keymap: ChatKeymapMode;
  vimMode: boolean;
  activeAgent: string | undefined;
  sideNotes: string[];
  feedbackItems: ChatFeedbackItem[];
  approvedCommandPrefixes: string[];
  /**
   * GATE-CT-018 — the workspace paths this conversation has DECLINED a write to, absolute. It lives
   * on the session state rather than inside the approval handler's closure because the handler is
   * rebuilt mid-conversation (a `/model` switch, a provider recovery) and a decline that a rebuild
   * forgets is a decline the model can wait out. `@omega/core`'s `createDeclinedWriteLedger` is the
   * behaviour over this array; `/new` starts a fresh conversation and a fresh list.
   */
  declinedWritePaths: string[];
  extraReadDirs: string[];
  /** Session-scoped repository roots explicitly granted file-tool writes by `/add-dir --write`. */
  extraWritableDirs?: string[];
  archivedAt: string | undefined;
  /** Named permission posture (Phase Y). Drives the approval-gate policy + the HUD mode tag. */
  permissionMode: ChatPermissionMode;
  /** Browser-tool approval posture. */
  browserAutonomy: ChatBrowserAutonomy;
  /**
   * The effort level last set per model (`/effort` on that model), keyed by `effortMemoryKey`. A model with no
   * entry takes the session's `effort`, fitted to the levels it offers (`model-effort-profile.ts`).
   */
  effortByModel?: Record<string, ChatNativeReasoningEffort>;
  /** True once `/effort` (or a launch flag) has chosen an effort this session. */
  effortChosen?: boolean;
  /**
   * The operator's fast-tier choice on routes that offer one (`/fast` there). Absent keeps each route's own
   * default; it never changes the effort level.
   */
  fastTier?: boolean;
  /**
   * True while `/fast` (or `/config thinking=off`) holds every model at low effort on a route with no fast tier;
   * an explicit `/effort` ends it.
   */
  fastSteering?: boolean;
  /** Active reusable named permission profile, if any. */
  permissionProfile: string | undefined;
  /** Chat language preference; `auto` follows LC_ALL, LC_MESSAGES, LANG, then LANGUAGE. */
  locale?: ChatLocale;
}

export interface ChatOperatorSnapshot {
  readonly rawMode: boolean;
  readonly verboseMode: boolean;
  readonly fastMode: boolean;
  readonly effort: ChatEffortMode;
  readonly personality: string;
  // Optional on the snapshot VIEW for the same reason as `permissionMode` below.
  readonly outputStyle?: string;
  readonly goal: string | undefined;
  readonly title: string | undefined;
  readonly theme: string;
  readonly statusline: boolean;
  readonly keymap: ChatKeymapMode;
  readonly vimMode: boolean;
  readonly activeAgent: string | undefined;
  readonly sideNotes: readonly string[];
  readonly feedbackCount: number;
  readonly approvedCommands: readonly string[];
  readonly extraReadDirs: readonly string[];
  readonly extraWritableDirs?: readonly string[];
  readonly archivedAt: string | undefined;
  // Optional on the snapshot VIEW (real `operatorSnapshot()` always sets it); kept optional so the many
  // hand-built test/status fixtures of this view don't all have to specify it.
  readonly permissionMode?: ChatPermissionMode;
}

export interface ChatOperatorDefaults {
  readonly effort?: string;
  readonly title?: string;
  readonly theme?: ChatThemeMode;
  readonly statusline?: boolean;
  readonly keymap?: ChatKeymapMode;
  readonly vimMode?: boolean;
  readonly locale?: ChatLocale;
}

export function createDefaultChatOperatorState(): ChatOperatorState {
  return {
    rawMode: false,
    verboseMode: false,
    fastMode: false,
    effort: "medium",
    effortBeforeFast: undefined,
    personality: "default",
    outputStyle: "default",
    goal: undefined,
    title: undefined,
    theme: "auto",
    statusline: true,
    keymap: "default",
    vimMode: false,
    activeAgent: undefined,
    sideNotes: [],
    feedbackItems: [],
    approvedCommandPrefixes: [],
    declinedWritePaths: [],
    extraReadDirs: [],
    extraWritableDirs: [],
    archivedAt: undefined,
    permissionMode: "default",
    browserAutonomy: DEFAULT_CHAT_BROWSER_AUTONOMY,
    permissionProfile: undefined,
    locale: "auto"
  };
}

export function createChatOperatorState(defaults: ChatOperatorDefaults | undefined): ChatOperatorState {
  const state = createDefaultChatOperatorState();
  if (defaults === undefined) {
    return state;
  }
  if (defaults.effort !== undefined) {
    const normalizedEffort = normalizeChatEffortMode(defaults.effort);
    if (normalizedEffort !== undefined) {
      state.effort = normalizedEffort;
    }
  }
  if (defaults.title !== undefined && defaults.title.trim().length > 0) {
    state.title = truncateText(defaults.title.trim(), 120);
  }
  if (defaults.theme !== undefined) {
    state.theme = defaults.theme;
  }
  if (defaults.statusline !== undefined) {
    state.statusline = defaults.statusline;
  }
  if (defaults.keymap !== undefined) {
    state.keymap = defaults.keymap;
    state.vimMode = defaults.keymap === "vim";
  }
  if (defaults.vimMode !== undefined) {
    state.vimMode = defaults.vimMode;
    state.keymap = defaults.vimMode ? "vim" : "default";
  }
  if (defaults.locale !== undefined) {
    state.locale = defaults.locale;
  }
  return state;
}

export function operatorSnapshot(state: ChatOperatorState): ChatOperatorSnapshot {
  return {
    rawMode: state.rawMode,
    verboseMode: state.verboseMode,
    fastMode: state.fastMode,
    effort: state.effort,
    personality: state.personality,
    outputStyle: state.outputStyle,
    goal: state.goal,
    title: state.title,
    theme: state.theme,
    statusline: state.statusline,
    keymap: state.keymap,
    vimMode: state.vimMode,
    activeAgent: state.activeAgent,
    sideNotes: [...state.sideNotes],
    feedbackCount: state.feedbackItems.length,
    approvedCommands: [...state.approvedCommandPrefixes],
    extraReadDirs: [...state.extraReadDirs],
    ...(state.extraWritableDirs !== undefined && state.extraWritableDirs.length > 0
      ? { extraWritableDirs: [...state.extraWritableDirs] }
      : {}),
    archivedAt: state.archivedAt,
    permissionMode: state.permissionMode
  };
}

export function chatRichEnabled(baseRich: boolean, state: ChatOperatorState): boolean {
  return baseRich && !state.rawMode && state.theme !== "plain";
}

export function applyOperatorControlFrame(input: string, state: ChatOperatorState): string {
  const lines: string[] = [];
  if (state.personality !== "default") {
    lines.push(`Personality: ${state.personality}.`);
  }
  if (state.outputStyle !== "default") {
    lines.push(`Output style: ${state.outputStyle}.`);
  }
  if (state.goal !== undefined) {
    lines.push(`Active goal: ${state.goal}`);
  }
  if (state.activeAgent !== undefined) {
    lines.push(`Preferred agent lane: ${state.activeAgent}. Stay within that lane's scope unless the task clearly requires the main agent.`);
  }
  if (state.sideNotes.length > 0) {
    lines.push("Side-channel notes:");
    for (const note of state.sideNotes.slice(-5)) {
      lines.push(`- ${note}`);
    }
  }
  if (lines.length === 0) {
    return input;
  }
  return [
    "<operator-control-plane>",
    ...lines,
    "</operator-control-plane>",
    "",
    input
  ].join("\n");
}

export function formatOperatorOneLine(snapshot: ChatOperatorSnapshot): string {
  const effectiveEffort = effectiveChatEffort(snapshot);
  const parts = [
    `effort=${effectiveEffort}`,
    `raw=${snapshot.rawMode ? "on" : "off"}`,
    `verbose=${snapshot.verboseMode ? "on" : "off"}`,
    `theme=${snapshot.theme}`,
    `keymap=${snapshot.keymap}`
  ];
  if (snapshot.goal !== undefined) {
    parts.push(`goal=${truncateText(oneLine(snapshot.goal), 40)}`);
  }
  if (snapshot.personality !== "default") {
    parts.push(`personality=${truncateText(oneLine(snapshot.personality), 32)}`);
  }
  if (snapshot.outputStyle !== undefined && snapshot.outputStyle !== "default") {
    parts.push(`style=${truncateText(oneLine(snapshot.outputStyle), 32)}`);
  }
  if (snapshot.activeAgent !== undefined) {
    parts.push(`agent=${snapshot.activeAgent}`);
  }
  if (snapshot.sideNotes.length > 0) {
    parts.push(`sideNotes=${snapshot.sideNotes.length}`);
  }
  if (snapshot.approvedCommands.length > 0) {
    parts.push(`approvals=${snapshot.approvedCommands.length}`);
  }
  return parts.join(" · ");
}

export function formatControlReceipt(command: string, payload: Record<string, unknown>, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ [command]: payload })}\n`;
  }
  const detail = Object.entries(payload)
    .map(([key, value]) => `${key}=${formatControlValue(value)}`)
    .join(" · ");
  return `\n  ${command}: ${detail}\n`;
}

export function formatControlError(command: string, reason: string, json: boolean): string {
  return json
    ? `${JSON.stringify({ [command]: { ok: false, reason } })}\n`
    : `\n  ${command}: ${reason}\n`;
}

export function parseBooleanToggle(input: string, current: boolean): boolean | undefined {
  const trimmed = input.trim().toLowerCase();
  if (trimmed.length === 0) {
    return !current;
  }
  if (/^(on|true|yes|y|1|enable|enabled)$/.test(trimmed)) {
    return true;
  }
  if (/^(off|false|no|n|0|disable|disabled)$/.test(trimmed)) {
    return false;
  }
  return undefined;
}

export { canonicalChatEffortMode, effectiveChatEffort, isEffortMode };

export function isThemeMode(value: string): value is ChatThemeMode {
  return value === "auto" || value === "plain" || value === "color";
}

export function handleFeedbackCommand(note: string, state: ChatOperatorState, json: boolean): string {
  if (note.length === 0) {
    const items = state.feedbackItems.map(({ id, text, createdAt }) => ({ id, text, createdAt }));
    if (json) {
      return `${JSON.stringify({ feedback: { items } })}\n`;
    }
    if (items.length === 0) {
      return "\n  No feedback recorded in this session.\n";
    }
    return `\n  feedback (${items.length}):\n${items.map((item) => `    ${item.id}  ${item.text}`).join("\n")}\n`;
  }
  const item: ChatFeedbackItem = {
    id: `fb-${state.feedbackItems.length + 1}`,
    text: truncateText(note, 500),
    createdAt: new Date().toISOString()
  };
  state.feedbackItems.push(item);
  return json
    ? `${JSON.stringify({ feedback: { ok: true, item } })}\n`
    : `\n  feedback recorded: ${item.id}\n`;
}

export function handleSideNoteCommand(note: string, state: ChatOperatorState, json: boolean): string {
  if (note.length === 0) {
    if (json) {
      return `${JSON.stringify({ side: { notes: state.sideNotes } })}\n`;
    }
    if (state.sideNotes.length === 0) {
      // GATE-RW-205 — the empty state also has to say what to do about it.
      return `\n${formatChatEmptyStateReceipt("side", "  ")}\n`;
    }
    return `\n  side notes:\n${state.sideNotes.map((item, index) => `    ${index + 1}. ${item}`).join("\n")}\n`;
  }
  if (/^(clear|reset|none)$/i.test(note)) {
    const cleared = state.sideNotes.length;
    state.sideNotes.length = 0;
    return json
      ? `${JSON.stringify({ side: { cleared } })}\n`
      : `\n  cleared ${cleared} side note(s).\n`;
  }
  pushUniqueBounded(state.sideNotes, truncateText(note, 240), 12);
  return json
    ? `${JSON.stringify({ side: { ok: true, notes: state.sideNotes } })}\n`
    : `\n  side note added (${state.sideNotes.length} active).\n`;
}

export function pushUniqueBounded(items: string[], value: string, max: number): void {
  const normalized = normalizeWhitespace(value);
  if (normalized.length === 0) {
    return;
  }
  const existing = items.findIndex((item) => item === normalized);
  if (existing >= 0) {
    items.splice(existing, 1);
  }
  items.push(normalized);
  while (items.length > max) {
    items.shift();
  }
}

export function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** Lossless word-list identity for the existing session prefix store, never display or execution. */
export function commandApprovalPrefix(argv: readonly string[]): string {
  return argv.map((word) => /^[A-Za-z0-9_./:@%+,-]+$/u.test(word)
    ? word : "'" + word.replace(/'/g, "'\\''") + "'").join(" ");
}

export function commandMatchesApprovedPrefix(command: string | readonly string[], prefix: string): boolean {
  // The warning predicate is also the grant floor, including EXACT replay. Inspect raw bytes before
  // parsing: quote removal or whitespace handling must never erase the reason to ask again.
  if (hasHiddenApprovalText(command) || hasHiddenApprovalText(prefix)) return false;
  // Prefixes are POSIX word lists (including losslessly quoted structured grants), on every host.
  // The gate supplies the executor's canonical argv; string callers retain ordinary word-list grants.
  const candidate = typeof command === "string" ? planTerminalExecCommand(command, [], "linux") : { kind: "argv" as const, argv: command };
  const granted = planTerminalExecCommand(prefix, [], "linux");
  return candidate.kind === "argv" && granted.kind === "argv" && granted.argv.length > 0
    && granted.argv[0] !== "" && granted.argv.length <= candidate.argv.length
    && granted.argv.every((word, index) => word === candidate.argv[index]);
}

function formatControlValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? "on" : "off";
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  if (value === undefined || value === null) {
    return "none";
  }
  return JSON.stringify(value);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** What honours a vim setting that line mode refuses: the full-screen command, and the config key. */
export const VIM_SETTING_HONOURED_BY = {
  keymap: { fullScreenTerminal: "/keymap vim|default", config: "terminalPreferences.keymap" },
  vim: { fullScreenTerminal: "/vim on|off", config: "terminalPreferences.vimMode" }
} as const;

/**
 * OT-FIX-TUI-2 — the named refusal of a vim setting in line mode (`/vim on`, `/keymap vim`, `/config vim=on`):
 * line mode has no vim editing, so the setting would only be a flag that `/status` and the status line read.
 * The error says what honours it instead and that nothing changed. `reason` is `full-screen-terminal-only`.
 * Shared by terminal-preferences-surface (`/vim`, `/keymap`) and config-surface (`/config`, `/settings`).
 */
export function formatFullScreenOnlyRefusal(
  line: string,
  parsed: { readonly token: string; readonly args: readonly string[]; readonly json: boolean },
  setting: "keymap" | "vim"
): string {
  const token = parsed.token || line.trim().split(/\s+/, 1)[0] || "";
  const input = line.trim();
  const args = parsed.args.join(" ");
  const honouredBy = VIM_SETTING_HONOURED_BY[setting];
  const typed = input.replace(/\s+--json\b/g, "").trim();
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input,
        token,
        reason: "full-screen-terminal-only",
        ...(args.length > 0 ? { args } : {}),
        detail: "line mode has no vim editing",
        changed: false,
        honouredBy,
        next: {
          show: `/${setting} --json`,
          help: `/help ${setting}`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${typed} \u2014 line mode has no vim editing.`,
    `  Vim keys are a full-screen terminal setting: ${setting === "keymap" ? "/keymap vim" : "/vim on"} in the full-screen terminal turns them on and saves the choice.`,
    `  To start the full-screen terminal with vim keys, set ${setting === "keymap" ? "terminalPreferences.keymap to \"vim\"" : "terminalPreferences.vimMode to true"} in the chat config (~/.omega/config.json).`,
    `  Nothing was changed. /${setting} alone shows the preference.`,
    ""
  ].join("\n");
}

/**
 * `--browser-approve`: the session starts with browser autonomy `approve`, so every browser action asks
 * first, reads included, the same posture the full-screen terminal's `/browser approve` sets. Line mode
 * used to accept the flag and ignore it (only the full-screen controller applied it), so a scripted
 * `omega chat --no-tui --browser-approve` still auto-ran every read-only browser action. A session with
 * no terminal to ask at (output piped or captured) declines each browser action instead. Returns `state`.
 */
export function applyLaunchBrowserAutonomy<T extends { browserAutonomy: ChatBrowserAutonomy }>(
  state: T,
  args: readonly string[]
): T {
  if (args.includes("--browser-approve")) {
    state.browserAutonomy = "approve";
  }
  return state;
}
