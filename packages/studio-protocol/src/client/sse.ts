// A fetch-based Server-Sent Events reader: one concern. EventSource cannot send an Authorization header,
// so Studio streams are read with fetch: the token goes in a header, never in the URL. The reader parses
// frames as the SSE spec does (id, event, multi-line data, comments), remembers the last id, and on a
// dropped connection reconnects with `Last-Event-ID`, so it receives exactly what it has not seen. A connection that
// sends nothing, not even the server's heartbeat comment, for three heartbeats is taken for dropped: a stall the
// network never reports (a frozen link, an offline switch) is reconnected rather than followed in silence.
//
// Browser-safe: only fetch, TextDecoder and timers.

import { withStudioToken, type StudioFetch } from "./fetch.js";
import { isRequestPath, REQUEST_PATH_REFUSAL } from "./request-path.js";

/** How often a Studio server sends a heartbeat comment on an open stream (the server's default reads this). */
export const STUDIO_HEARTBEAT_MS = 15_000;
/** How long the reader waits for any byte (a frame or a heartbeat) before it drops the connection: three heartbeats. */
export const STUDIO_STREAM_IDLE_MS = 3 * STUDIO_HEARTBEAT_MS;

export interface StudioSseFrame {
  /** The frame's `id:`, or undefined when it had none. */
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
}

/** Incremental SSE parser: feed it text chunks as they arrive. */
export class StudioSseParser {
  private buffer = "";
  private id: string | undefined;
  private event = "";
  private data: string[] = [];
  private hasData = false;

  constructor(private readonly onFrame: (frame: StudioSseFrame) => void, private readonly onComment?: (text: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (match === null) return;
      // A lone `\r` at the end may be the first half of `\r\n`: wait for the next chunk.
      if (match[0] === "\r" && match.index === this.buffer.length - 1) return;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.line(line);
    }
  }

  private line(line: string): void {
    if (line === "") { this.dispatch(); return; }
    if (line.startsWith(":")) { this.onComment?.(line.slice(1).trimStart()); return; }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") { this.data.push(value); this.hasData = true; }
    else if (field === "event") this.event = value;
    else if (field === "id" && !value.includes("\0")) this.id = value;
  }

  private dispatch(): void {
    const frame = this.hasData ? { id: this.id, event: this.event || "message", data: this.data.join("\n") } : undefined;
    this.id = undefined;
    this.event = "";
    this.data = [];
    this.hasData = false;
    if (frame !== undefined) this.onFrame(frame);
  }
}

export interface StudioEventStreamOptions {
  readonly url: string;
  readonly token: string;
  /** Resume after this id (`Last-Event-ID`); `0` on a run stream replays from the start. */
  readonly lastEventId?: string;
  readonly fetch?: StudioFetch;
  readonly signal?: AbortSignal;
  onFrame(frame: StudioSseFrame): void;
  onHeartbeat?(): void;
  /** Told about each dropped connection before the reader reconnects. */
  onReconnect?(attempt: number, error: unknown): void;
  /** Stop after this frame (default: a `studio.end` frame ends a run stream). */
  readonly isTerminal?: (frame: StudioSseFrame) => boolean;
  readonly reconnectDelayMs?: number;
  readonly maxReconnects?: number;
  /** Drop and reconnect a connection that sent no byte for this long (default `STUDIO_STREAM_IDLE_MS`; 0 never). */
  readonly idleTimeoutMs?: number;
}

export interface StudioEventStream {
  /** Resolves when the stream ended on a terminal frame or was closed; rejects on a refused request. */
  readonly done: Promise<void>;
  lastEventId(): string | undefined;
  close(): void;
}

/** A refusal the reader does not retry (401, 403, 404, ...). */
export class StudioStreamRefused extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`Studio stream refused with ${status}`);
    this.name = "StudioStreamRefused";
  }
}

/** A connection that sent nothing, not even a heartbeat, for `idleMs`: the reader drops it and reconnects. */
export class StudioStreamIdle extends Error {
  constructor(readonly idleMs: number) {
    super(`Studio stream sent nothing for ${Math.round(idleMs / 1000)} s`);
    this.name = "StudioStreamIdle";
  }
}

const defaultTerminal = (frame: StudioSseFrame) => frame.event === "studio.end";

export function openStudioEventStream(options: StudioEventStreamOptions): StudioEventStream {
  const controller = new AbortController();
  const forward = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted === true) controller.abort(options.signal.reason);
  else options.signal?.addEventListener("abort", forward, { once: true });
  let last = options.lastEventId;
  const doFetch = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const isTerminal = options.isTerminal ?? defaultTerminal;
  const idleMs = options.idleTimeoutMs ?? STUDIO_STREAM_IDLE_MS;
  // Whether the current connection delivered anything: a connection that did starts the reconnect count again, so an
  // open stream outlives any number of drops that each recovered.
  let delivered = false;
  const done = (async () => {
    let attempt = 0;
    try {
      if (!isRequestPath(options.url)) throw new StudioStreamRefused(400, REQUEST_PATH_REFUSAL);
      for (;;) {
        let ended = false;
        delivered = false;
        try {
          ended = await readOnce();
          if (ended || controller.signal.aborted) return;
        } catch (error) {
          if (error instanceof StudioStreamRefused || controller.signal.aborted) throw error;
          if (delivered) attempt = 0;
          attempt += 1;
          if (attempt > (options.maxReconnects ?? 10)) throw error;
          options.onReconnect?.(attempt, error);
          await delay(options.reconnectDelayMs ?? 500, controller.signal);
          continue;
        }
        // The server closed without a terminal frame: reconnect from the last id.
        if (delivered) attempt = 0;
        attempt += 1;
        if (attempt > (options.maxReconnects ?? 10)) throw new Error("Studio stream kept closing without an end frame");
        options.onReconnect?.(attempt, undefined);
        await delay(options.reconnectDelayMs ?? 500, controller.signal);
      }
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof StudioStreamRefused)) return;
      throw error;
    } finally { options.signal?.removeEventListener("abort", forward); }
  })();
  // Each attempt; true once a terminal frame was read. Its own abort ends it: the stream's close, or the idle watchdog.
  // Either also cancels the body, so a pending read ends whether or not the fetch honours the abort.
  async function readOnce(): Promise<boolean> {
    const connection = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const close = () => { connection.abort(controller.signal.reason); void reader?.cancel().catch(() => undefined); };
    if (controller.signal.aborted) close(); else controller.signal.addEventListener("abort", close, { once: true });
    let idled = false;
    let heard = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A timer may fire late (a hidden tab), never early: what arrived meanwhile counts.
    const watch = () => {
      const left = idleMs - (Date.now() - heard);
      if (left > 0) { timer = setTimeout(watch, left); return; }
      idled = true;
      connection.abort(new StudioStreamIdle(idleMs));
      void reader?.cancel().catch(() => undefined);
    };
    if (idleMs > 0) timer = setTimeout(watch, idleMs);
    try {
      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (last !== undefined) headers["last-event-id"] = last;
      const response = await doFetch(options.url, withStudioToken(options.token, { headers, signal: connection.signal, cache: "no-store" }));
      if (!response.ok) throw new StudioStreamRefused(response.status, await response.text().catch(() => ""));
      if (response.body === null) throw new Error("Studio stream has no body");
      let terminal = false;
      const parser = new StudioSseParser((frame) => {
        delivered = true;
        if (frame.id !== undefined) last = frame.id;
        options.onFrame(frame);
        if (isTerminal(frame)) terminal = true;
      }, () => { delivered = true; options.onHeartbeat?.(); });
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        heard = Date.now();
        parser.push(decoder.decode(value, { stream: true }));
        if (terminal) { await reader.cancel().catch(() => undefined); return true; }
      }
      if (idled) throw new StudioStreamIdle(idleMs);
      parser.push(decoder.decode());
      return terminal;
    } catch (error) {
      throw idled && !(error instanceof StudioStreamIdle) ? new StudioStreamIdle(idleMs) : error;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", close);
      reader?.releaseLock();
    }
  }
  return { done, lastEventId: () => last, close: () => controller.abort() };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); resolve(); };
    signal.addEventListener("abort", stop, { once: true });
  });
}
