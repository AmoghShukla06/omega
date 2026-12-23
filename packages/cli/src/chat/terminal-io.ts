import { lineSource } from "./input-source.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { writeOut } from "./utils.js";

export interface ControlPromptOptions {
  readonly origin?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly allowLineSourceFallback?: boolean;
}

export interface ControlPromptSession {
  readonly origin: string;
  readonly signal: AbortSignal;
  readLine(render: (origin: string) => void): Promise<string | undefined>;
}

export type WithControlPrompt = <T>(
  options: ControlPromptOptions,
  run: (session: ControlPromptSession) => Promise<T>
) => Promise<T | undefined>;

export interface ControlPromptSerializer {
  run<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined>;
  close(): void;
}

/** Admit entire prompt sessions, including multi-question interviews and addressed overlays. */
export function createControlPromptSerializer(): ControlPromptSerializer {
  type Entry = { admit(): void; cancel(): void };
  const queue: Entry[] = [];
  let live: Entry | undefined;
  let closed = false;
  const advance = (): void => {
    if (closed || live !== undefined) return;
    live = queue.shift();
    live?.admit();
  };
  return {
    run<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
      if (closed || signal?.aborted === true) return Promise.resolve(undefined);
      const controller = new AbortController();
      return new Promise<T | undefined>((resolve, reject) => {
        let settled = false;
        const settle = (deliver: () => void): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", entry.cancel);
          // Revoke the scoped handle even on success, before admitting the next session.
          controller.abort();
          if (live === entry) live = undefined;
          else {
            const index = queue.indexOf(entry);
            if (index !== -1) queue.splice(index, 1);
          }
          deliver();
          advance();
        };
        const start = async (): Promise<void> => {
          if (controller.signal.aborted) return;
          try {
            const result = await run(controller.signal);
            settle(() => resolve(result));
          } catch (error) {
            settle(() => reject(error));
          }
        };
        let unblock: (() => void) | undefined;
        if (live !== undefined || queue.length > 0) {
          // Register in the submitter's context, not the previous session's.
          void new Promise<void>((ready) => { unblock = ready; }).then(start);
        }
        const entry: Entry = {
          admit: unblock ?? (() => { void start(); }),
          cancel: () => { settle(() => resolve(undefined)); unblock?.(); }
        };
        signal?.addEventListener("abort", entry.cancel, { once: true });
        queue.push(entry);
        advance();
      });
    },
    close() {
      closed = true;
      live?.cancel();
      for (const entry of queue.splice(0)) entry.cancel();
    }
  };
}

type ControlLineTransport = (render: () => void, signal: AbortSignal) => Promise<string | undefined>;

/** Only the admitted session can render a question and acquire a one-shot answer. */
export function createWithControlPrompt(serializer: ControlPromptSerializer, read: ControlLineTransport): WithControlPrompt {
  return (options, run) => serializer.run(options.signal, (signal) => run(controlPromptSession(options, signal, read)));
}

function controlPromptSession(options: ControlPromptOptions, signal: AbortSignal, read: ControlLineTransport): ControlPromptSession {
  const origin = options.origin ?? "foreground";
  let reading = false;
  let ended = false;
  return {
    origin,
    signal,
    async readLine(render) {
      if (signal.aborted || reading || ended) return undefined;
      reading = true;
      try {
        const line = await read(() => { if (!signal.aborted) render(origin); }, signal);
        ended = line === undefined;
        return signal.aborted ? undefined : line?.replace(/\r?\n$/, "");
      } catch (error) {
        ended = true;
        if (signal.aborted) return undefined;
        throw error;
      } finally {
        reading = false;
      }
    }
  };
}

/** Retire noncancelable injected reads; their late answers cannot satisfy a successor. */
function serializeInjectedRead(read: () => Promise<string | undefined>): ControlLineTransport {
  let pending: Promise<string | undefined> | undefined;
  let ended = false;
  return async (render, signal) => {
    if (pending !== undefined) await pending.catch(() => undefined);
    if (signal.aborted || ended) return undefined;
    render();
    if (signal.aborted) return undefined;
    let next: Promise<string | undefined> | undefined;
    try {
      next = read();
      pending = next;
      const value = await next;
      ended = value === undefined;
      return value;
    } catch (error) {
      ended = true;
      throw error;
    } finally {
      if (pending === next) pending = undefined;
    }
  };
}

const fallbackSerializers = new WeakMap<object, ControlPromptSerializer>();
const pendingFallbackReads = new WeakMap<object, Promise<IteratorResult<string>>>();
const injectedTransports = new WeakMap<NonNullable<ChatCommandIo["readControlLine"]>, ControlLineTransport>();

function injectedTransport(io: ChatCommandIo): ControlLineTransport | undefined {
  const reader = io.readControlLine;
  if (reader === undefined) return undefined;
  let transport = injectedTransports.get(reader);
  if (transport === undefined) {
    transport = serializeInjectedRead(() => reader());
    injectedTransports.set(reader, transport);
  }
  return transport;
}

/** Scoped entry point for line-mode readers. Ambient input requires explicit opt-in. */
export function withControlPrompt<T>(
  io: ChatCommandIo,
  options: ControlPromptOptions,
  run: (session: ControlPromptSession) => Promise<T>
): Promise<T | undefined> {
  const signal = options.signal ?? io.getControlPromptSignal?.();
  if (io.withControlPrompt !== undefined) return io.withControlPrompt({ ...options, signal }, run);
  const injected = injectedTransport(io);
  if (injected === undefined && options.allowLineSourceFallback !== true) return Promise.resolve(undefined);
  const key = io.readControlLine ?? io.stdin ?? process.stdin;
  // A per-prompt reader may only open on a stream nothing else consumes, and only a person may answer
  // on the process stdin: raw mode means the TUI owns it, and a pipe is not an answer.
  if (injected === undefined && key === process.stdin && (process.stdin.isRaw === true || process.stdin.isTTY !== true)) {
    return Promise.resolve(undefined);
  }
  let serializer = fallbackSerializers.get(key);
  if (serializer === undefined) {
    serializer = createControlPromptSerializer();
    fallbackSerializers.set(key, serializer);
  }
  const owner = serializer;
  return owner.run(signal, async (liveSignal) => {
    if (injected !== undefined) return run(controlPromptSession(options, liveSignal, injected));
    // An older scripted read may be impossible to cancel. Drain it before opening a new reader.
    await pendingFallbackReads.get(key)?.catch(() => undefined);
    if (liveSignal.aborted) return undefined;
    const iterator = lineSource(io, undefined, { multiline: false, deferBufferedLines: true, answersOnly: true })[Symbol.asyncIterator]();
    const read: ControlLineTransport = async (render) => {
      render();
      if (liveSignal.aborted) return undefined;
      let pending: Promise<IteratorResult<string>> | undefined;
      try {
        pending = Promise.resolve(iterator.next());
        pendingFallbackReads.set(key, pending);
        const next = await pending;
        if (!next.done) return next.value;
      } catch { /* The source cannot answer this request. */ }
      finally { if (pendingFallbackReads.get(key) === pending) pendingFallbackReads.delete(key); }
      if (!liveSignal.aborted) owner.close();
      return undefined;
    };
    // Detach real readline on cancellation. A scripted iterator may not finish return() while its
    // next() is pending, so don't let a late result keep the prompt alive.
    const finish = (): void => {
      try { void Promise.resolve(iterator.return?.()).catch(() => undefined); } catch { /* closed */ }
    };
    liveSignal.addEventListener("abort", finish, { once: true });
    try {
      return await run(controlPromptSession(options, liveSignal, read));
    } finally {
      liveSignal.removeEventListener("abort", finish);
      if (!liveSignal.aborted) finish();
    }
  });
}

/** Does the surface supply a configured control channel rather than ambient input? */
export function hasControlPromptTransport(io: ChatCommandIo): boolean {
  return io.withControlPrompt !== undefined || io.readControlLine !== undefined;
}

/** In-process cancellation metadata is not part of a rendered or serialized card. */
export function withConfirmSignal(request: ChatConfirmRequest, signal: AbortSignal | undefined): ChatConfirmRequest {
  return signal === undefined ? request : Object.defineProperty({ ...request }, "signal", { value: signal, enumerable: false });
}

/** Preserve addressed confirms without treating a missing handler as a line read. */
export async function confirmAddressed(io: ChatCommandIo, request: ChatConfirmRequest): Promise<boolean> {
  const signal = request.signal ?? io.getControlPromptSignal?.();
  if (io.confirm === undefined || signal?.aborted === true) return false;
  const { onApprovalScope } = request;
  const confirmed = await io.confirm(withConfirmSignal({
    ...request,
    ...(onApprovalScope === undefined ? {} : {
      onApprovalScope: (choice) => { if (!signal?.aborted) return onApprovalScope(choice); }
    })
  }, signal));
  return !signal?.aborted && confirmed === true;
}

type ChatPhysicalIterator = AsyncIterator<string> & {
  /** Clear the question editor, returning a function that restores the composer at session end. */
  beginControlLine?(): () => void;
  cancelPendingRead?(): void;
};

export interface ChatInputCoordinator {
  readonly promptIo: ChatCommandIo;
  stampPhysicalSubmission(result: IteratorYieldResult<string>): void;
  setActiveIterator(iterator: ChatPhysicalIterator, dequeueComposerLine?: () => string | undefined): void;
  activeLineIterable(): AsyncIterable<string>;
  /** Why the input ended, when reading it failed; undefined after an ordinary end of input. */
  inputError(): unknown;
  close(): void;
}

export interface SigintProcessLike {
  once(event: "SIGINT", handler: () => void): unknown;
  removeListener(event: "SIGINT", handler: () => void): unknown;
}

export function createChatInputCoordinator(io: ChatCommandIo): ChatInputCoordinator {
  type ComposerWaiter = (result: IteratorResult<string>) => void;
  type Ticket = { resolve(line?: string): void; revoke(): void };
  type PhysicalRead = { readonly ticketAtStart: Ticket | undefined; retired?: Ticket };
  const eof = { done: true, value: undefined } as const;
  const serializer = createControlPromptSerializer();
  const composerWaiters: ComposerWaiter[] = [];
  const stamped = new WeakMap<IteratorYieldResult<string>, Ticket | undefined>();
  const heldComposerLines: string[] = [];
  const injected = injectedTransport(io);
  // Strip source adapters from the capability-bearing IO copies.
  const { readControlLine: _source, ...outputIo } = io;
  let activeIterator: ChatPhysicalIterator | undefined;
  let dequeueComposerLine: (() => string | undefined) | undefined;
  let inputEnded = false;
  let inputError: unknown;
  let stopped = false;
  let sessionLive = false;
  let restoreDraft: (() => void) | undefined;
  let ticket: Ticket | undefined;
  let physical: PhysicalRead | undefined;
  const drainWaiters = new Set<() => void>();

  const pump = (): void => {
    if (!sessionLive && composerWaiters.length > 0) {
      while (composerWaiters.length > 0) {
        const line = heldComposerLines.shift() ?? dequeueComposerLine?.();
        if (line === undefined) break;
        composerWaiters.shift()?.({ done: false, value: line });
      }
    }
    if (inputEnded || stopped || activeIterator === undefined) {
      for (const resolve of composerWaiters.splice(0)) resolve(eof);
      return;
    }
    if (physical !== undefined || (ticket === undefined && (sessionLive || composerWaiters.length === 0))) return;
    const read: PhysicalRead = { ticketAtStart: ticket };
    physical = read;
    const finish = (result: IteratorResult<string>): void => {
      if (physical !== read) return;
      physical = undefined;
      for (const resolve of drainWaiters) resolve();
      if (stopped) return;
      if (result.done) {
        inputEnded = true;
        serializer.close();
      } else {
        const target = stamped.has(result) ? stamped.get(result) : read.retired ?? read.ticketAtStart ?? ticket;
        if (target !== undefined) {
          if (target === ticket) target.resolve(result.value);
          // A result addressed to a retired question is discarded, not promoted or composed.
        } else if (!sessionLive && composerWaiters.length > 0) {
          composerWaiters.shift()?.(result);
        } else {
          heldComposerLines.push(result.value);
        }
      }
      pump();
    };
    const failed = (error: unknown): void => {
      if (physical === read && !stopped) inputError = error;
      finish(eof);
    };
    try {
      void Promise.resolve(activeIterator.next()).then(finish, failed);
    } catch (error) {
      failed(error);
    }
  };

  const read: ControlLineTransport = async (render, signal) => {
    if (inputEnded || stopped) return undefined;
    if (activeIterator === undefined) return injected?.(render, signal);
    // Flush a settled untagged composer read before opening a question over an idle composer.
    if (physical !== undefined) await Promise.resolve();
    // A canceled, noncancelable prompt read must drain before another question can be displayed.
    if (physical?.ticketAtStart !== undefined || physical?.retired !== undefined) {
      await new Promise<void>((resolve) => {
        const ready = (): void => {
          drainWaiters.delete(ready);
          signal.removeEventListener("abort", ready);
          resolve();
        };
        drainWaiters.add(ready);
        signal.addEventListener("abort", ready, { once: true });
      });
    }
    if (signal.aborted || inputEnded || stopped) return undefined;
    return new Promise<string | undefined>((resolve) => {
      const current: Ticket = {
        resolve(line) {
          if (ticket === current) ticket = undefined;
          resolve(line);
        },
        revoke() {
          if (physical !== undefined) {
            physical.retired = current;
            try { activeIterator?.cancelPendingRead?.(); } catch { /* The retired read is still quarantined. */ }
          }
          current.resolve();
        }
      };
      ticket = current;
      try {
        restoreDraft = activeIterator?.beginControlLine?.() ?? restoreDraft;
        render();
      } catch (error) {
        current.resolve();
        throw error;
      }
      pump();
    });
  };

  const occupy = <T>(signal: AbortSignal | undefined, run: (liveSignal: AbortSignal) => Promise<T>) => serializer.run(signal, async (liveSignal) => {
    sessionLive = true;
    const release = (): void => {
      ticket?.revoke();
      restoreDraft?.();
      restoreDraft = undefined;
      sessionLive = false;
      queueMicrotask(pump);
    };
    liveSignal.addEventListener("abort", release, { once: true });
    return run(liveSignal);
  });
  const withPrompt: WithControlPrompt = (options, run) => occupy(options.signal ?? io.getControlPromptSignal?.(),
    (signal) => run(controlPromptSession(options, signal, read)));
  const confirm = io.confirm;

  return {
    promptIo: {
      ...outputIo,
      withControlPrompt: withPrompt,
      ...(confirm === undefined ? {} : {
        confirm: async (request: ChatConfirmRequest) => (await occupy(request.signal ?? io.getControlPromptSignal?.(),
          (signal) => confirmAddressed({ confirm }, { ...request, signal }))) === true
      })
    },
    stampPhysicalSubmission(result) {
      stamped.set(result, physical?.retired ?? physical?.ticketAtStart ?? ticket);
    },
    setActiveIterator(iterator, dequeue) {
      activeIterator = iterator;
      dequeueComposerLine = dequeue;
    },
    activeLineIterable() {
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise((resolve) => { composerWaiters.push(resolve); pump(); }),
          return: async () => { close(); return eof; }
        })
      };
    },
    inputError: () => inputError,
    close
  };
  function close(): void {
    if (stopped) return;
    stopped = true;
    serializer.close();
    for (const resolve of composerWaiters.splice(0)) resolve(eof);
    try { void Promise.resolve(activeIterator?.return?.()).catch(() => undefined); } catch { /* closed */ }
  }
}

export function isChatOutputTty(io: ChatCommandIo): boolean {
  if (typeof io.stdout?.isTTY === "boolean") {
    return io.stdout.isTTY;
  }
  return Boolean(process.stdout.isTTY);
}

export function isInteractiveChatIo(io: ChatCommandIo): boolean {
  return io.isTty ?? isChatOutputTty(io);
}

export function chatOutputColumns(io: ChatCommandIo): number | undefined {
  if (typeof io.stdout?.columns === "number") {
    return io.stdout.columns;
  }
  return typeof process.stdout?.columns === "number" ? process.stdout.columns : undefined;
}

/**
 * Wire a SIGINT trigger for the duration of one turn. The first Ctrl-C aborts the turn and removes
 * this handler; a later Ctrl-C falls back to Node's default process behavior.
 */
export function installInterruptTrigger(
  io: ChatCommandIo,
  onInterrupt: () => void,
  proc: SigintProcessLike = process
): () => void {
  const interactive = isInteractiveChatIo(io);
  if (!interactive || typeof proc.once !== "function") {
    return () => {};
  }
  const handler = (): void => {
    onInterrupt();
  };
  proc.once("SIGINT", handler);
  return () => {
    proc.removeListener("SIGINT", handler);
  };
}

/**
 * Rich layout is enabled only in an interactive TTY and never for JSON output.
 */
export function isRichChatMode(io: ChatCommandIo, json: boolean): boolean {
  return !json && isInteractiveChatIo(io);
}

export function indentSubsequentLines(text: string, prefix: string): string {
  return text.split("\n").join(`\n${prefix}`);
}

/** Says that reading the piped input failed, on stderr and, with `--json`, in a record on stdout. */
export function reportUnreadableInput(io: ChatCommandIo, json: boolean, failure: unknown): void {
  const reason = failure instanceof Error ? failure.message : String(failure);
  const message = `omega chat stopped reading its input: ${reason}\nThat line and everything after it were not run.`;
  (io.stderr ?? process.stderr).write(`${message}\n`);
  if (json) writeOut(io, `${JSON.stringify({ ok: false, code: "OMEGA_INPUT_UNREADABLE", error: message })}\n`);
}
