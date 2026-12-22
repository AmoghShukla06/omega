/**
 * The terminal input guard — the one layer that sees every key event before any `useInput` handler.
 *
 * WHY IT SITS HERE
 *
 * Ink reads stdin, splits it into key events (`input-parser.js`, which already joins an escape
 * sequence split across two reads), and broadcasts each event on its internal stdin emitter. Every
 * `useInput` hook in the tree is a listener on that emitter. Three problems cannot be solved inside a
 * listener, because they happen either before the listeners run or across all of them:
 *
 *  1. INK CRASHES ON SOME ESCAPE SEQUENCES. For a CSI sequence Ink cannot name, `parseKeypress` can
 *     still set `ctrl` (the modifier parse reads `ESC[0m` / `ESC[31m` / `ESC[6n` as "ctrl held"),
 *     `useInput` then sets `input = keypress.name` (undefined), and `input.startsWith` throws inside
 *     the stdin `readable` listener. Nothing catches it: the process dies with the terminal left raw
 *     and bracketed paste on. Pasting `git diff --color=always` output was enough, and so is Ctrl-F1
 *     on xterm (`ESC[1;5P`). This guard drops those events, and contains any listener that throws.
 *
 *  2. A PASTE CARRIES TERMINAL OUTPUT. Inside a bracketed paste every escape sequence is clipboard
 *     content, never a key. Ink still splits them out as key events and strips their ESC, so the
 *     composer received `[31m` as literal draft text. The guard drops escape sequences between the
 *     paste markers (the markers themselves pass, because the composer's paste decoder needs them).
 *
 *  3. CTRL-C TWICE MUST ALWAYS EXIT. The App's own double-press lives in its global key handler, which
 *     stands down whenever an overlay is open and only interrupts while a turn is busy — so an open
 *     overlay, a wedged overlay or a stuck turn made the app impossible to leave from the keyboard.
 *     The guard counts Ctrl-C independently of which handlers are active: the first press passes
 *     through untouched (it interrupts, closes the overlay, or arms the idle hint as before), and a
 *     second press inside the window is consumed and exits.
 *
 *  4. OPTION-AS-META PUNCTUATION ARRIVES AS TEXT. A terminal set to send Option as Meta writes ⌥.
 *     as ESC then `.`. Ink's parser marks ESC+letter and ESC+digit as meta but not ESC+punctuation, so
 *     `useInput` stripped the ESC and delivered a plain `.`: the advertised ⌥, / ⌥. effort keys never
 *     fired and typed `,` and `.` into the draft instead. The guard rewrites that one event into the
 *     kitty-keyboard report for the same chord (`ESC[46;3u`, Alt+`.`), which Ink already surfaces as
 *     `input: "."` with `key.meta` — so every handler sees what the person pressed.
 *
 *  5. A LATE TERMINAL ANSWER IS NOT TYPING. The background query the chat sends at launch (OSC 11,
 *     then DA1) can be answered after its bounded wait, over a slow link, and Ink would deliver the
 *     answer as keys: `]11;rgb:ffff/ffff/ffff\` landed in the draft and reached the model. Outside a
 *     paste, the guard runs every event through `createTerminalReplyFilter` (terminal-input.ts) first.
 *
 *  6. WIN32 INPUT RECORDS ARE NOT DRAFT TEXT. ConPTY can send the Win32 `KEY_EVENT_RECORD` VT form
 *     (`CSI Vk;Sc;Uc;Kd;Cs;Rc _`) when a Windows Terminal is connected to WSL or another ConPTY hop.
 *     The guard decodes key-down records into the same bytes/CSI keys Ink already understands,
 *     drops key-up and modifier-only records, and buffers a record split across reads. The TUI does
 *     not enable `?9001h`; this is a defensive decoder for terminals that already selected the mode.
 *
 * The decision logic is a pure state machine ({@link createTerminalInputGuard}) so every rule is
 * tested without Ink; {@link installTerminalInputGuard} is the thin emitter hook.
 */

import { COMPOSER_ALT_ENTER_MS, createTerminalReplyFilter } from "./terminal-input.js";

const ESC = "\u001b";

/** Bracketed-paste markers as Ink emits them: each is its own event, ESC still attached. */
const PASTE_START_EVENT = `${ESC}[200~`;
const PASTE_END_EVENT = `${ESC}[201~`;

/**
 * A paste whose end marker never arrives must not swallow escape sequences (arrows, Esc) forever. A
 * terminal delivers a paste as one burst, so a gap this long means the paste is over.
 */
export const PASTE_STALE_MS = 1_000;

/** Ctrl-C as a legacy control byte, and as a kitty-keyboard CSI-u report (`c` = 99, ctrl = 5). */
const CTRL_C_LEGACY = "\u0003";
const CTRL_C_KITTY = /^\u001b\[99(?::\d*)*;(\d+)(?::(\d+))?(?:;[\d:]*)?u$/;

/** An SGR colour/attribute sequence. The SGR MOUSE report (`ESC[<…m`) is a real input and is kept. */
const SGR_SEQUENCE = /^\u001b\[[0-9;:]*m$/;
/** An SGR mouse report (press `M` / release `m`). */
const SGR_MOUSE_EVENT = /^\u001b\[<\d+;\d+;\d+[Mm]$/;

/**
 * ConPTY's Win32 input mode (`CSI ? 9001 h`) encodes KEY_EVENT_RECORD as
 * `CSI Vk;Sc;Uc;Kd;Cs;Rc _`. A terminal may omit trailing/default fields, so the parser accepts
 * empty parameters and fills the defaults from Microsoft's protocol: zero for all fields except the
 * repeat count, which defaults to one. The optional ESC covers Ink's normal event and its stripped
 * form for an unknown CSI sequence.
 */
const WIN32_INPUT_RECORD = /^(?:\u001b)?\[([0-9]*(?:;[0-9]*){0,5})_$/;
const WIN32_INPUT_MODE = /^\u001b\[\?9001[hl]$/;
const WIN32_INPUT_PARTIAL = /^(?:\u001b)?\[[0-9;]+$/;
const WIN32_INPUT_PREFIX = /^(?:\u001b)?\[[0-9;]+/;
const WIN32_SHIFT = 0x10;
const WIN32_LEFT_ALT = 0x02;
const WIN32_RIGHT_ALT = 0x01;
const WIN32_LEFT_CTRL = 0x08;
const WIN32_RIGHT_CTRL = 0x04;

interface Win32KeyRecord {
  readonly virtualKey: number;
  readonly unicodeChar: number;
  readonly keyDown: number;
  readonly controlKeyState: number;
  readonly repeatCount: number;
}

function parseWin32InputRecord(event: string): Win32KeyRecord | undefined {
  const match = WIN32_INPUT_RECORD.exec(event);
  if (match === null) {
    return undefined;
  }
  const values = match[1]!.split(";").map((value) => value === "" ? 0 : Number(value));
  const [virtualKey = 0, , unicodeChar = 0, keyDown = 0, controlKeyState = 0, repeatCount = 1] = values;
  if (
    values.some((value) => !Number.isInteger(value) || value < 0)
    || unicodeChar > 0x10_ffff
    || (unicodeChar >= 0xd8_00 && unicodeChar <= 0xdf_ff)
    || (keyDown !== 0 && keyDown !== 1)
    || repeatCount < 1
    || repeatCount > 1_000
  ) {
    return undefined;
  }
  return { virtualKey, unicodeChar, keyDown, controlKeyState, repeatCount };
}

/** True for a complete or malformed Win32 record, so malformed protocol bytes are never typed. */
function looksLikeWin32InputRecord(event: string): boolean {
  return /^(?:\u001b)?\[[0-9;]*_/.test(event);
}

function win32ModifierParam(controlKeyState: number): number {
  let modifier = 1;
  if ((controlKeyState & WIN32_SHIFT) !== 0) modifier += 1;
  if ((controlKeyState & (WIN32_LEFT_ALT | WIN32_RIGHT_ALT)) !== 0) modifier += 2;
  if ((controlKeyState & (WIN32_LEFT_CTRL | WIN32_RIGHT_CTRL)) !== 0) modifier += 4;
  return modifier;
}

const WIN32_SPECIAL_KEYS: Readonly<Record<number, string>> = {
  8: "\x7f", // VK_BACK
  9: "\t", // VK_TAB
  13: "\r", // VK_RETURN
  27: ESC, // VK_ESCAPE
  33: `${ESC}[5~`, // VK_PRIOR
  34: `${ESC}[6~`, // VK_NEXT
  35: `${ESC}[F`, // VK_END
  36: `${ESC}[H`, // VK_HOME
  37: `${ESC}[D`, // VK_LEFT
  38: `${ESC}[A`, // VK_UP
  39: `${ESC}[C`, // VK_RIGHT
  40: `${ESC}[B`, // VK_DOWN
  45: `${ESC}[2~`, // VK_INSERT
  46: `${ESC}[3~`, // VK_DELETE
  112: `${ESC}OP`, // VK_F1
  113: `${ESC}OQ`, // VK_F2
  114: `${ESC}OR`, // VK_F3
  115: `${ESC}OS`, // VK_F4
  116: `${ESC}[15~`, // VK_F5
  117: `${ESC}[17~`, // VK_F6
  118: `${ESC}[18~`, // VK_F7
  119: `${ESC}[19~`, // VK_F8
  120: `${ESC}[20~`, // VK_F9
  121: `${ESC}[21~`, // VK_F10
  122: `${ESC}[23~`, // VK_F11
  123: `${ESC}[24~`, // VK_F12
};

const WIN32_MODIFIED_CSI_KEYS: Readonly<Record<number, string>> = {
  35: "F", 36: "H", 37: "D", 38: "A", 39: "C", 40: "B",
};

/** Convert one Win32 KEY_EVENT_RECORD to bytes that the existing Ink reducer already handles. */
export function decodeWin32InputRecord(event: string): string | undefined {
  const record = parseWin32InputRecord(event);
  if (record === undefined || record.keyDown === 0) {
    return undefined;
  }
  const modifier = win32ModifierParam(record.controlKeyState);
  if (record.unicodeChar !== 0) {
    const text = String.fromCodePoint(record.unicodeChar);
    const withAlt = (record.controlKeyState & (WIN32_LEFT_ALT | WIN32_RIGHT_ALT)) !== 0 && (record.controlKeyState & (WIN32_LEFT_CTRL | WIN32_RIGHT_CTRL)) === 0
      ? `${ESC}${text}`
      : text;
    return withAlt.repeat(record.repeatCount);
  }
  const key = WIN32_SPECIAL_KEYS[record.virtualKey];
  if (key === undefined) {
    // ConPTY can omit UnicodeChar for Ctrl+Alt combinations. Virtual-key values for printable
    // ASCII keys still provide enough information to preserve the chord as Kitty CSI-u.
    if (record.virtualKey >= 0x20 && record.virtualKey <= 0x7e) {
      const hasCtrl = (record.controlKeyState & (WIN32_LEFT_CTRL | WIN32_RIGHT_CTRL)) !== 0;
      const hasShift = (record.controlKeyState & WIN32_SHIFT) !== 0;
      const hasAlt = (record.controlKeyState & (WIN32_LEFT_ALT | WIN32_RIGHT_ALT)) !== 0;
      if (record.virtualKey === 0x43 && hasCtrl && !hasShift && !hasAlt) {
        return CTRL_C_LEGACY;
      }
      const chord = modifier === 1
        ? String.fromCodePoint(record.virtualKey)
        : `${ESC}[${record.virtualKey};${modifier}u`;
      return chord.repeat(record.repeatCount);
    }
    // Modifier-only records and unsupported non-text keys have no useful character representation.
    return undefined;
  }
  if (modifier === 1) {
    return key.repeat(record.repeatCount);
  }
  if (record.virtualKey === 8) return `${ESC}[127;${modifier}u`;
  if (record.virtualKey === 9) return `${ESC}[9;${modifier}u`;
  if (record.virtualKey === 13) return `${ESC}[13;${modifier}u`;
  const final = WIN32_MODIFIED_CSI_KEYS[record.virtualKey];
  if (final !== undefined) return `${ESC}[1;${modifier}${final}`;
  // Modified function keys do not have a safe Ink key name; dropping them is preferable to leaking
  // their CSI bytes into the composer, and the unmodified key remains fully supported above.
  return undefined;
}

// ---- A faithful replica of the part of Ink 6.8's `parseKeypress` that decides the crash ----------
// (ink/build/parse-keypress.js). Kept literal so a reviewer can diff it against the pinned version.
const INK_FN_KEY = /^(?:\x1b+)(O|N|\[|\[\[)(?:(\d+)(?:;(\d+))?([~^$])|(?:1;)?(\d+)?([a-zA-Z]))/;
const INK_KITTY_KEY = /^\x1b\[(\d+)(?:;(\d+)(?::(\d+))?(?:;([\d:]+))?)?u$/;
const INK_KITTY_SPECIAL_KEY = /^\x1b\[(\d+);(\d+):(\d+)([A-Za-z~])$/;
const INK_META_KEY = /^(?:\x1b)([a-zA-Z0-9])$/;
/** Every code Ink's `keyName` table can name. A ctrl-modified code NOT in here is the crash. */
const INK_NAMED_CODES: ReadonlySet<string> = new Set([
  "OP", "OQ", "OR", "OS", "[11~", "[12~", "[13~", "[14~", "[[A", "[[B", "[[C", "[[D", "[[E",
  "[15~", "[17~", "[18~", "[19~", "[20~", "[21~", "[23~", "[24~",
  "[A", "[B", "[C", "[D", "[E", "[F", "[H", "OA", "OB", "OC", "OD", "OE", "OF", "OH",
  "[1~", "[2~", "[3~", "[4~", "[5~", "[6~", "[[5~", "[[6~", "[7~", "[8~",
  "[a", "[b", "[c", "[d", "[e", "[2$", "[3$", "[5$", "[6$", "[7$", "[8$",
  "Oa", "Ob", "Oc", "Od", "Oe", "[2^", "[3^", "[5^", "[6^", "[7^", "[8^", "[Z",
]);

/**
 * ESC followed by one printable ASCII punctuation character — what a terminal with Option-as-Meta sends
 * for ⌥ plus that key. `[ \ ] ^ _` are left out: after ESC they open or close control strings (CSI,
 * ST, OSC, PM, APC), and letters, digits and space are already meta in Ink's own parser.
 */
const META_PUNCTUATION_EVENT = /^\u001b([!-\/:-@`{-~])$/;

/**
 * The event Ink should see for an Option-as-Meta punctuation chord: the kitty-keyboard report for the
 * same key with Alt held (`ESC[<codepoint>;3u`), which Ink 6.8 delivers as `input` = the character
 * with `key.meta` set. `undefined` when the event is not such a chord. Pure.
 */
export function metaPunctuationAsKitty(event: string): string | undefined {
  const match = META_PUNCTUATION_EVENT.exec(event);
  if (match === null) {
    return undefined;
  }
  return `${ESC}[${match[1]!.codePointAt(0)};3u`;
}

/**
 * True when Ink's `useInput` would throw on this event: `parseKeypress` reports `ctrl` for a code its
 * table cannot name, and `useInput` then calls `.startsWith` on the undefined name. Pure.
 */
export function crashesInkKeyParser(sequence: string): boolean {
  if (!sequence.startsWith(ESC)) {
    return false;
  }
  if (INK_KITTY_KEY.test(sequence) || INK_KITTY_SPECIAL_KEY.test(sequence) || INK_META_KEY.test(sequence)) {
    return false;
  }
  const parts = INK_FN_KEY.exec(sequence);
  if (parts === null) {
    return false;
  }
  const code = [parts[1], parts[2], parts[4], parts[6]].filter(Boolean).join("");
  // Mirrors `(parts[3] || parts[5] || 1) - 1`: the STRING "0" is truthy there, so `ESC[0m` reads as
  // modifier -1, whose bit pattern has the ctrl bit set.
  const modifier = Number(parts[3] || parts[5] || 1) - 1;
  return (modifier & 4) !== 0 && !INK_NAMED_CODES.has(code);
}

/** Is this key event Ctrl-C (legacy byte or kitty report, ignoring lock keys and key-release)? Pure. */
export function isCtrlCEvent(event: string): boolean {
  return event === CTRL_C_LEGACY || isKittyCtrlCEvent(event);
}

export interface TerminalInputGuardOptions {
  /** A second Ctrl-C within this window of the first exits. */
  readonly exitWindowMs: number;
  /** Called on the exiting (second) Ctrl-C. The event is consumed; no handler sees it. */
  readonly onExit: () => void;
  /** Called on a first (arming) Ctrl-C. The event still reaches every active handler. */
  readonly onArmed?: () => void;
  /**
   * Offered every SGR mouse report outside a paste; returning true consumes it (no handler sees it).
   * The fullscreen main view uses this to turn the wheel into transcript scrolling without the
   * composer ever receiving the report as text.
   */
  readonly onMouse?: (event: string) => boolean;
  /** Injectable clock; defaults to `Date.now`, read at each event (so a mocked clock is honoured). */
  readonly now?: () => number;
}

export interface TerminalInputGuard {
  /** The event to broadcast (possibly unchanged), or `undefined` to drop it. */
  filter(event: string): string | SplitEscape | undefined;
  /**
   * Forget the armed Ctrl-C. A handler calls this when the press it just saw did something ELSE —
   * idle Ctrl-C with a draft clears the draft — so the next press is a first press again and cannot
   * exit with work the person was never warned about.
   */
  disarm(): void;
}

export function createTerminalInputGuard(options: TerminalInputGuardOptions): TerminalInputGuard {
  const now = options.now ?? (() => Date.now());
  const replies = createTerminalReplyFilter({ now });
  let pasting = false;
  let lastEventAt = 0;
  let lastCtrlCAt: number | undefined;
  let win32Buffer = "";
  let win32Seen = false;

  return {
    filter(raw) {
      let rawEvent = raw;
      // Rule 5: what is pasted is the user's text, so Win32 records are never decoded inside a paste.
      if (!pasting) {
        // A new escape sequence (a paste marker, an arrow) can never continue a split record.
        const buffered = raw.startsWith(ESC) ? "" : win32Buffer;
        win32Buffer = "";
        const candidate = buffered + raw;
        const escaped = candidate.startsWith(ESC);
        // A bare `[…` chunk is a record only once this terminal has sent a real ESC-prefixed one;
        // before that it is the person's typing (`[2024_Q3] report`, `[1]`).
        if (escaped || win32Seen) {
          if (WIN32_INPUT_RECORD.test(candidate)) {
            if (escaped) win32Seen = true;
            const decoded = decodeWin32InputRecord(candidate);
            if (decoded === undefined) {
              return undefined; // key-up and modifier-only records are not key input
            }
            rawEvent = decoded;
          } else if (WIN32_INPUT_PARTIAL.test(candidate)) {
            win32Buffer = candidate;
            return undefined;
          } else if (looksLikeWin32InputRecord(candidate) || (escaped && buffered.length > 0 && WIN32_INPUT_PREFIX.test(candidate))) {
            // A malformed record must not leak its protocol bytes into the composer. Other CSI
            // sequences, including an arrow split after `ESC[`, continue through the normal guard.
            return undefined;
          } else {
            rawEvent = candidate; // not a record after all: typed bytes pass through
          }
        }
      }
      if (WIN32_INPUT_MODE.test(rawEvent)) {
        return undefined;
      }

      // Rule 5, outside a paste only: what is pasted is the user's text, whatever it looks like.
      const event = pasting ? rawEvent : replies.filter(rawEvent);
      if (event === undefined) {
        return undefined; // a terminal's late answer to the background query
      }
      const at = now();
      if (pasting && at - lastEventAt > PASTE_STALE_MS) {
        pasting = false; // the end marker was lost; stop treating keys as clipboard content
      }
      lastEventAt = at;

      if (event === PASTE_START_EVENT) {
        pasting = true;
        return event;
      }
      if (event === PASTE_END_EVENT) {
        pasting = false;
        return event;
      }
      if (pasting) {
        // Clipboard content: text passes, every escape sequence is dropped (it is colour or cursor
        // control from a copied terminal, never a key the user pressed).
        return event.startsWith(ESC) ? undefined : event;
      }

      if (isKittyKeyReleaseEvent(event)) {
        return undefined;
      }

      const normalized = modifyOtherKeysAsKitty(event) ?? normalizeKittyKeypadEnter(event) ?? event;

      if (isCtrlCEvent(normalized)) {
        if (lastCtrlCAt !== undefined && at - lastCtrlCAt < options.exitWindowMs) {
          lastCtrlCAt = undefined;
          options.onExit();
          return undefined;
        }
        lastCtrlCAt = at;
        options.onArmed?.();
        return normalized;
      }

      if (SGR_MOUSE_EVENT.test(normalized) && options.onMouse?.(normalized) === true) {
        return undefined;
      }
      if (crashesInkKeyParser(normalized) || SGR_SEQUENCE.test(normalized)) {
        return undefined;
      }
      // Rule 6 (see splitCoalescedEscape below): ESC + a key that is no live Alt chord is Esc, then the key.
      const coalesced = splitCoalescedEscape(normalized);
      if (coalesced !== undefined && options.metaChordIsLive?.(coalesced) === false) {
        return { kind: "split-escape", char: coalesced };
      }
      return metaPunctuationAsKitty(normalized) ?? normalized;
    },
    disarm() {
      lastCtrlCAt = undefined;
    },
    isPasting() {
      return pasting && now() - lastEventAt <= PASTE_STALE_MS;
    },
  };
}

/** The slice of Node's EventEmitter the hook needs (Ink's internal stdin emitter). */
export interface GuardableEmitter {
  emit(event: string | symbol, ...args: unknown[]): boolean;
  rawListeners(event: string | symbol): Function[];
}

/**
 * Put `guard` in front of every `input` listener on Ink's stdin emitter, and contain a listener that
 * throws (`onListenerError`) so one bad handler costs one key instead of the process. Returns the
 * uninstaller, which restores the original `emit` and drops a held split (rule 6).
 *
 * A split Esc (rule 6) reaches the listeners at once. Its character is held for
 * {@link ESC_SPLIT_CHAR_DELAY_MS}, and every later raw event waits behind it in order, then runs
 * through `filter` when the hold ends (filter state such as paste and Ctrl-C timing is clock-based).
 */
export function installTerminalInputGuard(
  emitter: GuardableEmitter,
  guard: TerminalInputGuard,
  onListenerError: (error: unknown) => void,
): () => void {
  const originalEmit = emitter.emit;
  let held: { readonly timer: ReturnType<typeof setTimeout>; readonly queue: string[] } | undefined;
  const currentHold = (): typeof held => held; // read after a call that may have started a new hold
  const broadcast = (event: string): boolean => {
    const listeners = emitter.rawListeners("input");
    for (const listener of listeners) {
      try {
        listener.call(emitter, event);
      } catch (error) {
        onListenerError(error);
      }
    }
    return listeners.length > 0;
  };
  const deliverKey = (raw: string): boolean => {
    const filtered = guard.filter(raw);
    if (filtered === undefined) {
      return false;
    }
    if (typeof filtered === "string") {
      return broadcast(filtered);
    }
    const sent = broadcast(ESC);
    const queue: string[] = [];
    held = { queue, timer: setTimeout(() => release(filtered.char, queue), ESC_SPLIT_CHAR_DELAY_MS) };
    return sent;
  };
  const deliver = (raw: string): boolean => {
    // Ink hands over a run of plain bytes as ONE event; outside a paste, each key in it is its own event.
    const keys = guard.isPasting() ? [raw] : splitKeyBurst(raw);
    return keys.length === 1 ? deliverKey(raw) : asSharedReadKey(() => deliverBurst(keys, deliverKey));
  };
  const release = (char: string, queue: string[]): void => {
    held = undefined;
    asSharedReadKey(() => broadcast(char)); // a consent surface reads it as the Alt+key it arrived as
    while (queue.length > 0) {
      deliver(queue.shift()!);
      const next = currentHold();
      if (next !== undefined) {
        // A queued event split again: what is left waits behind ITS character, still in order.
        next.queue.push(...queue.splice(0));
        return;
      }
    }
  };
  const guardedEmit = function (this: GuardableEmitter, event: string | symbol, ...args: unknown[]): boolean {
    if (event !== "input") {
      return originalEmit.call(this, event, ...args);
    }
    const raw = typeof args[0] === "string" ? args[0] : String(args[0] ?? "");
    if (held !== undefined) {
      held.queue.push(raw);
      return true;
    }
    return deliver(raw);
  };
  emitter.emit = guardedEmit;
  return () => {
    if (held !== undefined) {
      clearTimeout(held.timer);
      held = undefined;
    }
    if (emitter.emit === guardedEmit) {
      emitter.emit = originalEmit;
    }
  };
}

// ── Kitty / xterm modifyOtherKeys helpers (below line 260 to keep earlier doc citation anchors) ──
const KITTY_LOCK_MODIFIER_MASK = 64 | 128; // CapsLock | NumLock
const KITTY_RELEASE_EVENT = /^\u001b\[\d+(?::\d*)*;\d+:3(?:;[\d:]*)?[A-Za-z~u]$/;
const MODIFY_OTHER_KEYS_EVENT = /^\u001b\[27;(\d+);(\d+)~$/;
const KITTY_KP_ENTER_EVENT = /^\u001b\[57414((?:;\d+(?::\d+)?(?:;[\d:]+)?)?)u$/;

function isKittyCtrlCEvent(event: string): boolean {
  const match = CTRL_C_KITTY.exec(event);
  if (match === null) {
    return false;
  }
  const modifier = Number(match[1]);
  const eventType = match[2] !== undefined ? Number(match[2]) : 1;
  if (!Number.isInteger(modifier) || modifier < 1 || eventType === 3) {
    return false;
  }
  return ((modifier - 1) & ~KITTY_LOCK_MODIFIER_MASK) === 4;
}

/**
 * True when `event` is a Kitty keyboard protocol key-release report (`:3` event type). Ink 6.8's
 * `useInput` does not filter release events, so without dropping them here a terminal with event-type
 * reporting enabled would double-insert newlines on Shift+Enter release or exit on a single Ctrl-C.
 */
export function isKittyKeyReleaseEvent(event: string): boolean {
  return KITTY_RELEASE_EVENT.test(event);
}

/**
 * Rewrite an xterm `modifyOtherKeys` report (`ESC[27;<mod>;<codepoint>~`) into the equivalent Kitty
 * CSI-u sequence (`ESC[<codepoint>;<mod>u`), which Ink 6.8 parses natively into `return`, `shift`,
 * `ctrl`, `meta`, `tab`, `delete`, and printable `input`. Prevents modified keys like Shift+Space
 * (`ESC[27;2;32~`) or Shift+Backspace (`ESC[27;2;127~`) from leaking into the composer as literal text
 * when `modifyOtherKeys` is enabled. Pure.
 */
export function modifyOtherKeysAsKitty(event: string): string | undefined {
  const match = regExpExec(MODIFY_OTHER_KEYS_EVENT, event);
  if (match === null) {
    return undefined;
  }
  const modifier = Number(match[1]);
  const codepoint = Number(match[2]);
  if (
    !Number.isInteger(modifier) || modifier < 1
    || !Number.isInteger(codepoint) || codepoint < 0 || codepoint > 0x10_ffff
    || (codepoint >= 0xd8_00 && codepoint <= 0xdf_ff)
  ) {
    return undefined;
  }
  return `${ESC}[${codepoint};${modifier}u`;
}

/**
 * Rewrite Kitty keypad Enter (`ESC[57414...u`) into standard Return (`ESC[13...u`), preserving
 * modifiers and event types so plain Numpad Enter submits and Shift+Numpad Enter inserts a newline.
 */
export function normalizeKittyKeypadEnter(event: string): string | undefined {
  const match = KITTY_KP_ENTER_EVENT.exec(event);
  if (match === null) {
    return undefined;
  }
  return `${ESC}[13${match[1] ?? ""}u`;
}

// ── Rule 6: an Esc that arrived in the same read as the next key ─────────────────────────────────
//
// A terminal using the legacy key encoding sends Alt+f as ESC then `f`, and a lone Esc as ESC alone.
// When the event loop stalls (launch, the first turn) or a link batches keys, Esc and the next key land
// in ONE stdin read, and Ink 6.8's parser joins them into one Alt+key event. Most Alt chords are not
// bound, so the Composer, vim NORMAL and every overlay ignore the event: the letter AND the Esc (stop
// the turn, close the card, clear the draft) both vanished. A merged read carries no timing, so the
// binding decides, as in vim and Neovim: when the chord would act (`metaChordIsLive`), it stays Alt+key;
// otherwise the guard delivers Esc now and the key after ESC_SPLIT_CHAR_DELAY_MS. The App defers every
// Esc action by COMPOSER_ALT_ENTER_MS, so the key lands after those timers, exactly like Esc, a pause,
// then the key. The kitty keyboard protocol never merges (Esc is `ESC[27u`), so it is unaffected.

/** What `filter` returns for a merged ESC + key that is no live chord: deliver Esc, then `char`. */
export interface SplitEscape {
  readonly kind: "split-escape";
  readonly char: string;
}

export interface TerminalInputGuardOptions {
  /**
   * Rule 6: would Alt+`ch` act right now? Asked only for a legacy ESC + printable ASCII event. False
   * splits it into Esc then `ch`. Omitted: every chord is live (the event passes as before).
   */
  readonly metaChordIsLive?: (ch: string) => boolean;
}

/**
 * Consent safety. The held key was typed as part of ESC + key, and the Esc delivered ahead of it can
 * leave an ARMED approval card under it: the Esc was spent handing a card the keys (its arrival
 * barrier), closing the card's full view, or abandoning a submit the controller never acknowledged.
 * A `1` landing there would grant the command. So while the held key is broadcast, consent surfaces
 * (the approval card, the trust prompt) read it through {@link asConsentKey}: still Alt+key, which
 * every consent rule treats as stray text that never decides. Listeners run synchronously inside the
 * broadcast, so the flag never reaches any other key.
 *
 * The keys of one shared read ({@link splitKeyBurst}) get the same treatment: an Enter that came in the
 * same read as a Backspace was aimed at the draft, so at a card it is text, never the answer.
 */
let deliveringSharedReadKey = false;

function asSharedReadKey<T>(send: () => T): T {
  const outer = deliveringSharedReadKey;
  deliveringSharedReadKey = true;
  try {
    return send();
  } finally {
    deliveringSharedReadKey = outer;
  }
}

/** The key as a consent surface must judge it: a key split out of a shared read is Alt+key, never Enter or Tab. */
export function asConsentKey<K extends { readonly meta?: boolean; readonly return?: boolean; readonly tab?: boolean }>(key: K): K {
  return deliveringSharedReadKey ? { ...key, meta: true, return: false, tab: false } : key;
}

/** How long a split character waits behind its Esc: past the App's Esc deferral, tied to it. */
export const ESC_SPLIT_CHAR_DELAY_MS = COMPOSER_ALT_ENTER_MS + 5;

/** ESC + one printable ASCII character (space included): the legacy Alt+key form. */
const COALESCED_ESCAPE_EVENT = /^\u001b([ -~])$/;
/**
 * Never split: after ESC these open CSI (`[`) or SS3 (`O`), or start/end a control string (OSC `]`,
 * ST `\`, DCS `P`, SOS `X`, PM `^`, APC `_`), so a split could turn a late terminal reply into an Esc.
 */
const NEVER_SPLIT: ReadonlySet<string> = new Set(["[", "O", "]", "\\", "P", "X", "^", "_"]);

/**
 * The key of a legacy ESC + key event that may be split into Esc then the key, or `undefined` for
 * everything else (CSI/SS3/kitty reports, ESC+CR, ESC+DEL, ESC+ESC, non-ASCII, the never-split set). Pure.
 */
export function splitCoalescedEscape(event: string): string | undefined {
  const match = COALESCED_ESCAPE_EVENT.exec(event);
  if (match === null || NEVER_SPLIT.has(match[1]!)) {
    return undefined;
  }
  return match[1];
}

// ── Several keys in one read ─────────────────────────────────────────────────────────────────────

export interface TerminalInputGuard {
  /** True while a bracketed paste is open (and not stale): its events are clipboard content, never keys. */
  isPasting(): boolean;
}

/** C0 controls other than TAB, LF and CR, plus DEL: each one is a key of its own. */
function isLoneControlKey(char: string): boolean {
  const code = char.charCodeAt(0);
  return code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d);
}

/**
 * Split one Ink event into the keys it holds. A held key, SSH or tmux can put several keys in one read,
 * and Ink's parser emits a run of plain bytes as one event: no handler knew `xyz` + Backspace, or Ctrl-C
 * twice, so all of it was dropped. Each control byte becomes its own event and the text between them
 * stays one run. TAB, LF and CR stay inside the run: the composer's decoder reads them as part of the
 * text (a coalesced Enter, or a paste without markers, which must never submit). An event that holds an
 * escape sequence is left whole. Pure.
 */
export function splitKeyBurst(event: string): readonly string[] {
  if (event.length < 2 || event.includes(ESC) || ![...event].some(isLoneControlKey)) {
    return [event];
  }
  const keys: string[] = [];
  let run = "";
  for (const char of event) {
    if (!isLoneControlKey(char)) {
      run += char;
      continue;
    }
    if (run.length > 0) { keys.push(run); }
    run = "";
    keys.push(char);
  }
  if (run.length > 0) { keys.push(run); }
  return keys;
}

/** Deliver the keys of one read in order. The second Ctrl-C exits: nothing after it is delivered. */
function deliverBurst(keys: readonly string[], deliverKey: (key: string) => boolean): boolean {
  let delivered = false;
  for (const key of keys) {
    const sent = deliverKey(key);
    if (!sent && isCtrlCEvent(key)) { break; }
    delivered ||= sent;
  }
  return delivered;
}

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { regExpExec } from "../../own-fields.js";
