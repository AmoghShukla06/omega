import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface, emitKeypressEvents, type AsyncCompleter, type Key } from "node:readline";
import { assembleMultilineInputLines } from "./input-buffer.js";
import {
  completeSlashCommand,
  type ChatCompletionSource
} from "./input-completion.js";
import { attachPasteInput, insertPaste, submitEditedLine } from "./pasted-input.js";
import type { ChatCommandIo } from "./types.js";

export function lineSource(
  io: ChatCommandIo,
  completion?: readonly string[] | ChatCompletionSource,
  options: ChatLineSourceOptions = {}
): AsyncIterable<string> {
  const wrap = options.multiline === false
    ? (source: AsyncIterable<string>): AsyncIterable<string> => source
    : assembleMultilineInputLines;
  const queue = options.deferBufferedLines === true ? undefined : options.bufferedLineQueue;
  if (io.stdin !== undefined) {
    return withBufferedQueue(wrap(io.stdin), queue);
  }
  if ((io.isTty ?? Boolean(process.stdin.isTTY)) && Boolean(process.stdin.isTTY)) {
    return wrap(interactiveLineSource(completion, options));
  }
  return withBufferedQueue(wrap(stdinLineSource()), queue);
}

/**
 * Non-interactive sources (pipes, scripted stdin) have no readline to drain the buffered-line queue, so lines
 * queued behind the current turn (a scheduled prompt that came due) were silently dropped. Serve the queue
 * before the next input line, and once more when input ends.
 */
function withBufferedQueue(source: AsyncIterable<string>, queue: ChatBufferedLineQueueController | undefined): AsyncIterable<string> {
  if (queue === undefined) return source;
  return {
    [Symbol.asyncIterator](): AsyncIterator<string> {
      const inner = source[Symbol.asyncIterator]();
      return {
        async next(): Promise<IteratorResult<string>> {
          if (queue.size() > 0) return { value: queue.dequeue() as string, done: false };
          const result = await inner.next();
          if (result.done === true && queue.size() > 0) return { value: queue.dequeue() as string, done: false };
          return result;
        },
        async return(value?: unknown): Promise<IteratorResult<string>> {
          await inner.return?.(value);
          return { value: undefined as unknown as string, done: true };
        }
      };
    }
  };
}

export interface ChatLineSourceOptions {
  readonly history?: readonly string[];
  readonly multiline?: boolean;
  readonly onBufferedLine?: (line: string, pasted: boolean) => "queue" | "consume" | void;
  readonly bufferedLineQueue?: ChatBufferedLineQueueController;
  /** Let the input coordinator drain buffered turns for the composer only. */
  readonly deferBufferedLines?: boolean;
  /** Address each physical submission as it happens. Queued synthetic lines are not stamped. */
  readonly onPhysicalSubmission?: (result: IteratorYieldResult<string>) => void;
  /**
   * Ctrl-C at the terminal. True: it stopped running work. False: the input ends, as on Ctrl-D. `"raise"`, and a
   * source without this handler: the process gets its SIGINT (see {@link raiseInterrupt}).
   */
  readonly onInterrupt?: () => boolean | "raise";
  /** Every line read here answers a question, so pasted lines are refused instead of being composed into a prompt. */
  readonly answersOnly?: boolean;
  /**
   * Injectable seam for the `Ctrl-X Ctrl-E` "edit current input in $EDITOR" ergonomic.
   * Defaults to {@link editLineInEditor}; tests pass a stub to drive the round-trip
   * without launching a real editor or requiring a TTY.
   */
  readonly editInEditor?: (currentLine: string) => string | Promise<string>;
}

/**
 * Captures the readline buffer, hands it to `$VISUAL`/`$EDITOR`, and returns the edited text.
 *
 * The spawn and file IO are threaded through {@link EditLineInEditorOptions} so callers (tests)
 * can drive the round-trip without launching a real editor. The real interactive path uses the
 * default implementation, which writes the line to a temp file, runs the editor on the TTY, and
 * reads the result back. Fail-soft: a missing editor or any spawn/IO error returns the original
 * line unchanged so the chat session never crashes.
 */
export interface EditLineInEditorOptions {
  /** Resolved editor command. Defaults to `process.env.VISUAL ?? process.env.EDITOR`. */
  readonly editorCommand?: string | undefined;
  /** Performs the round-trip given the current line and resolved editor; returns edited text. */
  readonly openInEditor?: (currentLine: string, editorCommand: string) => string;
  /**
   * Told when no editor is configured. The round-trip used to just clear and redraw the screen, so
   * the key looked broken rather than unconfigured.
   */
  readonly onNoEditor?: () => void;
  /** Told when the editor could not be run (`<command>: <reason>`); the line is kept either way. */
  readonly onError?: (detail: string) => void;
}

export async function editLineInEditor(
  currentLine: string,
  options: EditLineInEditorOptions = {}
): Promise<string> {
  const editorCommand = firstNonBlank(options.editorCommand, process.env.VISUAL, process.env.EDITOR);
  if (editorCommand === undefined) {
    options.onNoEditor?.();
    return currentLine;
  }
  const open = options.openInEditor ?? openLineInRealEditor;
  try {
    const edited = await open(currentLine, editorCommand);
    return stripSingleTrailingNewline(edited);
  } catch (error) {
    options.onError?.(`${editorCommand.trim()}: ${error instanceof Error ? error.message : String(error)}`);
    return currentLine;
  }
}

/**
 * `$VISUAL`/`$EDITOR` as argv. The value is a COMMAND LINE, not a path: `code --wait`, `subl -w`,
 * `emacsclient -t` all carry arguments, and spawning the whole string as one executable failed with
 * ENOENT for every one of them. Split shell-style — whitespace separates words; single quotes are
 * literal; double quotes group and honour `\"`; outside quotes a backslash escapes a following space,
 * quote or backslash — and still spawn WITHOUT a shell, so the value can never run shell syntax.
 */
export function splitEditorCommand(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | "\"" | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") { quote = undefined; } else { current += ch; }
      continue;
    }
    if (quote === "\"") {
      if (ch === "\"") { quote = undefined; }
      else if (ch === "\\" && (command[i + 1] === "\"" || command[i + 1] === "\\")) { current += command[i + 1]; i += 1; }
      else { current += ch; }
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; inWord = true; continue; }
    // Only an escape before whitespace, a quote or a backslash — `C:\tools\ed.exe` keeps its separators.
    if (ch === "\\" && /[\s'"\\]/.test(command[i + 1] ?? "")) { current += command[i + 1]; i += 1; inWord = true; continue; }
    if (/\s/.test(ch)) {
      if (inWord) { words.push(current); current = ""; inWord = false; }
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (inWord) { words.push(current); }
  return words;
}

function firstNonBlank(...candidates: readonly (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return undefined;
}

function stripSingleTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, "");
}

function openLineInRealEditor(currentLine: string, editorCommand: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-chat-edit-"));
  const file = join(dir, "input.txt");
  try {
    writeFileSync(file, currentLine, "utf8");
    const [executable, ...editorArgs] = splitEditorCommand(editorCommand);
    if (executable === undefined) {
      throw new Error("empty editor command");
    }
    const result = spawnSync(executable, [...editorArgs, file], { stdio: "inherit", shell: false });
    if (result.error !== undefined) {
      throw result.error;
    }
    return readFileSync(file, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ChatBufferedLineQueueController {
  readonly size: () => number;
  readonly snapshot: () => readonly string[];
  readonly enqueue: (line: string, pasted?: boolean) => void;
  readonly dequeue: () => string | undefined;
  readonly removeFirst: (predicate: (line: string, index: number) => boolean) => string | undefined;
  readonly removeMatching: (predicate: (line: string, index: number) => boolean) => string[];
  readonly clear: () => string[];
  /** Remove the waiting lines that came from a paste. */
  readonly clearPasted: () => string[];
}

export function createChatBufferedLineQueueController(
  initialLines: readonly string[] = []
): ChatBufferedLineQueueController {
  const queue = initialLines.map((line) => ({ line, pasted: false }));
  const removeWhere = (matches: (entry: { line: string; pasted: boolean }, index: number) => boolean): string[] => {
    const removed: string[] = [];
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (matches(queue[index]!, index)) {
        removed.unshift(queue.splice(index, 1)[0]!.line);
      }
    }
    return removed;
  };
  return {
    size: () => queue.length,
    snapshot: () => queue.map((entry) => entry.line),
    enqueue(line, pasted = false) {
      queue.push({ line, pasted });
    },
    dequeue() {
      return queue.shift()?.line;
    },
    removeFirst(predicate) {
      const index = queue.findIndex((entry, currentIndex) => predicate(entry.line, currentIndex));
      if (index < 0) {
        return undefined;
      }
      return queue.splice(index, 1)[0]?.line;
    },
    removeMatching: (predicate) => removeWhere((entry, index) => predicate(entry.line, index)),
    clear: () => removeWhere(() => true),
    clearPasted: () => removeWhere((entry) => entry.pasted)
  };
}

export function readlineHistoryFromInputs(inputs: readonly string[], maxEntries = 1000): string[] {
  const limit = normalizeHistoryLimit(maxEntries);
  if (limit === 0) {
    return [];
  }
  const chronological: string[] = [];
  for (const input of inputs) {
    const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (normalized.trim().length === 0) {
      continue;
    }
    if (chronological[chronological.length - 1] === normalized) {
      continue;
    }
    chronological.push(normalized);
  }
  return chronological.slice(-limit).reverse();
}

function interactiveLineSource(
  completion?: readonly string[] | ChatCompletionSource,
  options: ChatLineSourceOptions = {}
): AsyncIterable<string> {
  const completionSource = resolveCompletionSource(completion);
  const complete = createReadlineCompleter(completionSource);
  const input = process.stdin;
  let editGeneration = 0;
  let parkedDraft: { line: string; cursor: number } | undefined;
  const completer: AsyncCompleter = (line, callback) => {
    if (parkedDraft !== undefined) { callback(null, [[], line]); return; }
    const generation = editGeneration;
    complete(line, (error, result) => {
      // A completion started on the composer cannot write into a question.
      if (generation !== editGeneration) callback(null, [[], line]);
      else callback(error, result);
    });
  };
  const rl = createInterface({ input, output: process.stdout, terminal: true, historySize: 1000, completer });
  const editor = rl as Pick<EditableReadline, "line" | "cursor">;
  const initialHistory = readlineHistoryFromInputs(options.history ?? [], 1000);
  if (initialHistory.length > 0) {
    (rl as typeof rl & { history: string[] }).history = initialHistory;
  }
  rl.setPrompt("▸ ");
  const queue = options.bufferedLineQueue ?? createChatBufferedLineQueueController();
  let pending: ((result: IteratorResult<string>) => void) | null = null;
  let closed = false;
  // Pastes in the line being edited (or in the draft a question parked), so an interrupt can drop them.
  let draftPastes: string[] = [];
  const submit = (line: string): void => {
    const pasted = draftPastes.some((text) => line.includes(text));
    if (parkedDraft === undefined) draftPastes = [];
    const result: IteratorYieldResult<string> = { value: line, done: false };
    options.onPhysicalSubmission?.(result);
    if (pending !== null) {
      const resolve = pending;
      pending = null;
      resolve(result);
      return;
    }
    // Another Enter still belongs to the outgoing question until its owner lets go of the
    // editor, even though its one-shot waiter has already taken an answer.
    if (parkedDraft !== undefined) return;
    const disposition = options.onBufferedLine?.(line, pasted) ?? "queue";
    if (disposition !== "consume") {
      queue.enqueue(line, pasted);
    }
  };
  rl.on("line", (line) => {
    // Readline also emits a line for an unsubmitted draft when the stream ends.
    if (!input.readableEnded) submit(line);
  });
  let question: object | undefined = options.answersOnly === true ? {} : undefined;
  const paste = attachPasteInput(rl, { openQuestion: () => question, onRefused: (text) => {
    if (parkedDraft !== undefined) {
      const { line, cursor } = parkedDraft;
      parkedDraft.line = line.slice(0, cursor) + text + line.slice(cursor);
      parkedDraft.cursor += text.length;
      draftPastes.push(text);
    }
    process.stdout.write(`  Pasted lines are not used as an answer${parkedDraft === undefined ? "" : "; they are kept for your next message"}.\n`);
    rl.prompt(true);
  }, onPaste: ({ text, entered }) => {
    // A `!` line runs a shell command, so a block that starts with one always waits for Enter.
    if (!entered || text.startsWith("!")) {
      if (parkedDraft === undefined) draftPastes.push(text);
      insertPaste(rl, text);
      return;
    }
    for (const part of splitCommandLines(text)) {
      draftPastes.push(part);
      insertPaste(rl, part);
      submitEditedLine(rl);
    }
  } });
  rl.on("SIGINT", () => {
    const draft = parkedDraft?.line ?? editor.line;
    const dropped = draftPastes.some((text) => draft.includes(text));
    draftPastes = [];
    if (dropped && parkedDraft !== undefined) Object.assign(parkedDraft, { line: "", cursor: 0 });
    else if (dropped) clearReadlineBuffer(rl);
    const handled = options.onInterrupt === undefined ? "raise" : options.onInterrupt();
    if (handled === true || dropped) return;
    if (handled === "raise") raiseInterrupt(rl);
    else rl.close();
  });
  const edit = options.editInEditor ?? ((line: string) => editLineInEditor(line));
  const detachKeypress = bindEditorKeystroke(rl, submit, async (line) => {
    try {
      return await edit(line);
    } finally {
      paste.refresh();
    }
  }, () => {
    const generation = editGeneration;
    return () => !closed && generation === editGeneration;
  }, paste.active);
  rl.on("close", () => {
    closed = true;
    detachKeypress();
    if (pending !== null) {
      const resolve = pending;
      pending = null;
      resolve({ value: undefined as unknown as string, done: true });
    }
  });
  type InteractiveIterator = AsyncIterator<string> & {
    beginControlLine(): () => void;
    cancelPendingRead(): void;
  };
  return {
    [Symbol.asyncIterator](): InteractiveIterator {
      return {
        next(): Promise<IteratorResult<string>> {
          if (options.deferBufferedLines !== true && queue.size() > 0) {
            return Promise.resolve({ value: queue.dequeue() as string, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined as unknown as string, done: true });
          }
          paste.refresh();
          rl.prompt(true);
          return new Promise((resolve) => {
            pending = resolve;
          });
        },
        beginControlLine(): () => void {
          const { line, cursor } = editor;
          const parked = parkedDraft ??= { line, cursor };
          editGeneration += 1;
          question = {};
          // Swap the buffer without replaying keystrokes or adding the draft to history.
          editor.line = "";
          editor.cursor = 0;
          if (line !== "") rl.prompt(true);
          return () => {
            if (parkedDraft !== parked) return;
            parkedDraft = undefined;
            editGeneration += 1;
            question = options.answersOnly === true ? {} : undefined;
            // Discard any partial text typed after the question's first Enter.
            editor.line = parked.line;
            editor.cursor = parked.cursor;
          };
        },
        cancelPendingRead(): void {
          if (pending === null) return;
          const resolve = pending;
          pending = null;
          editGeneration += 1;
          if (question !== undefined) question = {};
          try {
            clearReadlineBuffer(rl);
          } finally {
            // Release only the retired read. This is not a physical submission.
            resolve({ value: "", done: false });
          }
        },
        return(): Promise<IteratorResult<string>> {
          rl.close();
          return Promise.resolve({ value: undefined as unknown as string, done: true });
        }
      };
    }
  };
}

/** The process surface a line-mode Ctrl-C is handed to. */
export interface ReadlineInterruptTarget {
  listenerCount(event: "SIGINT"): number;
  emit(event: "SIGINT", signal: "SIGINT"): boolean;
}

/**
 * In raw mode readline reads Ctrl-C as a key and, with no `SIGINT` listener of its own, closes the
 * interface, so the chat's process SIGINT handlers never run. Raise the process SIGINT instead, the way
 * a cooked terminal would; with no process listener, keep readline's own close.
 */
export function raiseInterrupt(rl: { close(): void }, proc: ReadlineInterruptTarget = process): void {
  if (proc.listenerCount("SIGINT") > 0) proc.emit("SIGINT", "SIGINT");
  else rl.close();
}

/**
 * A block that came without paste markers may be typing or a script that arrived in one read, so its slash-command
 * lines still run on their own. The lines between them are one prompt.
 */
function splitCommandLines(text: string): string[] {
  const parts: string[] = [];
  let prompt: string[] = [];
  const flush = (): void => {
    const joined = prompt.join("\n");
    if (joined.trim().length > 0) parts.push(joined);
    prompt = [];
  };
  for (const line of text.split("\n")) {
    if (/^\/[a-z][a-z-]*(?:\s|$)/i.test(line)) {
      flush();
      parts.push(line);
    } else {
      prompt.push(line);
    }
  }
  flush();
  return parts;
}

/**
 * Minimal readline surface this module drives. Keyed off the live `createInterface` instance; the
 * line-buffer fields are part of readline's documented mutable state used by built-in editing keys.
 */
interface EditableReadline {
  line: string;
  cursor: number;
  readonly input: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  readonly pause: () => void;
  readonly resume: () => void;
  readonly prompt: (preserveCursor?: boolean) => void;
  readonly write: (data: string | null, key?: Key) => void;
}

/**
 * Binds the readline `Ctrl-X Ctrl-E` chord (the standard "edit-and-execute-command" binding) so the
 * current input buffer can be edited in `$EDITOR`. Keypress events arrive one key at a time, so the
 * chord is detected by remembering that the previous key was `Ctrl-X` when `Ctrl-E` arrives.
 *
 * Single-line edited content is restored into the live buffer via readline's public line-editing
 * keys (kill-line + type). Multi-line content cannot live in the single-line buffer, so it is
 * submitted as one value through {@link submit} — the existing multiline assembler passes a single
 * multi-line value straight through. Returns a detach function to remove the listener on close.
 */
export function bindEditorKeystroke(
  rl: unknown,
  submit: (line: string) => void,
  editInEditor?: (currentLine: string) => string | Promise<string>,
  captureEditValidity: () => () => boolean = () => () => true,
  pasting: () => boolean = () => false
): () => void {
  const editable = rl as EditableReadline;
  const input = editable.input;
  if (typeof input?.on !== "function") {
    return () => {};
  }
  emitKeypressEvents(input);
  let sawCtrlX = false;
  let busy = false;
  const onKeypress = (_str: string | undefined, key: Key | undefined): void => {
    if (key === undefined || pasting()) {
      sawCtrlX = false;
      return;
    }
    if (key.ctrl === true && key.name === "x") {
      sawCtrlX = true;
      return;
    }
    const isCtrlE = key.ctrl === true && key.name === "e";
    const triggered = sawCtrlX && isCtrlE;
    sawCtrlX = false;
    if (!triggered || busy) {
      return;
    }
    busy = true;
    void runEditorEdit(editable, submit, editInEditor, captureEditValidity()).finally(() => {
      busy = false;
    });
  };
  input.on("keypress", onKeypress);
  return () => {
    (input as NodeJS.ReadableStream & { off?: (event: string, listener: (...args: unknown[]) => void) => void })
      .off?.("keypress", onKeypress as (...args: unknown[]) => void);
  };
}

async function runEditorEdit(
  rl: EditableReadline,
  submit: (line: string) => void,
  editInEditor: ((currentLine: string) => string | Promise<string>) | undefined,
  isCurrent: () => boolean
): Promise<void> {
  const edit = editInEditor ?? ((current: string) => editLineInEditor(current));
  const original = rl.line;
  const input = rl.input;
  const hadRawMode = typeof input.setRawMode === "function" && input.isTTY === true;
  if (hadRawMode) {
    input.setRawMode?.(false);
  }
  rl.pause();
  let edited = original;
  try {
    edited = await edit(original);
  } catch {
    edited = original;
  } finally {
    rl.resume();
    if (hadRawMode) {
      input.setRawMode?.(true);
    }
  }
  if (!isCurrent()) return;
  if (edited === original) {
    rl.prompt(true);
    return;
  }
  if (edited.includes("\n")) {
    clearReadlineBuffer(rl);
    rl.prompt(true);
    submit(edited);
    return;
  }
  clearReadlineBuffer(rl);
  rl.write(edited);
}

function clearReadlineBuffer(rl: { write(data: null, key: Key): void }): void {
  rl.write(null, { ctrl: true, name: "u" });
  rl.write(null, { ctrl: true, name: "k" });
}

function resolveCompletionSource(completion?: readonly string[] | ChatCompletionSource): ChatCompletionSource {
  if (typeof completion === "function") {
    return completion;
  }
  if (completion !== undefined) {
    return (input: string) => completeSlashCommand(input, completion);
  }
  let names: readonly string[] | undefined;
  return async (input: string) => {
    if (names === undefined) {
      const { commandPaletteRecords } = await import("./command-palette.js");
      names = commandPaletteRecords().flatMap((entry) => [entry.name, ...entry.aliases]);
    }
    return completeSlashCommand(input, names);
  };
}

export function createReadlineCompleter(completion: ChatCompletionSource): AsyncCompleter {
  return (input, callback) => {
    Promise.resolve(completion(input))
      .then((result) => callback(null, result))
      .catch(() => callback(null, [[], input]));
  };
}

function normalizeHistoryLimit(maxEntries: number): number {
  if (!Number.isFinite(maxEntries)) {
    return 1000;
  }
  return Math.max(0, Math.floor(maxEntries));
}

async function* stdinLineSource(): AsyncIterable<string> {
  const stdin = process.stdin;
  stdin.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of stdin) {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      yield buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  }
  if (buffer.length > 0) {
    yield buffer;
  }
}
