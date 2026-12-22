/**
 * Terminal input decoding — bracketed paste and submit disambiguation.
 *
 * WHY THIS MODULE EXISTS
 *
 * A terminal in bracketed-paste mode (DECSET 2004, which the TUI enables) wraps pasted text in
 * `ESC[200~` … `ESC[201~`. The terminal writes those markers and the payload whenever its buffer
 * flushes, so they arrive as SEPARATE `stdin` "data" events — typically three: the start marker, the
 * payload, the end marker. Ink calls `useInput` once per data event and, for an unrecognised escape
 * sequence, hands the sequence through as ordinary `input` with the leading ESC stripped. So a paste
 * reaches the composer as three unrelated calls carrying `"[200~"`, the text, and `"[201~"`.
 *
 * A per-chunk marker strip cannot fix that: no single chunk contains both a marker and its payload.
 * The markers were therefore inserted into the draft as literal text, and the payload was lost —
 * pasting `burst paste payload` left the composer holding exactly `[201~`, which is what got sent
 * to the model.
 *
 * The reference implementations get this right by decoding paste at the TERMINAL READER, not in the
 * key handler: codex's TUI consumes crossterm's `Event::Paste(String)`, a first-class event type
 * that the reader assembles from the markers before any widget sees a key. This module is that
 * layer for Ink — a small state machine that spans chunks and emits typed events.
 *
 * IT ALSO OWNS SUBMIT DISAMBIGUATION
 *
 * Ink only sets `key.return` when the chunk is EXACTLY the return byte. A fast typist (or any
 * terminal that coalesces its buffer) delivers `"ship it\r"` as ONE chunk, which Ink reports with
 * `key.return === false`. Treating every `\r`-bearing chunk as a paste — the previous rule — turned
 * that Enter into a newline and the message was never sent. The rule here is narrower and matches
 * what the user meant:
 *
 *   - inside a bracketed paste          → newlines are content, never a submit
 *   - single line + one trailing break  → the text, then a submit
 *   - interior line breaks              → an unbracketed multi-line paste, never a submit
 *
 * Everything that is not text, a paste, or a submit is emitted as `raw` and handled by the existing
 * key reducer, so this layer changes nothing for arrows, control chords or editing keys.
 */

/** Bracketed-paste start marker, with or without the ESC that Ink strips. */
const PASTE_START = /\x1b?\[200~/;
/** Bracketed-paste end marker, with or without the ESC that Ink strips. */
const PASTE_END = /\x1b?\[201~/;

/** How long an unterminated paste may stay open before the buffer is flushed anyway (ms). */
export const PASTE_FLUSH_MS = 250;

export type TerminalInputEvent =
  /** Assembled paste payload — insert verbatim, never interpret as keys, never submit. */
  | { readonly kind: "paste"; readonly text: string }
  /** Printable text that arrived alongside a marker or a submit; insert at the cursor. */
  | { readonly kind: "text"; readonly text: string }
  /** The user pressed Enter to send. */
  | { readonly kind: "submit" }
  /**
   * Shift+Enter / Alt+Enter decoded from a CSI or ESC-CR sequence. Insert a newline; never submit
   * and never insert the sequence as draft text (Ink strips ESC and the CSI would otherwise type
   * `[27;2;13~`).
   */
  | { readonly kind: "newline" }
  /**
   * Not paste-related — hand the ORIGINAL chunk and key to the normal reducer. Emitted only when the
   * decoder consumed nothing from the chunk, so it is always the sole event for that chunk; anything
   * else would replay bytes (markers, payload) the decoder already turned into other events.
   */
  | { readonly kind: "raw" };

/**
 * Terminal bytes that mean "newline in the composer", not "type this" and not "submit".
 *
 * Live PTY (xterm modifyOtherKeys / kitty keyboard): Shift+Enter arrives as `CSI 27;2;13~` or
 * `CSI 13;2u`. Ink often strips the leading ESC, so the composer sees `[27;2;13~`. Alt+Enter on
 * macOS terminals is commonly `ESC CR` (`\x1b\r`) — without this check the paste/submit decoder
 * treats the trailing CR as a send.
 */
// CSI newline + Kitty lock-modifier / event-type matchers live at the bottom of this file.

/**
 * Esc then Return within this window is Option/Alt+Enter. Darwin `script` and many PTYs deliver
 * `\x1b\r` as two stdin events (Ink flushes a lone Esc via `setImmediate`, then Return arrives
 * without `meta`). Long enough for that split, short enough that idle Esc-to-clear still feels instant.
 */
export const COMPOSER_ALT_ENTER_MS = 40;

export function isComposerNewlineSequence(chunk: string): boolean {
  if (chunk.length === 0) {
    return false;
  }
  if (chunk === "\x1b\r" || chunk === "\x1b\n") {
    return true;
  }
  return matchesComposerNewlineCsi(chunk);
}

export interface PasteDecoder {
  /**
   * Feed one raw Ink chunk. Returns the events it decoded to, in order. An EMPTY array means the
   * chunk was consumed by an in-progress paste (a marker, or payload still being assembled) and the
   * caller must do nothing — in particular it must not fall through to the key reducer.
   */
  push(chunk: string): readonly TerminalInputEvent[];
  /**
   * Close an unterminated paste and emit what was buffered. Called on a timer so a terminal that
   * opened a paste and never closed it cannot swallow the user's input forever.
   */
  flush(): readonly TerminalInputEvent[];
  /** True while a bracketed paste is open (used to arm the flush timer). */
  isPasting(): boolean;
}

/** CR and CRLF both become LF; a draft only ever holds LF. */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** An OSC string: `ESC ]` … terminated by BEL or ST, or by the end of the payload if unterminated. */
const OSC_SEQUENCE = /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g;
/** A CSI sequence: `ESC [` params intermediates final — SGR colours, cursor moves, mode switches. */
const CSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]?/g;
/** Any other escape: two-byte `ESC x`, plus a trailing lone ESC. */
const OTHER_ESCAPE = /\x1b.?/g;
/** Control bytes a draft must never hold. LF and TAB are content; everything else is not. */
const NON_TEXT_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** Bracketed-paste markers after Ink has stripped the ESC that introduced them. */
const NAKED_PASTE_MARKER = /\[20[01]~/g;

/**
 * What a PASTE is allowed to put in the draft.
 *
 * A paste is not typing: whatever the clipboard holds is inserted verbatim, and the clipboard very
 * often holds TERMINAL OUTPUT — a `git diff`, a failing test log, a stack trace — which carries ANSI
 * escape sequences. Inserted verbatim those bytes are handed straight back to the terminal on the next
 * repaint, so the composer paints colours and moves the cursor on the user's behalf, the wrap
 * arithmetic counts bytes nobody can see, and the message that reaches the model is littered with
 * `ESC[31m`. Control bytes are the same problem in miniature: a pasted BEL makes the terminal beep
 * once per repaint, and a NUL or DEL is simply not text.
 *
 * So a paste keeps its TEXT — including the line breaks and tabs that make it a paste — and loses the
 * escape sequences and control bytes. Nothing here touches ordinary typing or key chords: `raw` chunks
 * bypass this entirely (see {@link TerminalInputEvent}), which is what keeps arrows, ⌥⏎ and every
 * control chord working.
 */
export function sanitizePastedText(text: string): string {
  return text
    .replace(OSC_SEQUENCE, "")
    .replace(CSI_SEQUENCE, "")
    .replace(OTHER_ESCAPE, "")
    .replace(NON_TEXT_CONTROL, "");
}

/**
 * The text a SECURITY PROMPT hands back to the composer when the user typed at it while it was up.
 *
 * The approval and trust overlays replace the composer, so a paste that lands while one is up is
 * delivered to the OVERLAY. The overlays have no paste decoder — that layer belongs to the composer —
 * so the bracketed-paste markers arrive as ordinary printable chunks (Ink strips the ESC, leaving a
 * bare `[200~`) and used to be handed back as if the user had typed them: measured against a live
 * approval prompt, pasting `pasted sentence` produced the draft `[200~pasted sentence[201~`.
 *
 * Returns `undefined` when nothing survives, so a prompt never reports a paste marker as "the user is
 * typing" — that flag arms the Enter barrier, and it must reflect an actual sentence.
 */
export function sanitizeStrayPromptText(text: string): string | undefined {
  const cleaned = sanitizePastedText(text).replace(NAKED_PASTE_MARKER, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Does this chunk carry a bracketed-paste marker (start or end, with or without the ESC Ink strips)?
 *
 * {@link sanitizeStrayPromptText} erases the markers, which is right for the draft but hides the one
 * fact a security prompt needs: a PASTE is arriving, and a paste is never a keystroke. Ink's parser
 * hands a prompt a pasted `1` as three events — `[200~`, `1`, `[201~` — so the prompt must notice the
 * marker event itself, or the bare `1` that follows reads as a deliberate keypress. Measured before
 * this existed: pasting `1` at an armed approval card ran the command once.
 */
export function carriesPasteMarker(text: string): boolean {
  return PASTE_START.test(text) || PASTE_END.test(text);
}

/**
 * Decode a run of input that is NOT inside a bracketed paste.
 *
 * `nextToMarker` is true when this run shares its chunk with a bracketed-paste marker — on EITHER
 * side of it. That matters for two reasons:
 *
 *  1. the run is proven to be pasted content (or typing the terminal glued onto a paste) rather than
 *     a keypress, so it must be inserted as text even when it is a single plain line;
 *  2. `raw` means "the decoder consumed nothing — replay the ORIGINAL chunk through the key
 *     reducer", and the original chunk still contains the marker and the payload that this decoder
 *     already consumed. Emitting `raw` for part of a chunk therefore re-injects the marker as draft
 *     text and duplicates the payload: `"before\x1b[200~inside"` + `"\x1b[201~"` produced the draft
 *     `before[200~insideinside`. A run that is not the whole chunk can never be `raw`.
 */
/** Emit a paste, minus the escape sequences and control bytes a draft must never hold. */
function pasteEvent(text: string): readonly TerminalInputEvent[] {
  const clean = sanitizePastedText(text);
  return clean.length > 0 ? [{ kind: "paste", text: clean }] : [];
}

/** Emit paste-adjacent text under the same rule; an all-escape run emits nothing rather than junk. */
function textEvent(text: string): readonly TerminalInputEvent[] {
  const clean = sanitizePastedText(text);
  return clean.length > 0 ? [{ kind: "text", text: clean }] : [];
}

function decodePlainRun(run: string, nextToMarker: boolean): readonly TerminalInputEvent[] {
  if (run.length === 0 || isKittyKeyReleaseSequence(run)) {
    return [];
  }
  // Before submit-disambiguation: `\x1b\r` normalizes to `\x1b\n` and would otherwise become
  // "text + submit", which is how advertised ⌥⏎ sent the draft on a real PTY.
  if (isComposerNewlineSequence(run) || isComposerNewlineSequence(normalizeNewlines(run))) {
    return [{ kind: "newline" }];
  }
  const normalized = normalizeNewlines(run);
  if (!normalized.includes("\n")) {
    // No line break: ordinary typing (or a control chord). The existing reducer already handles
    // both correctly, so leave it alone — unless a marker in the same chunk proved otherwise.
    return nextToMarker ? textEvent(normalized) : [{ kind: "raw" }];
  }

  const lines = normalized.split("\n");
  const endsWithBreak = lines[lines.length - 1] === "";
  const body = endsWithBreak ? lines.slice(0, -1) : lines;

  if (!endsWithBreak || body.length > 1) {
    // Interior line breaks ⇒ multi-line content. This is a paste from a terminal that did not
    // bracket it; inserting it must never submit, or half the paste would be sent as a message.
    return pasteEvent(normalized);
  }

  // Exactly one line followed by one break: the user typed a line and pressed Enter, and the
  // terminal coalesced both into one chunk. Send it.
  const head = body[0] ?? "";
  return head.length > 0
    ? [...textEvent(head), { kind: "submit" }]
    : [{ kind: "submit" }];
}

/**
 * How long after the chat starts a late answer to its terminal-background query is still dropped, at
 * the least: the filter stays armed until this has passed AND the user has typed something.
 *
 * At launch the chat asks the terminal for its background colour (OSC 11, then DA1; see
 * terminal-background.ts) and waits a bounded time. Over a slow SSH or tmux link the answer can come
 * after that wait, when Ink already owns stdin. Ink's parser splits `ESC ] 11 ; rgb:ffff/ffff/ffff
 * ESC \` into the events `ESC ]`, `11;rgb:ffff/ffff/ffff` and `ESC \`, and strips each ESC, so the
 * composer used to receive `]11;rgb:ffff/ffff/ffff\` as typing, and the model got it in the prompt.
 * A clock alone is not enough: on a loaded machine the process can read an answer that arrived in
 * time seconds later, so the window only closes once a keystroke has come after it.
 */
export const TERMINAL_REPLY_WINDOW_MS = 3_000;

const REPLY_ESC = "\x1b";
/** A DA1 answer (`ESC [ ? <params> c`): never a key, at any time. */
const DA1_REPLY_EVENT = /^\x1b\[\?[0-9;]*c$/;
/** A DA1 answer whose ESC Ink delivered alone (a read split right after it). */
const DA1_REPLY_STRIPPED = /^\[\?[0-9;]*c$/;
/** The OSC introducer as Ink emits it: its own event, ESC attached. */
const OSC_OPEN_EVENT = "\x1b]";
/** String Terminator (`ESC \`) as Ink emits it: its own event. */
const ST_EVENT = "\x1b\\";
/** The start of an OSC reply's payload: the command number and its `;` (`11;` for a background answer). */
const OSC_PAYLOAD_START = /^\d+;/;
/** An OSC reply whose ESC Ink delivered alone: `]11;…` as one event. */
const OSC_STRIPPED_START = /^\]\d+;/;
/**
 * A reply body longer than this is not a colour report; stop swallowing. The longest one is
 * `11;rgba:ffff/ffff/ffff/ffff` (27 characters).
 */
const OSC_REPLY_MAX = 64;
/** What ends a payload: BEL and the 8-bit String Terminator end the reply; a line break cuts it. */
const OSC_PAYLOAD_END = /[\x07\x9c\r\n]/;

export interface TerminalReplyFilter {
  /**
   * Feed one key event exactly as Ink's stdin emitter broadcasts it (ESC still attached). Returns the
   * event to deliver, what is left of it after a reply's terminator, or `undefined` to drop it.
   */
  filter(event: string): string | undefined;
}

/**
 * Drops a terminal's late answers to the background query before any key handler sees them (X12).
 *
 * - A DA1 answer (`ESC [ ? … c`) is dropped whenever it comes: no key produces it.
 * - While armed, an `ESC ]` event opens an OSC reply. Its payload (`11;rgb:…`) and its terminator (BEL
 *   at the end of the payload event, or the `ESC \` event) are dropped with it; anything after a BEL
 *   in the same event is kept. A payload event that arrives with its ESC already split off (`]11;…`),
 *   a DA1 answer in the same state (`[?62;22c`), and a terminator split into a lone `ESC` and `\` are
 *   dropped too. An event that is not a payload (`ESC ]` was ⌥] followed by typing) ends the reply at
 *   once and is delivered; so does any other escape sequence. An 8-bit ST (U+009C) ends a reply as BEL
 *   does. A line break is never part of a reply: it ends one cut before its terminator and is delivered.
 *   An event whose text before its first terminator would take the payload past 64 characters (a colour
 *   report is at most 27) is delivered whole. A cut reply never swallows Enter or more than 64 characters.
 * - It stays armed until {@link TERMINAL_REPLY_WINDOW_MS} has passed since creation (the chat creates
 *   it as it mounts, right after the query) AND an event that is not part of a reply has been
 *   delivered. Bytes keep their order, so an answer the terminal sent before the user typed is always
 *   read while the filter is armed, however late the process gets to read it.
 *
 * Pure state machine; `now` is injectable for tests.
 */
export function createTerminalReplyFilter(options: { readonly windowMs?: number; readonly now?: () => number } = {}): TerminalReplyFilter {
  const now = options.now ?? (() => Date.now());
  const closesAt = now() + (options.windowMs ?? TERMINAL_REPLY_WINDOW_MS);
  /** `open`: `ESC ]` seen, payload not yet; `body`: inside the payload; `esc`: a lone ESC inside it. */
  let state: "idle" | "open" | "body" | "esc" = "idle";
  let swallowed = 0;
  let typed = false;
  const armed = (): boolean => !typed || now() < closesAt;
  const deliver = (event: string): string => {
    typed = true;
    return event;
  };
  /**
   * Drop a payload event up to its BEL or 8-bit ST and deliver what follows; a line break is never part
   * of a reply, so it ends a cut reply and is delivered. An event whose text before its first terminator
   * would take the payload past {@link OSC_REPLY_MAX} is not part of a colour report: delivered whole.
   */
  const payload = (event: string): string | undefined => {
    const end = event.search(OSC_PAYLOAD_END);
    if (swallowed + (end >= 0 ? end : event.length) > OSC_REPLY_MAX) {
      state = "idle";
      return deliver(event);
    }
    if (end >= 0) {
      state = "idle";
      const cut = event[end] === "\r" || event[end] === "\n";
      const rest = event.slice(cut ? end : end + 1);
      return rest.length > 0 ? deliver(rest) : undefined;
    }
    swallowed += event.length;
    state = "body";
    return undefined;
  };

  return {
    filter(event) {
      if (DA1_REPLY_EVENT.test(event)) {
        return undefined;
      }
      if (state === "idle") {
        if (!armed()) {
          return deliver(event);
        }
        if (event === OSC_OPEN_EVENT) {
          state = "open";
          swallowed = 0;
          return undefined;
        }
        if (OSC_STRIPPED_START.test(event)) {
          swallowed = 0;
          return payload(event);
        }
        return DA1_REPLY_STRIPPED.test(event) ? undefined : deliver(event);
      }
      if (state === "esc") {
        state = "idle"; // the lone ESC was the first half of a split terminator, or the reply is over
        return event.startsWith("\\") ? (event.length > 1 ? deliver(event.slice(1)) : undefined) : deliver(event);
      }
      if (event === ST_EVENT) {
        state = "idle";
        return undefined;
      }
      if (state === "body" && event === REPLY_ESC) {
        state = "esc";
        return undefined;
      }
      if (event.startsWith(REPLY_ESC) || (state === "open" && !OSC_PAYLOAD_START.test(event))) {
        state = "idle"; // not a reply after all: deliver this event as it is
        return deliver(event);
      }
      return payload(event);
    },
  };
}

export function createPasteDecoder(): PasteDecoder {
  let pasting = false;
  let buffer = "";

  const push = (chunk: string): readonly TerminalInputEvent[] => {
    if (chunk.length === 0) {
      // Ink blanks `input` for named keys (Enter, arrows, Escape…). Nothing to decode — but a chunk
      // arriving mid-paste is still part of the paste, so only pass it through when idle.
      return pasting ? [] : [{ kind: "raw" }];
    }

    const events: TerminalInputEvent[] = [];
    let rest = chunk;
    let sawMarker = false;

    while (rest.length > 0) {
      if (!pasting) {
        const start = PASTE_START.exec(rest);
        // A CLOSING marker with no paste open is still a marker, never content. This happens when the
        // flush timer already closed a slow paste (the terminal split the three events far apart) and
        // the real `ESC[201~` then arrives late. Emitting it as text is how `[201~` used to end up
        // appended to an otherwise correct draft — measured live as `paced paste payload[201~`.
        const strayEnd = PASTE_END.exec(rest);
        if (strayEnd !== null && (start === null || strayEnd.index < start.index)) {
          // A marker FOLLOWS this run in the same chunk, so the run is not the whole chunk: `true`.
          events.push(...decodePlainRun(rest.slice(0, strayEnd.index), true));
          sawMarker = true;
          rest = rest.slice(strayEnd.index + strayEnd[0].length);
          continue;
        }
        if (start === null) {
          events.push(...decodePlainRun(rest, sawMarker));
          rest = "";
          break;
        }
        // Same here: the start marker follows this run inside the same chunk.
        events.push(...decodePlainRun(rest.slice(0, start.index), true));
        pasting = true;
        buffer = "";
        sawMarker = true;
        rest = rest.slice(start.index + start[0].length);
        continue;
      }

      const end = PASTE_END.exec(rest);
      if (end === null) {
        buffer += rest;
        rest = "";
        break;
      }
      buffer += rest.slice(0, end.index);
      events.push(...pasteEvent(normalizeNewlines(buffer)));
      pasting = false;
      buffer = "";
      sawMarker = true;
      rest = rest.slice(end.index + end[0].length);
    }

    return events;
  };

  const flush = (): readonly TerminalInputEvent[] => {
    if (!pasting) {
      return [];
    }
    const text = normalizeNewlines(buffer);
    pasting = false;
    buffer = "";
    return pasteEvent(text);
  };

  return { push, flush, isPasting: () => pasting };
}

// ── Enhanced keyboard reporting (Kitty CSI-u + xterm modifyOtherKeys) ────────────────────────────
// Kept below line 450 so earlier doc citation line anchors stay unchanged.

/**
 * Request enhanced keyboard reporting so Shift+Enter / Alt+Enter arrive distinctly instead of plain `\r`:
 *  - xterm `modifyOtherKeys=1` (`CSI > 4 ; 1 m`): enables modified Enter/Tab/Space/Backspace on
 *    xterm, tmux (`extended-keys on`), and terminals without Kitty protocol, while leaving standard
 *    Ctrl+letter chords and shifted printable characters unchanged.
 *  - Kitty keyboard protocol push flag 1 (`CSI > 1 u`, disambiguate escape codes): pushes onto the
 *    Kitty mode stack in Ghostty, Kitty, WezTerm, Alacritty, iTerm2, foot, Rio, Zed, etc.
 *
 * Terminals that do not support either sequence ignore unknown private CSI parameters cleanly.
 */
export const KEYBOARD_ENHANCE_ENABLE = "\x1b[>4;1m\x1b[>1u";
/**
 * Symmetric teardown in reverse order: pop our Kitty stack entry first (`CSI < u`), then turn off
 * xterm `modifyOtherKeys` (`CSI > 4 ; 0 m`). Because Kitty's `CSI < u` pops a stack shared with the
 * parent shell, callers use {@link enableKeyboardEnhance} / {@link disableKeyboardEnhance} /
 * {@link consumeKeyboardEnhanceRestore} so each push produces at most one pop.
 */
export const KEYBOARD_ENHANCE_DISABLE = "\x1b[<u\x1b[>4;0m";

export interface TtyControlStream {
  readonly fd?: number;
  readonly isTTY?: boolean;
  write(value: string): unknown;
}

/**
 * Write a constant terminal mode escape sequence directly to the TTY file descriptor when one is
 * attached, bypassing `process.stdout.write` wrappers like `OutputMaskStream`.
 *
 * `OutputMaskStream` can withhold trailing alphanumeric bytes (`1u` of `\x1b[>1u`, `2004l` of
 * `\x1b[?2004l`) as potential secret-prefix tails: on mount that left the terminal with an
 * unterminated `\x1b[>` until the next repaint, and on exit `entry.tsx`'s `writeSync` restore
 * raced ahead of the buffered `2004l`, printing literal `2004l` to the shell. Checking `isatty(fd)`
 * keeps non-TTY test streams (e.g. Vitest spies with a mocked `isTTY: true`) on `output.write`.
 */
export function writeTtyControlSequence(output: TtyControlStream, sequence: string): void {
  if (typeof output.fd === "number" && isatty(output.fd)) {
    try {
      writeSync(output.fd, sequence);
      return;
    } catch {
      // EIO/EBADF: the terminal is already gone.
    }
  }
  try {
    output.write(sequence);
  } catch {
    // stdout may already be gone.
  }
}

let keyboardEnhanceActive = false;

/** True while an {@link enableKeyboardEnhance} push is active and has not yet been popped. */
export function isKeyboardEnhanceActive(): boolean {
  return keyboardEnhanceActive;
}

/** Push enhanced keyboard reporting once; subsequent calls while active are no-ops. */
export function enableKeyboardEnhance(output: TtyControlStream): boolean {
  if (keyboardEnhanceActive) {
    return false;
  }
  keyboardEnhanceActive = true;
  writeTtyControlSequence(output, KEYBOARD_ENHANCE_ENABLE);
  return true;
}

/** Pop enhanced keyboard reporting if and only if active (prevents double-popping the parent shell). */
export function disableKeyboardEnhance(output: TtyControlStream): boolean {
  if (!keyboardEnhanceActive) {
    return false;
  }
  keyboardEnhanceActive = false;
  writeTtyControlSequence(output, KEYBOARD_ENHANCE_DISABLE);
  return true;
}

/**
 * Claim the pending keyboard-enhance teardown for `entry.tsx`'s synchronous lifecycle restore.
 * Returns `true` (and marks inactive) only when an active push has not already been popped by
 * unmount or `$EDITOR` suspend, guaranteeing at most one `\x1b[<u` pop per push.
 */
export function consumeKeyboardEnhanceRestore(): boolean {
  if (!keyboardEnhanceActive) {
    return false;
  }
  keyboardEnhanceActive = false;
  return true;
}

const KITTY_LOCK_MODIFIER_MASK = 64 | 128; // CapsLock | NumLock
const KITTY_NEWLINE_MODIFIER_MASK = 1 | 2 | 32; // Shift | Alt | Meta
const KITTY_ENTER_CSI = /^(?:\x1b)?\[(?:13|57414)(?::\d*)*;(\d+)(?::(\d+))?(?:;[\d:]*)?u$/;
const XTERM_ENTER_CSI = /^(?:\x1b)?\[27;(\d+);13~$/;
const LEGACY_ENTER_CSI = /^(?:\x1b)?\[13;(\d+)(?::(\d+))?~$/;
/** Any Kitty CSI key-release report (`:3` event type), with or without the leading ESC Ink strips. */
const KITTY_KEY_RELEASE_CSI = /^(?:\x1b)?\[\d+(?::\d*)*;\d+:3(?:;[\d:]*)?[A-Za-z~u]$/;

function isNewlineModifier(modParam: number): boolean {
  if (!Number.isInteger(modParam) || modParam < 1) {
    return false;
  }
  const active = (modParam - 1) & ~KITTY_LOCK_MODIFIER_MASK;
  return (active & KITTY_NEWLINE_MODIFIER_MASK) !== 0
    && (active & ~KITTY_NEWLINE_MODIFIER_MASK) === 0;
}

function matchesComposerNewlineCsi(chunk: string): boolean {
  const kitty = KITTY_ENTER_CSI.exec(chunk);
  if (kitty !== null) {
    const mod = Number(kitty[1]);
    const eventType = kitty[2] !== undefined ? Number(kitty[2]) : 1;
    return eventType !== 3 && isNewlineModifier(mod);
  }
  const xterm = XTERM_ENTER_CSI.exec(chunk);
  if (xterm !== null) {
    return isNewlineModifier(Number(xterm[1]));
  }
  const legacy = LEGACY_ENTER_CSI.exec(chunk);
  if (legacy !== null) {
    const mod = Number(legacy[1]);
    const eventType = legacy[2] !== undefined ? Number(legacy[2]) : 1;
    return eventType !== 3 && isNewlineModifier(mod);
  }
  return false;
}

/** True when `chunk` is a Kitty keyboard protocol key-release event (`:3` event type). */
export function isKittyKeyReleaseSequence(chunk: string): boolean {
  return chunk.length > 0 && regExpTest(KITTY_KEY_RELEASE_CSI, chunk);
}

/**
 * Ctrl+Enter as a CSI report (kitty `13;5u`, xterm modifyOtherKeys `27;5;13~`, legacy `13;5~`), with or
 * without the ESC Ink strips. Lock keys are ignored; any other modifier makes it a different chord.
 */
export function isComposerCtrlEnterSequence(chunk: string): boolean {
  const match = KITTY_ENTER_CSI.exec(chunk) ?? XTERM_ENTER_CSI.exec(chunk) ?? LEGACY_ENTER_CSI.exec(chunk);
  if (match === null) return false;
  const mod = Number(match[1]);
  const eventType = match[2] !== undefined ? Number(match[2]) : 1;
  return eventType !== 3 && Number.isInteger(mod) && mod >= 1 && ((mod - 1) & ~KITTY_LOCK_MODIFIER_MASK) === 4;
}

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { writeSync } from "node:fs";
import { isatty } from "node:tty";
import { regExpTest } from "../../own-fields.js";
