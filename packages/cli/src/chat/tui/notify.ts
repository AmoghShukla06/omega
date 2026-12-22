/**
 * Terminal notifications (K7): when the agent is blocked waiting for approval (or finishes a long turn)
 * and you've tabbed away, a desktop notification + bell pulls you back — like Codex's OSC-9 notifier.
 *
 * These are zero-width terminal CONTROL sequences (OSC 9 = desktop notification, OSC 0 = window title,
 * BEL = audible bell). They don't print visible characters, so writing them alongside Ink's render is
 * safe. The builders are pure + tested; `notifyTerminal` writes them through an injectable sink.
 */

import { replaceControlCharsWithSpaces } from "../terminal-text-sanitizer.js";
import { holdTerminalTitle, notificationMayRetitle, repaintTerminalTitle } from "./terminal-title.js";

const ESC = String.fromCharCode(27); // \x1b
const BEL = String.fromCharCode(7); //  \x07

/** OSC 9 desktop notification (supported by Kitty, Ghostty, WezTerm, iTerm2, …). */
export function osc9(message: string): string {
  return `${ESC}]9;${sanitize(message)}${BEL}`;
}

/** OSC 0 set window/tab title (e.g. "● action required"). */
export function setTitle(title: string): string {
  return `${ESC}]0;${sanitize(title)}${BEL}`;
}

/** Audible bell. */
export function bell(): string {
  return BEL;
}

/**
 * W1-04 — hand the window/tab title back to the terminal (empty OSC-0 payload; terminals fall back
 * to their own default). Written once the user is back at the keyboard, so a notification title
 * ("✶ Omega — done", "● Omega — action required") never outlives the state it announced.
 */
export function resetTerminalTitle(write: (s: string) => void = (s) => { process.stdout.write(s); }): void {
  // The full-screen chat owns the title (terminal-title.ts): it puts its task title back, or writes nothing after its
  // exit restore or with titles off.
  if (repaintTerminalTitle()) return;
  write(setTitle(""));
}

/** Strip control chars from notification text so it can't inject further escape sequences. */
function sanitize(text: string): string {
  return replaceControlCharsWithSpaces(text).slice(0, 200);
}

export interface NotifyOptions {
  /** The notification body. */
  readonly message: string;
  /** Optional window-title to set. */
  readonly title?: string;
  /** Ring the bell too. Default true. */
  readonly bell?: boolean;
  /** Environment used to check OSC-9 support (when `osc9` is omitted). */
  readonly env?: NodeJS.ProcessEnv;
  /** Override OSC-9 support detection. When false, falls back to BEL (`\x07`). */
  readonly osc9?: boolean;
  /** When true, the terminal is focused so the alert is suppressed. */
  readonly focused?: boolean;
}

const OSC9_TERM_PROGRAMS = new Set([
  "iterm.app",
  "wezterm",
  "ghostty",
  "hyper",
  "tabby",
  "rio",
  "vscode",
  "warpterminal"
]);

/** True when the terminal environment is known to handle OSC-9 desktop notifications. */
export function supportsOsc9(env: NodeJS.ProcessEnv = process.env): boolean {
  const term = (env.TERM ?? "").trim().toLowerCase();
  if (term === "dumb" || term === "linux") return false;
  const program = (env.TERM_PROGRAM ?? "").trim().toLowerCase();
  if (program === "apple_terminal") return false;
  if (OSC9_TERM_PROGRAMS.has(program)) return true;
  if ((env.WT_SESSION ?? "").trim().length > 0) return true;
  if ((env.KITTY_WINDOW_ID ?? "").trim().length > 0) return true;
  if ((env.ConEmuPID ?? "").trim().length > 0) return true;
  return term.includes("kitty") || term.includes("ghostty") || term.includes("wezterm");
}

/** DECSET 1004 focus-event control sequences for suppressing alerts while focused. */
export const TERMINAL_FOCUS_ENABLE = `${ESC}[?1004h`;
export const TERMINAL_FOCUS_DISABLE = `${ESC}[?1004l`;
export const TERMINAL_FOCUS_IN = `${ESC}[I`;
export const TERMINAL_FOCUS_OUT = `${ESC}[O`;

export interface TerminalFocusTracker {
  readonly isFocused: () => boolean;
  readonly setFocused: (focused: boolean) => void;
  /** Update focus state from a raw stdin chunk and return the chunk without focus sequences. */
  readonly observe: (chunk: string) => string;
}

/** Track terminal focus via DECSET 1004 (`\x1b[I` focus-in, `\x1b[O` focus-out). Default unfocused so terminals without focus reporting are never muted. */
export function createTerminalFocusTracker(initialFocused = false): TerminalFocusTracker {
  let focused = initialFocused;
  return {
    isFocused: () => focused,
    setFocused: (next) => { focused = next; },
    observe: (chunk) => {
      let cleaned = "";
      let idx = 0;
      while (idx < chunk.length) {
        if (chunk.startsWith(TERMINAL_FOCUS_IN, idx)) {
          focused = true;
          idx += TERMINAL_FOCUS_IN.length;
          continue;
        }
        if (chunk.startsWith(TERMINAL_FOCUS_OUT, idx)) {
          focused = false;
          idx += TERMINAL_FOCUS_OUT.length;
          continue;
        }
        cleaned += chunk[idx];
        idx += 1;
      }
      return cleaned;
    }
  };
}

/**
 * Emit a terminal notification through `write` (defaults to stdout). Composes OSC-9 + optional title +
 * optional bell into a single write. Falls back to BEL when OSC-9 is unsupported, and suppresses output
 * while `focused` is true or `message` is empty.
 */
export function notifyTerminal(opts: NotifyOptions, write: (s: string) => void = (s) => { process.stdout.write(s); }): void {
  if (opts.message.length === 0 || opts.focused === true) {
    return;
  }
  const useOsc9 = opts.osc9 ?? (opts.env !== undefined ? supportsOsc9(opts.env) : true);
  let out = useOsc9 ? osc9(opts.message) : "";
  // The notification keeps the title until resetTerminalTitle hands it back; the chat's title waits.
  if (opts.title !== undefined && notificationMayRetitle()) {
    out += setTitle(opts.title);
    holdTerminalTitle();
  }
  if (opts.bell !== false || !useOsc9) {
    out += bell();
  }
  if (out.length > 0) {
    write(out);
  }
}
