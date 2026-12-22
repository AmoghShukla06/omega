/**
 * W2-11 — real `auto` theme: detect whether the terminal background is LIGHT or DARK, truthfully.
 *
 * Detection cascade (first hit wins):
 *   1. env override — `OMEGA_TUI_BACKGROUND=light|dark` (explicit user intent beats measurement).
 *   2. OSC-11 query — ask the terminal for its background color over the raw tty and classify by
 *      luma. This is the only REAL measurement; it needs a request/response round-trip, so it is
 *      injected via {@link TerminalBackgroundIo} (pure-testable). The query is followed by DA1
 *      (`CSI c`), which terminal emulators answer, after any OSC 11 answer: the DA1 reply ends the
 *      wait, so a terminal without OSC 11 costs one round trip, not a timeout. A timeout still
 *      bounds a link that answers nothing in time; a reply that comes after it is dropped by the
 *      chat's input guard (`createTerminalReplyFilter`, terminal-input.ts), never typed into the
 *      composer.
 *   3. COLORFGBG — the ANSI fg;bg index pair some terminals export (rxvt, mintty, konsole).
 *   4. persisted profile — a previous launch's OSC-11 measurement for this `TERM_PROGRAM`, cached
 *      in the W1-06 preference store and used when this launch's query gets no answer.
 *   5. default — nothing detected (`source: "default"`, reported as dark): entry.tsx registers no
 *      background, so `auto` opens on the neutral palette; an explicitly chosen theme is drawn in full.
 *
 * One concern: background detection + its per-profile persistence contract. The `auto` theme
 * resolution itself lives in theme.ts (`setAutoThemeBackground`); the raw-tty wiring lives in
 * entry.tsx, which runs the query BEFORE Ink attaches to stdin, so an answer that arrives in time is
 * read here and never reaches Ink as keystrokes.
 */

export type TerminalBackground = "light" | "dark";

/** Where a resolution came from — receipts and tests can name the mechanism honestly. */
export type TerminalBackgroundSource = "env" | "osc11" | "colorfgbg" | "profile" | "default";

export interface TerminalBackgroundResolution {
  readonly background: TerminalBackground;
  readonly source: TerminalBackgroundSource;
  /** Measured luma 0 (black) … 1 (white); present only for `osc11` (the real measurement). */
  readonly luma?: number;
}

/** The explicit override knob — set `light` or `dark` to skip detection entirely. */
export const TERMINAL_BACKGROUND_ENV_VAR = "OMEGA_TUI_BACKGROUND";

/** The OSC-11 background-color request (BEL-terminated; replies may use BEL or ST). */
export const OSC11_QUERY = "\x1b]11;?\x07";

/**
 * Primary Device Attributes (DA1), sent right after {@link OSC11_QUERY}. Terminal emulators answer it
 * (`ESC [ ? … c`), and answer in order, so its reply is the sentinel that says "no OSC 11 reply is
 * coming" (the technique of the terminal-colorsaurus crate).
 */
export const DA1_QUERY = "\x1b[c";

/**
 * Upper bound on the whole query. A terminal answers DA1 within a round trip, so this is reached
 * only when nothing answers in time (a pseudo-terminal with no emulator, or a link slower than
 * this); a reply that arrives later is dropped by the chat's input guard.
 */
export const OSC11_DEFAULT_TIMEOUT_MS = 300;

/** Luma above this reads as a light background (≤ stays dark — the safe floor on the midpoint). */
export const LIGHT_LUMA_THRESHOLD = 0.5;

/** `OMEGA_TUI_BACKGROUND=light|dark` (case-insensitive); anything else is ignored, not an error. */
export function backgroundFromEnvOverride(env: NodeJS.ProcessEnv): TerminalBackground | undefined {
  const value = (env[TERMINAL_BACKGROUND_ENV_VAR] ?? "").trim().toLowerCase();
  return value === "light" || value === "dark" ? value : undefined;
}

/**
 * The persistence key for a detected background: the terminal app (`TERM_PROGRAM`, e.g. "iTerm.app",
 * "Apple_Terminal", "vscode", "WezTerm"), falling back to `TERM`, then a fixed unknown bucket.
 */
export function terminalProfileKey(env: NodeJS.ProcessEnv): string {
  const program = (env.TERM_PROGRAM ?? "").trim();
  if (program.length > 0) return program;
  const term = (env.TERM ?? "").trim();
  return term.length > 0 ? term : "unknown-terminal";
}

/**
 * Parse an X11-style color spec — the payload of an OSC-11 reply. Accepts `rgb:R/G/B` and
 * `rgba:R/G/B/A` with 1-4 hex digits per channel (each scaled by its own width, per the xterm
 * ctlseqs spec), plus `#RGB`/`#RRGGBB`/`#RRRGGGBBB`/`#RRRRGGGGBBBB`. Returns channels in 0…1.
 */
export function parseX11Color(spec: string): { r: number; g: number; b: number } | undefined {
  const lc = spec.trim().toLowerCase();
  const scaled = (hex: string | undefined): number | undefined => {
    if (hex === undefined || !/^[0-9a-f]{1,4}$/.test(hex)) return undefined;
    return parseInt(hex, 16) / (16 ** hex.length - 1);
  };
  if (lc.startsWith("rgb:") || lc.startsWith("rgba:")) {
    const parts = lc.slice(lc.indexOf(":") + 1).split("/");
    if (parts.length < 3) return undefined;
    const [r, g, b] = [scaled(parts[0]), scaled(parts[1]), scaled(parts[2])];
    return r === undefined || g === undefined || b === undefined ? undefined : { r, g, b };
  }
  if (lc.startsWith("#")) {
    const digits = lc.slice(1);
    if (!/^[0-9a-f]+$/.test(digits) || digits.length % 3 !== 0 || digits.length > 12 || digits.length === 0) {
      return undefined;
    }
    const width = digits.length / 3;
    const channel = (i: number): number | undefined => scaled(digits.slice(i * width, (i + 1) * width));
    const [r, g, b] = [channel(0), channel(1), channel(2)];
    return r === undefined || g === undefined || b === undefined ? undefined : { r, g, b };
  }
  return undefined;
}

/**
 * Perceptual weight of each channel (BT.709). A plain weighted sum (no gamma linearization) is the
 * standard light-vs-dark heuristic — exact colorimetry is overkill for a binary threshold.
 */
export function lumaOf(rgb: { r: number; g: number; b: number }): number {
  return 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
}

/**
 * Find a complete OSC-11 reply (`ESC ] 11 ; <color> BEL|ST`) in the accumulated raw-tty buffer and
 * return its luma. `undefined` = no complete, parseable reply yet (keep buffering until the DA1
 * reply or the timeout).
 */
export function parseOsc11Response(buffer: string): { luma: number } | undefined {
  const start = buffer.lastIndexOf("\x1b]11;");
  if (start < 0) return undefined;
  const payload = buffer.slice(start + 5);
  const bel = payload.indexOf("\x07");
  const st = payload.indexOf("\x1b\\");
  const end = bel >= 0 && (st < 0 || bel < st) ? bel : st;
  if (end < 0) return undefined; // terminator not seen yet — reply may still be streaming in
  const rgb = parseX11Color(payload.slice(0, end));
  return rgb === undefined ? undefined : { luma: lumaOf(rgb) };
}

/** A DA1 reply: `ESC [ ? <params> c`. */
const DA1_REPLY = /\x1b\[\?[0-9;]*c/;

/**
 * Where a complete DA1 reply starts in the accumulated raw-tty buffer, or -1. Pure. Everything an
 * answering terminal sends for {@link OSC11_QUERY} comes before this index.
 */
export function findDa1Response(buffer: string): number {
  return buffer.search(DA1_REPLY);
}

/**
 * `COLORFGBG` is `"<fg>;<bg>"` (sometimes `"<fg>;default;<bg>"`); the LAST field is the background's
 * ANSI index. 0-6 and 8 are the dark palette half; 7 and 9-15 the light half. Non-numeric ("default")
 * or out-of-range values → undefined (a 256-color index would need palette knowledge we don't have).
 */
export function backgroundFromColorFgBg(value: string | undefined): TerminalBackground | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(";");
  const bg = (parts[parts.length - 1] ?? "").trim();
  if (!/^\d{1,2}$/.test(bg)) return undefined;
  const index = Number(bg);
  if (index > 15) return undefined;
  return index === 7 || index >= 9 ? "light" : "dark";
}

/**
 * The raw-tty request/response seam. Pure-testable: tests inject a fake that replies (or doesn't);
 * the real adapter is {@link nodeTerminalBackgroundIo}. `subscribe` attaches a raw byte listener and
 * returns the detach function; the adapter owns raw-mode toggling around the listener's lifetime.
 */
export interface TerminalBackgroundIo {
  readonly isTTY: boolean;
  readonly write: (data: string) => void;
  readonly subscribe: (listener: (chunk: string) => void) => () => void;
  /**
   * Put text typed during the query back for the chat to read, after detaching. Chunks and this text
   * are latin1 byte strings (one char per byte), so UTF-8 survives the round trip. Absent ⇒ dropped.
   */
  readonly unread?: (text: string) => void;
}

/** A complete OSC string (`ESC ]` … BEL or ST), or an unfinished one cut off at the end of the buffer. */
const QUERY_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g;
/** A CSI sequence (a DA1 reply, an arrow key), complete or cut off at the end of the buffer. */
const QUERY_CSI = /\x1b\[[0-?]*[ -/]*[@-~]?/g;
/** Any other escape: `ESC x`, or a lone ESC. */
const QUERY_ESC = /\x1b.?/g;
/** C0 control bytes and DEL, line breaks and tabs included: keys, never text. Bytes ≥ 0x80 are UTF-8. */
const QUERY_CONTROL = /[\x00-\x1f\x7f]/g;

/**
 * The text the user typed while the query was waiting, from its raw buffer: the replies, every other
 * escape sequence and every control byte (Enter, Tab, Ctrl keys) removed. Only text is handed back, so
 * typeahead can fill the composer but can never answer a card drawn after it. Pure.
 */
export function typeaheadFromQueryBuffer(buffer: string): string {
  return buffer.replace(QUERY_OSC, "").replace(QUERY_CSI, "").replace(QUERY_ESC, "").replace(QUERY_CONTROL, "");
}

/**
 * Ask the terminal for its background via OSC-11, followed by the DA1 sentinel, and classify by luma.
 * Settles when the DA1 reply arrives: with the OSC 11 reply seen before it, that measurement; without
 * one, `undefined` at once (the terminal has no OSC 11). On the timeout it settles with an OSC 11
 * reply seen so far, else `undefined`; also `undefined` on a non-tty io, a garbage flood or a write
 * failure — callers fall through the cascade. Never rejects; never holds the process open (the timer
 * is unref'd where supported).
 */
export function queryTerminalBackground(
  io: TerminalBackgroundIo,
  timeoutMs = OSC11_DEFAULT_TIMEOUT_MS,
): Promise<{ background: TerminalBackground; luma: number } | undefined> {
  if (!io.isTTY) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    let measured: { background: TerminalBackground; luma: number } | undefined;
    let detach: (() => void) | undefined;
    const timer = setTimeout(() => finish(measured), timeoutMs);
    if (typeof timer.unref === "function") timer.unref(); // a silent terminal must not keep the CLI alive
    function finish(result: { background: TerminalBackground; luma: number } | undefined): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach?.();
      const typed = typeaheadFromQueryBuffer(buffer);
      if (typed.length > 0) io.unread?.(typed);
      resolve(result);
    }
    detach = io.subscribe((chunk) => {
      if (settled) return;
      buffer += chunk;
      const sentinel = findDa1Response(buffer);
      const reply = parseOsc11Response(sentinel >= 0 ? buffer.slice(0, sentinel) : buffer);
      if (reply !== undefined) {
        measured = { background: reply.luma > LIGHT_LUMA_THRESHOLD ? "light" : "dark", luma: reply.luma };
      }
      if (sentinel >= 0) {
        finish(measured); // DA1 answered: whatever OSC 11 had to say has been said
      } else if (buffer.length > 4096) {
        finish(measured); // garbage flood — stop buffering, fall through the cascade
      }
    });
    if (settled) { detach(); return; } // a synchronous emit settled before detach was assigned
    try {
      io.write(OSC11_QUERY + DA1_QUERY);
    } catch {
      finish(undefined);
    }
  });
}

export interface ResolveTerminalBackgroundOptions {
  readonly env: NodeJS.ProcessEnv;
  /** Present → spend the OSC-11 round-trip (entry gates this with {@link shouldQueryTerminalBackground}). */
  readonly io?: TerminalBackgroundIo;
  /** Persisted per-profile measurements from the preference store (`prefs.backgrounds`). */
  readonly profiles?: Readonly<Record<string, TerminalBackground>>;
  readonly timeoutMs?: number;
}

/** Run the full cascade (module doc). Env override first; OSC-11 only when an io is provided. */
export async function resolveTerminalBackground(
  options: ResolveTerminalBackgroundOptions,
): Promise<TerminalBackgroundResolution> {
  const override = backgroundFromEnvOverride(options.env);
  if (override !== undefined) return { background: override, source: "env" };
  if (options.io !== undefined) {
    const measured = await queryTerminalBackground(options.io, options.timeoutMs);
    if (measured !== undefined) return { background: measured.background, source: "osc11", luma: measured.luma };
  }
  const declared = backgroundFromColorFgBg(options.env.COLORFGBG);
  if (declared !== undefined) return { background: declared, source: "colorfgbg" };
  const remembered = options.profiles?.[terminalProfileKey(options.env)];
  if (remembered !== undefined) return { background: remembered, source: "profile" };
  return { background: "dark", source: "default" };
}

/**
 * Whether a launch spends the OSC-11 round trip (X02, pure): on a real terminal (stdin and stdout
 * both ttys) whose `TERM` is not `dumb`, with `NO_COLOR` unset, for every saved theme but `plain`, a
 * fresh install (no saved theme, so `auto`) included. A `dumb` terminal (Emacs `M-x shell`, for
 * example) parses no escape sequence and answers neither query.
 * Every colour palette uses the answer: `auto` and `forge` pick their palette by it, and the others
 * drop their panel on a known other background; nothing detected leaves an explicit theme whole. No query
 * means no wait: only {@link queryTerminalBackground} arms the timeout; entry.tsx gives it a tty on a yes.
 */
export function shouldQueryTerminalBackground(options: {
  readonly theme: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly isTTY: boolean;
}): boolean {
  const dumb = (options.env.TERM ?? "").trim().toLowerCase() === "dumb";
  return options.isTTY && !dumb && (options.env.NO_COLOR ?? "").length === 0 && options.theme !== "plain";
}

/**
 * The background the TUI registers for this launch (`setAutoThemeBackground`), pure: the resolved
 * one, or `undefined` when nothing detected it (`source: "default"`) — an unknown background, which
 * `auto` meets with the neutral palette and an explicitly chosen theme with its whole palette, fill included.
 */
export function registeredTerminalBackground(resolution: TerminalBackgroundResolution): TerminalBackground | undefined {
  return resolution.source === "default" ? undefined : resolution.background;
}

/**
 * The slice of the W1-06 preference store this module needs (structural — `TuiPreferencesStore`
 * satisfies it). `save` returns whether the write LANDED; persistence here is fail-soft: a `false`
 * only costs the next launch's instant seed, never the live session.
 */
export interface TerminalBackgroundProfileStore {
  readonly load: () => { readonly backgrounds?: Readonly<Record<string, TerminalBackground>> };
  readonly save: (prefs: { readonly backgrounds: Readonly<Record<string, TerminalBackground>> }) => boolean;
}

/**
 * Cache a measured background for this terminal profile. Load-merge-save: the store's `save`
 * replaces the whole `backgrounds` map (top-level per-key merge), so other profiles' entries are
 * re-read and carried forward. Skips the write when the stored value already matches.
 */
export function persistTerminalBackgroundProfile(
  store: TerminalBackgroundProfileStore,
  profileKey: string,
  background: TerminalBackground,
): boolean {
  const current = store.load().backgrounds ?? {};
  if (current[profileKey] === background) return true; // already durable — no write needed
  return store.save({ backgrounds: { ...current, [profileKey]: background } });
}

/**
 * The real raw-tty adapter (thin, logic-free — all decisions live in the pure functions above).
 * Subscribing flips stdin to raw mode (so the reply is delivered unbuffered, not echoed, and never
 * requires Enter); detaching pauses stdin for Ink to claim and leaves it raw. Back in cooked mode the
 * tty would echo an answer that arrives after the bounded wait (`^[]11;rgb:...` on the screen) when
 * Ink takes stdin late, as on a slow start; raw, the answer waits for Ink, whose input guard drops
 * it. Ink restores the mode when it unmounts, and the TUI's exit path restores it on every exit.
 * Text typed during the query is put back on stdin (`unshift`), where Ink reads it first.
 */
export function nodeTerminalBackgroundIo(
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
): TerminalBackgroundIo {
  return {
    isTTY: stdin.isTTY === true && stdout.isTTY === true,
    write: (data) => { writeTtyControlSequence(stdout, data); }, // past the output mask, which would hold back the DA1 `c`
    subscribe: (listener) => {
      const wasRaw = stdin.isRaw === true;
      if (stdin.isTTY === true && !wasRaw) stdin.setRawMode(true);
      const onData = (chunk: Buffer | string): void => {
        listener(typeof chunk === "string" ? chunk : chunk.toString("latin1"));
      };
      stdin.on("data", onData);
      return () => {
        stdin.off("data", onData);
        stdin.pause();
      };
    },
    unread: (text) => { stdin.unshift(Buffer.from(text, "latin1")); },
  };
}

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { writeTtyControlSequence } from "./terminal-input.js";
