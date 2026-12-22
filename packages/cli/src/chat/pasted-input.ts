import { randomInt } from "node:crypto";
import { writeSync } from "node:fs";
import type { Interface, Key } from "node:readline";
import { isatty } from "node:tty";

/**
 * Pasted text for the readline prompts of line-mode chat. Readline submits at every line break, so a pasted block
 * became one model turn per line and could answer whatever question was open. Here a paste is collected whole and
 * handed over as one text.
 */

/** The editing state readline keeps on the live interface, plus the key handler Node's own REPL also replaces. */
type PasteEditor = Omit<Interface, "line" | "cursor"> & {
  line: string;
  cursor: number;
  historyIndex: number;
  readonly history: string[];
  readonly input: NodeJS.ReadableStream;
  clearLine(): void;
  _ttyWrite(text: string | undefined, key: Key | undefined): void;
};

export interface PastedText {
  /** Line breaks are `\n`; control characters and trailing line breaks are removed. */
  readonly text: string;
  /**
   * The terminal sent no paste markers and the block ended with a line break, so no Enter will follow. This may also
   * be typing or a script that arrived in one read.
   */
  readonly entered: boolean;
}

export interface PasteHandlers {
  /** A paste for the line being edited. */
  readonly onPaste: (paste: PastedText) => void;
  /** Identifies the question that is open, `undefined` while a prompt is being composed. A new question is a new object. */
  readonly openQuestion: () => object | undefined;
  /** A pasted block a question did not take. The answer line is already empty; the caller reports it. */
  readonly onRefused: (text: string) => void;
}

export interface PasteInput {
  /** A paste is still arriving: its keys are not commands. */
  active(): boolean;
  /** Ask for paste markers again after something else used the terminal. */
  refresh(): void;
}

/** Input that arrives closer together than this is one block. An answer is taken once nothing followed it this long. */
const QUIET_MS = 100;
/** A marked paste whose end marker was lost is handed over after this silence, so the prompt cannot stay stuck. */
const LOST_END_MARKER_MS = 2_000;

interface Block {
  marked: boolean;
  /** The end marker arrived. */
  ended: boolean;
  raw: string;
  /** The question that was open when the block started. */
  readonly question: object | undefined;
  /** Enter on an answer: it is taken if only line breaks follow within the quiet time. */
  held?: Key | undefined;
}

/** What the terminal is in the middle of sending. It outlives one readline interface: each question may open its own. */
interface TerminalInput {
  block: Block | undefined;
  /** A marked paste went silent without its end marker, so later input may still be the rest of it. */
  unfinished: boolean;
  /** Input since the last line break that a question withheld while a paste is unfinished. */
  withheld: string;
  /** Everything withheld since the paste went silent, kept if its end does arrive. */
  rest: string;
  /** What to type to answer although the paste never ended, and the question it was shown at. */
  release: { readonly code: string; readonly question: object } | undefined;
  /** When a read last ended a line, and the question open then. */
  lineEndedAt: number;
  lineEndedFor: object | undefined;
  /** The current read is Ctrl-C and nothing else. */
  interrupt: boolean;
}

const terminals = new WeakMap<object, TerminalInput>();

function terminalInput(input: object): TerminalInput {
  let state = terminals.get(input);
  if (state === undefined) {
    state = {
      block: undefined,
      unfinished: false,
      withheld: "",
      rest: "",
      release: undefined,
      lineEndedAt: Number.NEGATIVE_INFINITY,
      lineEndedFor: undefined,
      interrupt: false,
    };
    terminals.set(input, state);
  }
  return state;
}

/** Printable text, a tab or a line break. Escape sequences and other control characters are left out of a paste. */
function isPastedText(sequence: string): boolean {
  const code = sequence.charCodeAt(0);
  return code === 9 || code === 10 || code === 13 || (code >= 32 && code < 127) || code >= 160;
}

const plainText = (raw: string): string => raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "");

/** One read that holds a line break and then more text is a block, not a key press. Escape sequences are not text. */
function isBlock(read: string): boolean {
  const unmarked = read.split("\u001b[200~", 1)[0]!;
  return /[\r\n][^\r\n]/.test(
    unmarked.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]?|O[^\r\n]?|[^\r\n])?/g, ""),
  );
}

/**
 * Take over pastes on `rl` until it closes, and ask the terminal to mark them. Every other key still reaches readline,
 * and a line that holds line breaks is submitted by Enter as one `line` event.
 *
 * While a question is open, a pasted block does not answer it: Enter counts once the terminal has been quiet for
 * {@link QUIET_MS} (an unmarked block that pauses for longer looks like typing), and a marked paste that has not ended
 * keeps withholding input. If its end marker never
 * comes, the operator types a code that is made up then and shown on screen, which an earlier paste cannot know. The
 * code only opens the question for typing again.
 */
export function attachPasteInput(rl: Interface, handlers: PasteHandlers): PasteInput {
  const editor = rl as PasteEditor;
  const readlineKey = editor._ttyWrite.bind(editor);
  const mode = holdPasteMode();
  const { openQuestion } = handlers;
  const state = terminalInput(editor.input);
  let timer: NodeJS.Timeout | undefined;
  let afterReads: NodeJS.Immediate | undefined;

  const stopWaiting = (): void => {
    clearTimeout(timer);
    clearImmediate(afterReads);
  };
  /** Input already waiting in the terminal is read before `done` runs, however late the timer was. */
  const whenQuiet = (ms: number, done: () => void): void => {
    stopWaiting();
    timer = setTimeout(() => {
      afterReads = setImmediate(done);
    }, ms);
  };

  const refuse = (raw: string): void => {
    const text = plainText(raw);
    editor.clearLine();
    if (text.length > 0) handlers.onRefused(text);
    else rl.prompt(true);
  };
  const finish = (): void => {
    stopWaiting();
    const block = state.block;
    if (block === undefined) return;
    state.block = undefined;
    const current = openQuestion();
    if (block.held !== undefined) {
      if (current !== block.question) return; // the question it answered is gone
      if (editor.line.includes("\n")) submitEditedLine(rl);
      else readlineKey(block.held.sequence, block.held);
      return;
    }
    const lost = block.marked && !block.ended;
    if (lost)
      Object.assign(state, { unfinished: true, withheld: "", rest: "", release: undefined });
    const text = plainText(block.raw);
    if (current !== undefined) {
      // One pasted value may be an answer, once the operator presses Enter on it.
      const oneValue = block.marked && !lost && block.question === current && !text.includes("\n");
      if (!oneValue) refuse(block.raw);
      else if (text.length > 0) handlers.onPaste({ text, entered: false });
      if (lost) showRelease(current);
      return;
    }
    const entered =
      !block.marked && !block.ended && block.question === undefined && /[\r\n]$/.test(block.raw);
    if (text.length > 0) handlers.onPaste({ text, entered });
  };
  const waitForMore = (): void => {
    const block = state.block;
    if (block !== undefined)
      whenQuiet(block.marked && !block.ended ? LOST_END_MARKER_MS : QUIET_MS, finish);
    else if (state.unfinished && openQuestion() !== undefined) whenQuiet(QUIET_MS, checkRelease);
  };

  const showRelease = (current: object): void => {
    const code = String(randomInt(1_000, 10_000));
    state.withheld = "";
    state.release = { code, question: current };
    process.stdout.write(
      `\n  The end of the paste has not arrived, so input is not used as an answer yet.\n  To answer now, type ${code} and press Enter (it is not shown as you type).\n`,
    );
    rl.prompt(true);
  };
  const checkRelease = (): void => {
    const current = openQuestion();
    if (!state.unfinished || current === undefined) return;
    const entered = /[\r\n]/.test(state.withheld);
    if (state.release?.question === current && !entered) return;
    if (state.release?.question === current && plainText(state.withheld) === state.release.code) {
      state.unfinished = false;
      state.withheld = "";
      state.release = undefined;
      process.stdout.write("\n  You can answer now.\n");
      rl.prompt(true);
      return;
    }
    showRelease(current); // a new code each time, so a paste cannot work through them
  };

  // Runs before readline decodes the same read.
  const onData = (chunk: Buffer | string): void => {
    const read = typeof chunk === "string" ? chunk : chunk.toString("latin1");
    const current = openQuestion();
    const now = performance.now();
    const continues = now - state.lineEndedAt < QUIET_MS && state.lineEndedFor !== current;
    if (/[\r\n]/.test(read)) Object.assign(state, { lineEndedAt: now, lineEndedFor: current });
    state.interrupt = read === "\u0003";
    if (state.block === undefined && !state.interrupt) {
      // A question opened in the middle of a block: the rest of the block is not its answer.
      if (current !== undefined && continues && !state.unfinished) {
        state.block = { marked: false, ended: false, raw: "", question: undefined };
      } else if (current === undefined && isBlock(read)) {
        state.block = { marked: false, ended: false, raw: "", question: undefined };
      }
    }
    if (!state.interrupt) waitForMore();
  };
  editor.input.prependListener("data", onData);

  const pasteStart = (): void => {
    const current = openQuestion();
    state.unfinished = false;
    state.withheld = "";
    if (state.block !== undefined && current !== undefined) {
      Object.assign(state.block, { marked: true, ended: false, held: undefined });
    } else {
      finish();
      state.block = { marked: true, ended: false, raw: "", question: current };
    }
    waitForMore();
  };
  const pasteEnd = (): void => {
    const current = openQuestion();
    if (state.unfinished) {
      state.unfinished = false;
      state.withheld = "";
      state.release = undefined;
      if (current !== undefined)
        state.block ??= { marked: true, ended: true, raw: state.rest, question: undefined };
    }
    if (state.block === undefined) return;
    Object.assign(state.block, { ended: true, held: undefined });
    if (current === undefined) finish();
    else waitForMore();
  };

  editor._ttyWrite = (text, key) => {
    const name = key?.name;
    const enter = name === "return" || name === "enter";
    const block = state.block;
    if (key?.sequence === undefined) {
      readlineKey(text, key); // `rl.write()`: Omega editing the line itself
    } else if (name === "paste-start") {
      pasteStart();
    } else if (name === "paste-end") {
      pasteEnd();
    } else if (state.interrupt && (block === undefined || !block.marked || block.ended)) {
      // Ctrl-C pressed on its own always works, and never answers anything.
      stopWaiting();
      state.block = undefined;
      readlineKey(text, key);
    } else if (block !== undefined) {
      if (isPastedText(key.sequence)) block.raw += key.sequence;
      if (!enter) block.held = undefined;
    } else if (state.unfinished && openQuestion() !== undefined) {
      if (name === "backspace") {
        state.withheld = state.withheld.slice(0, -1);
      } else if (isPastedText(key.sequence)) {
        state.withheld += key.sequence;
        state.rest += key.sequence;
      }
    } else if (enter && openQuestion() !== undefined) {
      state.block = {
        marked: false,
        ended: false,
        raw: `${editor.line}\n`,
        question: openQuestion(),
        held: key,
      };
      waitForMore();
    } else if (enter && editor.line.includes("\n")) {
      submitEditedLine(rl);
    } else {
      if (key.ctrl === true && name === "z") mode.pause();
      readlineKey(text, key);
    }
  };
  rl.on("SIGCONT", mode.refresh);
  rl.once("close", () => {
    stopWaiting();
    if (state.block?.marked !== true || state.block.ended) state.block = undefined;
    editor.input.removeListener("data", onData);
    mode.release();
  });
  waitForMore();
  return {
    active: () => state.block !== undefined || (state.unfinished && openQuestion() !== undefined),
    refresh: () => {
      mode.refresh();
      if (state.block === undefined) waitForMore();
    },
  };
}

/** Put pasted text into the line being edited, as if typed, without submitting it. */
export function insertPaste(rl: Interface, text: string): void {
  const editor = rl as PasteEditor;
  editor.line = editor.line.slice(0, editor.cursor) + text + editor.line.slice(editor.cursor);
  editor.cursor += text.length;
  editor.prompt(true);
}

/** Enter for a line that may hold line breaks. Readline's own Enter rewrites them for history in newer Node releases. */
export function submitEditedLine(rl: Interface): void {
  const editor = rl as PasteEditor;
  const line = editor.line;
  editor.clearLine();
  if (editor.history[0] !== line) editor.history.unshift(line);
  editor.historyIndex = -1;
  rl.emit("line", line);
}

const PASTE_MODE_ON = "\u001b[?2004h";
const PASTE_MODE_OFF = "\u001b[?2004l";
const FATAL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
let pasteModeHolders = 0;

/** Written to the terminal itself: the secret-masking stdout wrapper can hold back the end of the sequence. */
function writePasteMode(sequence: string): void {
  const fd = process.stdout.fd;
  if (!isatty(fd)) return;
  try {
    writeSync(fd, sequence);
  } catch {
    // The terminal is gone.
  }
}

const pasteModeOff = (): void => writePasteMode(PASTE_MODE_OFF);

/** With no other listener the signal ends the process without an `exit` event: restore the terminal, then let it. */
const onFatalSignal = (signal: NodeJS.Signals): void => {
  if (process.listenerCount(signal) > 1) return;
  pasteModeOff();
  process.removeListener(signal, onFatalSignal);
  process.kill(process.pid, signal);
};

/** Ask the terminal to mark pastes until the returned function is called or the process ends, however it ends. */
function holdPasteMode(): { pause(): void; refresh(): void; release(): void } {
  if (pasteModeHolders === 0) {
    process.on("exit", pasteModeOff);
    for (const signal of FATAL_SIGNALS) process.on(signal, onFatalSignal);
  }
  pasteModeHolders += 1;
  writePasteMode(PASTE_MODE_ON);
  let held = true;
  return {
    pause: pasteModeOff,
    refresh() {
      if (held) writePasteMode(PASTE_MODE_ON);
    },
    release() {
      if (!held) return;
      held = false;
      pasteModeHolders -= 1;
      if (pasteModeHolders > 0) return;
      pasteModeOff();
      process.removeListener("exit", pasteModeOff);
      for (const signal of FATAL_SIGNALS) process.removeListener(signal, onFatalSignal);
    },
  };
}
