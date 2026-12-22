import { AsyncLocalStorage } from "node:async_hooks";
import { createInterface } from "node:readline";
import { PassThrough, type Writable } from "node:stream";
import { setImmediate as nextCheckPhase } from "node:timers/promises";
import type { CodeWorkerApprovalTerminal } from "./code-worker-forged-tool-approval.js";

type WorkerStdin = CodeWorkerApprovalTerminal["stdin"];
type WorkerStdout = CodeWorkerApprovalTerminal["stdout"] & Partial<Pick<Writable, "writableLength" | "writableEnded" | "destroyed">>;
const SPLIT_CRLF_WINDOW_MS = 50;

export type AnswerEnding = "answer" | "eof" | "interrupt" | "timeout" | "output-error";
interface Answer {
  readonly line: string;
  readonly ending: AnswerEnding;
}

interface LineTicket {
  receive(chunk: Buffer | string): boolean;
  finish(ending: AnswerEnding, line?: string): void;
}

const readers = new WeakMap<WorkerStdin, CodeWorkerAnswerReader>();
const readerOwners = new WeakMap<WorkerStdin, number>();
const replTerminal = new AsyncLocalStorage<CodeWorkerApprovalTerminal | null>();
const nonTerminalOutput = new PassThrough();

export function withCodeWorkerReplTerminal<T>(terminal: CodeWorkerApprovalTerminal | null, run: () => T): T {
  return replTerminal.run(terminal, run);
}

export function defaultCodeWorkerApprovalTerminal(): CodeWorkerApprovalTerminal {
  const terminal = replTerminal.getStore();
  // A piped or machine-output REPL must not borrow an ambient terminal from its host.
  return terminal ?? { stdin: process.stdin, stdout: terminal === null ? nonTerminalOutput : process.stdout };
}

export function codeWorkerAnswerReader(stdin: WorkerStdin): CodeWorkerAnswerReader {
  let reader = readers.get(stdin);
  if (reader === undefined) {
    reader = new CodeWorkerAnswerReader(stdin);
    readers.set(stdin, reader);
  }
  return reader;
}

/** Hold the reader for a run without attaching it. A REPL can hold it across several runs. */
export function retainCodeWorkerAnswerReader(stdin: WorkerStdin): () => void {
  readerOwners.set(stdin, (readerOwners.get(stdin) ?? 0) + 1);
  let retained = true;
  return () => {
    if (!retained) return;
    retained = false;
    const count = readerOwners.get(stdin)! - 1;
    if (count > 0) {
      readerOwners.set(stdin, count);
    } else {
      readerOwners.delete(stdin);
      readers.get(stdin)?.close();
    }
  };
}

/** One live stream consumer. Bytes with no ticket cannot enter a later prompt's line editor. */
class CodeWorkerAnswerReader {
  private readonly input: WorkerStdin & {
    readonly readableEnded?: boolean;
    readonly readableFlowing?: boolean | null;
    readonly destroyed?: boolean;
    readonly isRaw?: boolean;
    setRawMode?(mode: boolean): unknown;
  };
  private active: LineTicket | undefined;
  private admitting = false;
  private splitCrLfDeadline: number | undefined;
  private closed: boolean;
  private readonly restoreRaw: boolean;
  private readonly resumed: boolean;

  constructor(input: WorkerStdin) {
    this.input = input;
    this.closed = this.input.readableEnded === true || this.input.destroyed === true;
    this.restoreRaw = !this.closed && this.input.setRawMode !== undefined && this.input.isRaw !== true;
    this.resumed = !this.closed && this.input.readableFlowing !== true;
    if (this.closed) return;
    if (this.restoreRaw) this.input.setRawMode?.(true);
    input.on("data", this.receive);
    input.once("end", this.close);
    input.once("close", this.close);
    input.once("error", this.close);
    if (this.resumed) input.resume();
    if (input === process.stdin) {
      // Standalone worker stdin must not keep the process alive after the run. Approval timers and
      // the REPL's own stdin reference keep their respective prompts alive.
      if (this.resumed) process.stdin.unref();
      process.once("exit", this.close);
    }
  }

  private readonly receive = (chunk: Buffer | string): void => {
    if (chunk.length === 0) return;
    const splitCrLfDeadline = this.splitCrLfDeadline;
    this.splitCrLfDeadline = undefined;
    if ((chunk[0] === "\n" || chunk[0] === 0x0a) && splitCrLfDeadline !== undefined && performance.now() <= splitCrLfDeadline) {
      chunk = chunk.slice(1);
    }
    const ticket = this.active;
    if (ticket === undefined) {
      if (this.input === process.stdin && this.restoreRaw && chunk.includes("\x03")) {
        // Preserve the terminal's normal Ctrl-C behavior outside a prompt.
        process.kill(process.pid, "SIGINT");
      }
      return;
    }
    // Feed through one possible line ending at a time. Once a ticket retires, discard the rest
    // of the chunk, but remember a submitted CR at the chunk boundary for a split CRLF.
    for (let start = 0; start < chunk.length && this.active === ticket;) {
      const cr = chunk.indexOf("\r", start);
      const lf = chunk.indexOf("\n", start);
      const delimiter = Math.min(cr < 0 ? chunk.length : cr, lf < 0 ? chunk.length : lf);
      const end = Math.min(delimiter + 1, chunk.length);
      if (ticket.receive(chunk.slice(start, end)) && cr === delimiter && end === chunk.length) {
        this.splitCrLfDeadline = performance.now() + SPLIT_CRLF_WINDOW_MS;
      }
      start = end;
    }
  };

  readonly close = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.active?.finish("eof");
    this.input.removeListener("data", this.receive);
    this.input.removeListener("end", this.close);
    this.input.removeListener("close", this.close);
    this.input.removeListener("error", this.close);
    if (this.resumed) this.input.pause();
    if (this.restoreRaw && this.input.destroyed !== true) this.input.setRawMode?.(false);
    if (this.input === process.stdin) process.removeListener("exit", this.close);
    readers.delete(this.input);
  };

  /**
   * One line from the terminal. For a `"card"`, an approval question: input that arrives with the card is discarded until
   * the terminal has been quiet, so nothing sent before the card could be read answers it; and an answer counts only
   * when nothing follows it, so a block of several lines is an invalid answer, never an approval.
   */
  async read(stdout: WorkerStdout, render: () => void, timeoutMs?: number, signal?: AbortSignal, kind: "line" | "card" = "line"): Promise<Answer> {
    if (this.input.setRawMode !== undefined && !this.closed) {
      // A synchronous tool can hold up the TTY's data events. Leave input unowned through a poll
      // turn before admission, even if the first check phase follows the callback that held it up.
      await nextCheckPhase();
      await nextCheckPhase();
    }
    if (signal?.aborted || this.admitting || this.active !== undefined) return { line: "", ending: "interrupt" };
    this.admitting = true;
    try {
      // Drain the initial buffer and render with no ticket. Input delivered by a synchronous
      // render callback is discarded just like input between cards.
      while (!this.closed && this.input.read() !== null) { /* discard */ }
      render();
      if (signal?.aborted) return { line: "", ending: "interrupt" };
      if (this.closed || this.input.readableEnded === true || this.input.destroyed === true) {
        return { line: "", ending: "eof" };
      }
      if (stdout.destroyed || stdout.writableEnded) return { line: "", ending: "output-error" };
      return this.openTicket(stdout, timeoutMs, signal, kind === "card");
    } finally {
      this.admitting = false;
    }
  }

  private openTicket(stdout: WorkerStdout, timeoutMs: number | undefined, signal: AbortSignal | undefined, card: boolean): Promise<Answer> {
    return new Promise((resolve) => {
      let keys: PassThrough | undefined;
      let rl: ReturnType<typeof createInterface> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let submitted = false;
      let settling = false;
      let held: string | undefined;
      let heldAtCr = false;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      let quietTurn = 0;
      /** Runs `then` once nothing has arrived for CARD_QUIET_MS. Every call starts the wait again. */
      const whenQuiet = (then: () => void): void => {
        const turn = ++quietTurn;
        clearTimeout(quiet);
        quiet = setTimeout(() => {
          // After a blocked event loop this timer runs before input that is already waiting: let a poll turn deliver it.
          void nextCheckPhase().then(() => nextCheckPhase()).then(() => {
            if (turn === quietTurn && this.active === ticket) then();
          });
        }, CARD_QUIET_MS);
      };
      const abort = () => ticket.finish("interrupt");
      const outputGone = () => ticket.finish("output-error");
      const stopWatchingOutput = () => {
        stdout.removeListener("close", outputGone);
        stdout.removeListener("error", outputGone);
      };
      const ticket: LineTicket = {
        receive: (chunk) => {
          if (!card) {
            keys?.write(chunk);
            return submitted;
          }
          if ((keys === undefined || held !== undefined) && chunk.includes("\x03")) {
            ticket.finish("interrupt");
          } else if (keys === undefined) {
            if (settling) whenQuiet(arm);
          } else if (held !== undefined) {
            // The LF of a CRLF belongs to the Enter; anything else makes the answer part of a block.
            if (!heldAtCr || String(chunk) !== "\n") ticket.finish("answer");
            heldAtCr = false;
          } else {
            heldAtCr = String(chunk).endsWith("\r");
            keys.write(chunk);
          }
          return submitted || held !== undefined;
        },
        finish: (ending, line = "") => {
          if (this.active !== ticket) return;
          submitted = ending === "answer";
          this.active = undefined;
          clearTimeout(timer);
          clearTimeout(quiet);
          signal?.removeEventListener("abort", abort);
          stopWatchingOutput();
          rl?.close();
          keys?.destroy();
          resolve({ line, ending });
        }
      };
      const arm = () => {
        if (this.active !== ticket) return;
        stopWatchingOutput();
        // A private editor per ticket resets drafts, undo and partial key sequences. Before this
        // editor exists, input arriving during asynchronous render writes is discarded.
        keys = new PassThrough();
        rl = createInterface({ input: keys, output: stdout, terminal: true, historySize: 0 });
        rl.on("line", (line) => {
          if (!card) ticket.finish("answer", line);
          else if (held !== undefined) ticket.finish("answer");
          else {
            held = line;
            whenQuiet(() => ticket.finish("answer", line));
          }
        });
        rl.once("SIGINT", () => ticket.finish("interrupt"));
        rl.once("close", () => ticket.finish("eof"));
      };
      const open = () => {
        settling = card;
        if (card) whenQuiet(arm);
        else arm();
      };
      this.active = ticket;
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        ticket.finish("interrupt");
        return;
      }
      if (timeoutMs !== undefined) timer = setTimeout(() => ticket.finish("timeout"), timeoutMs);
      if (stdout.writableLength !== 0) {
        // A zero-byte write is ordered behind all render writes, even below the threshold for
        // 'drain'. Its callback opens the editor only after those bytes have reached the sink.
        stdout.once("close", outputGone);
        stdout.once("error", outputGone);
        stdout.write("", (error) => {
          // Let the stream's error event run before retiring the ticket and removing its listener.
          if (error) setImmediate(outputGone);
          else open();
        });
      } else {
        open();
      }
    });
  }
}

/** How long the terminal must send nothing before a card takes an answer, and after the answer before it counts. */
const CARD_QUIET_MS = 100;
