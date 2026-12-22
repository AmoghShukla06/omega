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

export interface PasteInput {
  /** A paste is still arriving: its keys are not commands. */
  active(): boolean;
  /** Ask for paste markers again after something else used the terminal. */
  refresh(): void;
}

/** An unmarked block has ended when the terminal sends nothing more for this long. */
const UNMARKED_GAP_MS = 100;
/** A marked paste whose end marker was lost ends after this silence, so the prompt cannot stay stuck. */
const LOST_END_MARKER_MS = 2_000;

/** Printable text, a tab or a line break. Escape sequences and other control characters are left out of a paste. */
function isPastedText(sequence: string): boolean {
  const code = sequence.charCodeAt(0);
  return code === 9 || code === 10 || code === 13 || (code >= 32 && code < 127) || code >= 160;
}

/**
 * Take over pastes on `rl` until it closes, and ask the terminal to mark them. Every other key still reaches readline,
 * and a line that holds line breaks is submitted by Enter as one `line` event.
 */
export function attachPasteInput(rl: Interface, onPaste: (paste: PastedText) => void): PasteInput {
  const editor = rl as PasteEditor;
  const readlineKey = editor._ttyWrite.bind(editor);
  const mode = holdPasteMode();
  let open: { marked: boolean; raw: string } | undefined;
  let timer: NodeJS.Timeout | undefined;

  const finish = (): void => {
    clearTimeout(timer);
    if (open === undefined) return;
    const { marked, raw } = open;
    open = undefined;
    const lines = raw.replace(/\r\n?/g, "\n");
    const text = lines.replace(/\n+$/, "");
    if (text.length > 0) onPaste({ text, entered: !marked && lines.endsWith("\n") });
  };
  const waitForMore = (): void => {
    clearTimeout(timer);
    timer = setTimeout(finish, open?.marked === true ? LOST_END_MARKER_MS : UNMARKED_GAP_MS);
  };
  // Runs before readline decodes the same chunk. One read that holds a line break and then more text is a block, not
  // a key press. A read with an escape sequence holds a real key or a paste marker: the key handler below sees those.
  const onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("latin1");
    if (open === undefined) {
      if (text.includes("\u001b") || !/[\r\n][^\r\n]/.test(text)) return;
      open = { marked: false, raw: "" };
    }
    waitForMore();
  };
  editor.input.prependListener("data", onData);

  editor._ttyWrite = (text, key) => {
    const name = key?.name;
    if (name === "paste-start") {
      finish();
      open = { marked: true, raw: "" };
      waitForMore();
    } else if (name === "paste-end") {
      finish();
    } else if (open !== undefined && key?.sequence !== undefined) {
      if (isPastedText(key.sequence)) open.raw += key.sequence;
    } else if ((name === "return" || name === "enter") && editor.line.includes("\n")) {
      submitEditedLine(rl);
    } else {
      if (key?.ctrl === true && name === "z") mode.pause();
      readlineKey(text, key); // `rl.write()` also lands here, with no sequence: Omega editing the line itself
    }
  };
  rl.on("SIGCONT", mode.refresh);
  rl.once("close", () => {
    clearTimeout(timer);
    open = undefined;
    editor.input.removeListener("data", onData);
    mode.release();
  });
  return { active: () => open !== undefined, refresh: mode.refresh };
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
