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
}

/**
 * Emit a terminal notification through `write` (defaults to stdout). Composes OSC-9 + optional title +
 * optional bell into a single write. No-ops when the message is empty.
 */
export function notifyTerminal(opts: NotifyOptions, write: (s: string) => void = (s) => { process.stdout.write(s); }): void {
  if (opts.message.length === 0) {
    return;
  }
  let out = osc9(opts.message);
  // The notification keeps the title until resetTerminalTitle hands it back; the chat's title waits.
  if (opts.title !== undefined && notificationMayRetitle()) {
    out += setTitle(opts.title);
    holdTerminalTitle();
  }
  if (opts.bell !== false) {
    out += bell();
  }
  write(out);
}
