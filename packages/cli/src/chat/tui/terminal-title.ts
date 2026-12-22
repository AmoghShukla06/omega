/**
 * The terminal's window and tab title while the full-screen chat runs.
 *
 * Without this the tab reads "node", the program the terminal sees in the foreground. The chat names
 * it "omega · <project>" at start and "omega · <task>" once the first message says what the session
 * is for. A running turn puts {@link TERMINAL_TITLE_BUSY_MARKER} in front. `/title` (alias `/rename`)
 * names the session by hand, and that name wins over the derived heading. `/new`, `/reset`, `/resume`
 * and `/clear` (alias `/cls`) start the heading again, so the next message names the task. The App
 * clears the view itself, without the controller, and reports it through `noteViewCleared`.
 *
 * The heading is derived without a model call ({@link deriveTaskHeading}), and is ready the moment
 * the message is sent.
 *
 * A title is written only when stdout is a terminal, CI is unset, TERM is not `dumb` and
 * OMEGA_NO_TERMINAL_TITLE is unset ({@link terminalTitleEnabled}). The title the terminal had before
 * is pushed onto its title stack at start (CSI 22;0 t). At exit an empty title is written and the
 * stack popped (CSI 23;0 t), so a terminal without a stack falls back to its own default.
 *
 * Writes follow state changes only, at most one a second ({@link TERMINAL_TITLE_MIN_INTERVAL_MS}),
 * and a notification's title ("● Omega — action required", notify.ts) is left alone until the
 * notifier hands the title back or the user sends the next line. The chat owns the title from start
 * to process exit: once it has restored the terminal's title, or when titles are off, the notifier
 * writes no title either ({@link notificationMayRetitle}).
 *
 * Text from the session reaches a title only through {@link sanitizeTitleText}: escape sequences,
 * control, bidi and line-separator characters are removed, so a message cannot retitle or reprogram
 * the terminal.
 */
import { regExpReplace } from "../../own-fields.js";
import { looksLikeSecretValue } from "../credential-value.js";
import { redactSensitiveText } from "../local-diagnostics.js";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "../terminal-text-sanitizer.js";
import type { ChatTuiController } from "./types.js";
import { formatLaneAttentionSummary, type LaneAttentionSummary } from "../lane-attention.js";

const ESC = "\u001b";
const BEL = "\u0007";

/** Save the terminal's current window and icon titles on its title stack (xterm, iTerm2, kitty, VTE; others ignore it). */
export const TERMINAL_TITLE_PUSH = `${ESC}[22;0t`;
/** Restore the titles {@link TERMINAL_TITLE_PUSH} saved. */
export const TERMINAL_TITLE_POP = `${ESC}[23;0t`;
/** Any value but empty, `0` or `false` turns the terminal title off. */
export const TERMINAL_TITLE_DISABLE_ENV = "OMEGA_NO_TERMINAL_TITLE";
/** The name every title starts with. */
export const TERMINAL_TITLE_NAME = "omega";
/** Put in front of the title while a turn or command runs. */
export const TERMINAL_TITLE_BUSY_MARKER = "◐ ";
/** The longest derived heading, in characters (code points). */
export const TASK_HEADING_MAX_CHARS = 40;
/** The longest label (a `/title` name, a project folder) a title carries, in characters. */
export const TERMINAL_TITLE_LABEL_MAX_CHARS = 60;
/** At most one title write per this many milliseconds. */
export const TERMINAL_TITLE_MIN_INTERVAL_MS = 1_000;

const SEPARATOR = " · ";
const TASK_HEADING_MAX_WORDS = 8;
/** Only the start of a message is read: a pasted file arrives here expanded, and its tail never names the task. */
const HEADING_SCAN_CHARS = 2_000;
const ELLIPSIS = "…";

/** Commands after which the next message names the task again. */
const HEADING_RESET_COMMANDS: ReadonlySet<string> = new Set([
  "/new",
  "/reset",
  "/resume",
  "/clear",
  "/cls",
]);

/** Openers that say nothing about the task, matched as whole words from the start, longest first. */
const LEADING_FILLER: readonly (readonly string[])[] = [
  ["i", "would", "like", "you", "to"],
  ["i'd", "like", "you", "to"],
  ["i", "want", "you", "to"],
  ["i", "need", "you", "to"],
  ["help", "me", "with"],
  ["i", "want", "to"],
  ["i", "need", "to"],
  ["can", "you"],
  ["could", "you"],
  ["would", "you"],
  ["will", "you"],
  ["can", "u"],
  ["help", "me"],
  ["let's"],
  ["lets"],
  ["please"],
  ["pls"],
  ["plz"],
  ["hey"],
  ["hi"],
  ["hello"],
  ["ok"],
  ["okay"],
  ["so"],
  ["now"],
  ["just"],
  ["omega"],
];

/** Words a heading never ends on when it had to stop early ("fix the bug in the" reads as cut). */
const TRAILING_CONNECTORS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "at",
  "by",
  "from",
  "into",
  "about",
  "as",
  "that",
  "this",
  "is",
  "are",
  "my",
  "our",
  "your",
  "its",
]);

const LEADING_PUNCTUATION = /^[\s"'`“”‘’«»()[\]{}<>*_~,;:@]+/u;
const TRAILING_PUNCTUATION = /[\s"'`“”‘’«»()[\]{}<>*_~,;:.!?…]+$/u;
const URL_HOST = /^[a-z][a-z0-9+.-]*:\/\/([^/\s?#]+)/iu;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** U+2028 and U+2029 end a line; the terminal sanitizer drops them, which would glue two words together. */
const LINE_SEPARATORS = /[\u2028\u2029]/gu;

/**
 * `text` made safe for a title: escape sequences (with their payloads), control, bidi and Unicode
 * line-separator characters removed or turned into spaces, whitespace runs collapsed, ends trimmed.
 */
export function sanitizeTitleText(text: string): string {
  // Through the RegExp methods captured at load (own-fields.ts): code in the process cannot answer this cleanup.
  const cleaned = replaceControlCharsWithSpaces(
    sanitizeExternalTerminalText(regExpReplace(text, LINE_SEPARATORS, " ")),
  );
  return regExpReplace(cleaned, /\s+/gu, " ").trim();
}

/** OSC 0: set the window and icon (tab) title. The payload is sanitized here, whatever the caller did. */
export function terminalTitleSequence(title: string): string {
  return `${ESC}]0;${sanitizeTitleText(title)}${BEL}`;
}

/** At most `max` characters (code points, so a pair is never split), with an ellipsis when cut. */
function clipChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join("")}${ELLIPSIS}`;
}

function charCount(text: string): number {
  return Array.from(text).length;
}

/** One word of a heading, or undefined when the token says nothing a title should show. */
function headingWord(token: string): string | undefined {
  // A credential the redactor masked; the masks read `[redacted]`, `[redacted-key]`, `Bearer [redacted]`.
  if (/\[redacted/iu.test(token)) return undefined;
  const host = URL_HOST.exec(token)?.[1];
  // A link reads as its host (without any user:password@ part).
  const word = (host !== undefined ? (host.split("@").pop() ?? "") : token)
    .replace(LEADING_PUNCTUATION, "")
    .replace(TRAILING_PUNCTUATION, "");
  if (!LETTER_OR_DIGIT.test(word)) return undefined;
  // A key or an assignment (`API_KEY=…`) never belongs in a window title, which other people can see.
  if (ASSIGNMENT.test(word) || looksLikeSecretValue(word)) return undefined;
  return word;
}

function withoutLeadingFiller(words: readonly string[]): readonly string[] {
  let rest = words;
  for (;;) {
    const lower = rest.map((word) => word.toLowerCase());
    const filler = LEADING_FILLER.find((phrase) =>
      phrase.every((part, index) => lower[index] === part),
    );
    if (filler === undefined) return rest;
    rest = rest.slice(filler.length);
  }
}

/**
 * A short heading for the task a message asks for: the first meaningful line's first words, at most
 * {@link TASK_HEADING_MAX_WORDS} and {@link TASK_HEADING_MAX_CHARS} characters, the user's own words in
 * their own case. Openers such as "can you" or "please" are dropped, a link becomes its host, and
 * anything secret-shaped is left out. Deterministic and model-free. Undefined when the message holds
 * nothing to name (a greeting, a lone `?`), so a later message can name the task instead.
 */
export function deriveTaskHeading(message: string): string | undefined {
  // Cut the scan window, never a character: a pair split at the cut would leave half a character.
  const scanned = message.slice(0, HEADING_SCAN_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
  const line = sanitizeExternalTerminalText(scanned.replace(LINE_SEPARATORS, "\n"))
    .split("\n")
    .map((candidate) => candidate.trim())
    .find((candidate) => LETTER_OR_DIGIT.test(candidate));
  if (line === undefined) return undefined;
  const tokens = redactSensitiveText(replaceControlCharsWithSpaces(line)).split(/\s+/u);
  const words = withoutLeadingFiller(
    tokens.map(headingWord).filter((word): word is string => word !== undefined),
  );
  const first = words[0];
  if (first === undefined) return undefined;
  if (charCount(first) > TASK_HEADING_MAX_CHARS) return clipChars(first, TASK_HEADING_MAX_CHARS);
  const picked: string[] = [];
  let length = 0;
  for (const word of words.slice(0, TASK_HEADING_MAX_WORDS)) {
    const next = picked.length === 0 ? charCount(word) : length + 1 + charCount(word);
    if (next > TASK_HEADING_MAX_CHARS) break;
    picked.push(word);
    length = next;
  }
  if (picked.length < words.length) {
    while (
      picked.length > 1 &&
      TRAILING_CONNECTORS.has((picked[picked.length - 1] ?? "").toLowerCase())
    )
      picked.pop();
  }
  return picked.join(" ");
}

/** "omega", "omega · <label>", with the busy marker in front while something runs. */
export function composeTerminalTitle(input: {
  readonly label?: string | undefined;
  readonly busy?: boolean;
  readonly backgroundAttention?: LaneAttentionSummary;
}): string {
  const label =
    input.label === undefined
      ? ""
      : clipChars(sanitizeTitleText(input.label), TERMINAL_TITLE_LABEL_MAX_CHARS);
  const attention = input.backgroundAttention === undefined ? undefined : formatLaneAttentionSummary(input.backgroundAttention);
  return `${input.busy === true ? TERMINAL_TITLE_BUSY_MARKER : ""}${TERMINAL_TITLE_NAME}${label.length > 0 ? `${SEPARATOR}${label}` : ""}${attention !== undefined ? `${SEPARATOR}${attention}` : ""}`;
}

function ownEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.hasOwn(env, name) ? env[name] : undefined;
}

function flagSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

/** Whether the chat may set the terminal title: a terminal on stdout, not CI, not TERM=dumb, not turned off. */
export function terminalTitleEnabled(input: {
  readonly isTTY: boolean;
  readonly env: NodeJS.ProcessEnv;
}): boolean {
  if (!input.isTTY) return false;
  if (flagSet(ownEnv(input.env, TERMINAL_TITLE_DISABLE_ENV)) || flagSet(ownEnv(input.env, "CI")))
    return false;
  return ownEnv(input.env, "TERM") !== "dumb";
}

export interface TerminalTitleOptions {
  /** Writes a sequence to the terminal, in order with the chat's own output. */
  readonly write: (sequence: string) => void;
  /** The project folder's name, shown until a task heading or a session title exists. */
  readonly project?: string;
  /** Test seams. */
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
  readonly minIntervalMs?: number;
}

export interface TerminalTitle {
  /** Save the terminal's title and write the first one. */
  open(): void;
  /** A line the user sent: the first task message names the heading; `/new`, `/reset`, `/resume` and `/clear` clear it. */
  noteSubmitted(text: string): void;
  /** The session's own title (`/title`, a resumed session's), which wins over the heading; undefined for none. */
  noteSessionTitle(title: string | undefined): void;
  noteBusy(busy: boolean): void;
  /** Background lanes waiting for the operator or review, shared with the tray. */
  noteBackgroundAttention(attention: LaneAttentionSummary | undefined): void;
  /** A notification set its own title: write nothing until {@link repaint}. */
  hold(): void;
  /** The notification is over: write the current title again. */
  repaint(): void;
  /** The title as it should read now. */
  current(): string;
  /** Between {@link open} and {@link close}. */
  isOpen(): boolean;
  /** Stop writing, and restore the terminal's title through `write` (the exit path's synchronous writer). */
  close(write?: (sequence: string) => void): void;
}

/**
 * Who owns the terminal title in this process: the chat's title (open, or closed at exit, when the
 * terminal has its own title back), `silent` when the full-screen chat runs with titles off, or nobody
 * (line mode, a library host), when notify.ts behaves as it always did.
 */
let owner: TerminalTitle | "silent" | undefined;

/** The full-screen chat runs with titles off ({@link terminalTitleEnabled}): no notification title or reset either. */
export function silenceTerminalTitle(): void {
  owner = "silent";
}

/** notify.ts: whether a notification may write its own title now. */
export function notificationMayRetitle(): boolean {
  return owner === undefined || (owner !== "silent" && owner.isOpen());
}

/** notify.ts: a notification wrote a title; the chat's title waits for {@link repaintTerminalTitle}. */
export function holdTerminalTitle(): void {
  if (owner !== undefined && owner !== "silent") owner.hold();
}

/**
 * notify.ts: the notification is over. The chat's title is written again while the chat runs; after
 * its exit restore, or with titles off, nothing is written. False only when no chat owns the title,
 * so the caller hands the title back to the terminal as before.
 */
export function repaintTerminalTitle(): boolean {
  if (owner === undefined) return false;
  if (owner !== "silent") owner.repaint();
  return true;
}

export function createTerminalTitle(options: TerminalTitleOptions): TerminalTitle {
  const now = options.now ?? Date.now;
  const setTimer =
    options.setTimer ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return timer;
    });
  const clearTimer =
    options.clearTimer ??
    ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const minIntervalMs = options.minIntervalMs ?? TERMINAL_TITLE_MIN_INTERVAL_MS;
  const project = options.project !== undefined ? sanitizeTitleText(options.project) : "";
  let heading: string | undefined;
  let sessionTitle: string | undefined;
  let busy = false;
  let backgroundAttention: LaneAttentionSummary | undefined;
  let held = false;
  let opened = false;
  let closed = false;
  let lastWritten: string | undefined;
  let lastWriteAt: number | undefined;
  let timer: unknown;

  const current = (): string =>
    composeTerminalTitle({
      label: sessionTitle ?? heading ?? project,
      busy,
      ...(backgroundAttention !== undefined ? { backgroundAttention } : {}),
    });
  const write = (title: string, prefix = ""): void => {
    lastWritten = title;
    lastWriteAt = now();
    try {
      options.write(`${prefix}${terminalTitleSequence(title)}`);
    } catch {
      /* a detached terminal: the title is cosmetic, the session goes on */
    }
  };
  const flush = (): void => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    if (!opened || closed || held) return;
    const title = current();
    if (title === lastWritten) return;
    const elapsed = lastWriteAt === undefined ? minIntervalMs : now() - lastWriteAt;
    if (elapsed < minIntervalMs) {
      timer = setTimer(flush, minIntervalMs - elapsed);
      return;
    }
    write(title);
  };
  const update = (): void => {
    // A write already waiting for its slot picks up the newest state when it fires.
    if (timer === undefined) flush();
  };

  const title: TerminalTitle = {
    open() {
      if (opened || closed) return;
      opened = true;
      owner = title;
      write(current(), TERMINAL_TITLE_PUSH);
    },
    noteSubmitted(text) {
      if (held) {
        // The user is back at the keyboard: a notification's title has done its job, so write the chat's again.
        held = false;
        lastWritten = undefined;
      }
      const line = text.trimStart();
      if (line.startsWith("/")) {
        const command = /^\/\S*/u.exec(line)?.[0].toLowerCase();
        if (command !== undefined && HEADING_RESET_COMMANDS.has(command)) heading = undefined;
      } else if (!line.startsWith("!") && heading === undefined) {
        heading = deriveTaskHeading(text);
      }
      update();
    },
    noteSessionTitle(next) {
      const cleaned = next === undefined ? "" : sanitizeTitleText(next);
      const value = cleaned.length > 0 ? cleaned : undefined;
      if (value === sessionTitle) return;
      sessionTitle = value;
      update();
    },
    noteBusy(next) {
      if (next === busy) return;
      busy = next;
      update();
    },
    noteBackgroundAttention(next) {
      const changed = JSON.stringify(next) !== JSON.stringify(backgroundAttention);
      if (!changed) return;
      backgroundAttention = next;
      update();
    },
    hold() {
      if (opened && !closed) held = true;
    },
    repaint() {
      if (!opened || closed) return;
      held = false;
      // The notifier changed the title behind this module's back: write even an unchanged title, now.
      lastWritten = undefined;
      lastWriteAt = undefined;
      flush();
    },
    current,
    isOpen: () => opened && !closed,
    close(restore = options.write) {
      if (closed) return;
      closed = true;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      // Stays the owner: a late notification (an approval aborted by the exit) must not retitle the restored terminal.
      if (!opened) return;
      try {
        // An empty title first: a terminal without a title stack falls back to its own default.
        restore(`${terminalTitleSequence("")}${TERMINAL_TITLE_POP}`);
      } catch {
        /* the terminal is already gone */
      }
    },
  };
  return title;
}

/**
 * Keep `title` in step with the chat: the lines the user sends (`submit`, `dispatchSlash`), the App's
 * own view clear (`noteViewCleared`), and the busy flag and the session's title on every status
 * frame. Wraps the controller's own methods, as runChatTui already wraps `stop`; a title failure
 * never reaches the session.
 */
export function attachTerminalTitle(controller: ChatTuiController, title: TerminalTitle): void {
  const guarded = (step: () => void): void => {
    try {
      step();
    } catch {
      /* the title is cosmetic */
    }
  };
  const submit = controller.submit.bind(controller);
  controller.submit = (text) => {
    guarded(() => title.noteSubmitted(text));
    submit(text);
  };
  const dispatchSlash = controller.dispatchSlash?.bind(controller);
  if (dispatchSlash !== undefined) {
    controller.dispatchSlash = (line) => {
      guarded(() => title.noteSubmitted(line));
      dispatchSlash(line);
    };
  }
  const viewCleared = controller.noteViewCleared?.bind(controller);
  controller.noteViewCleared = () => {
    guarded(() => title.noteSubmitted("/clear"));
    viewCleared?.();
  };
  const start = controller.start.bind(controller);
  controller.start = (handlers) =>
    start({
      ...handlers,
      onStatus: (status) => {
        handlers.onStatus(status);
        guarded(() => {
          if (typeof status.busy === "boolean") title.noteBusy(status.busy);
          if (status.backgroundAttention !== undefined) title.noteBackgroundAttention(status.backgroundAttention);
          title.noteSessionTitle(controller.sessionTitle?.());
        });
      },
    });
}
