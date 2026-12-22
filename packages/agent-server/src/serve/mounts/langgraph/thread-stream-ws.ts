// The WebSocket transport of the LangGraph SDK v3 thread stream: a GET upgrade on `/threads/{id}/stream/events`, as
// `@langchain/langgraph-sdk` 1.17.0 (`ProtocolWebSocketTransportAdapter`: every command and subscription on the socket) and
// `langgraph_sdk` 0.4.14 (`ProtocolWebSocketTransport`: one `subscription.subscribe` on the socket, commands over HTTP) speak it.
//
// One engine, one admission. The socket carries nothing the HTTP routes do not: every operation on it is re-issued, with the
// handshake's own headers, as the HTTP request that operation is, to this same server on loopback, so the front server admits it
// (origin policy, credential, project auth handler, owner scoping, body limits, draining) and the LangGraph mount answers it
// exactly as it answers that route:
// - the handshake is admitted as `GET /threads/{id}` first: a refusal other than 404 completes the handshake and closes the
//   socket with 4000 + the status (a browser cannot read a refused upgrade's status; both SDKs read the close code as that
//   status); a 404 is accepted, because `run.start` on the socket creates the thread it names (as the protocol says);
// - `subscription.subscribe` is `POST /threads/{id}/stream/events` with the filter (`since` included): its SSE events are sent
//   as text frames verbatim, so they have the SSE transport's seq and event_id; a refused subscription answers the error
//   envelope and closes the socket with 4000 + the status, as a refused SSE stream ends that stream;
// - every other command is `POST /threads/{id}/commands` with the frame as its body, and its answer is the frame sent back.
// Limits per connection: one message at most 1 MiB (the commands route's body limit), 16 subscriptions, 16 commands in flight,
// and an outbound queue that stops reading every subscription's stream while the client's socket holds more than its high-water
// mark (TCP backpressure then reaches the event stream, which honours it), so a slow reader costs bounded memory.
import { createServer, request as httpRequest, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type ClientRequest, type Server, type ServerOptions } from "node:http";
import type { Duplex, Writable } from "node:stream";
import { encodeClose, encodeFrame, isWebSocketKey, OPCODE, websocketAccept, WebSocketFrameReader, WebSocketProtocolError, type WebSocketMessage } from "./websocket.js";

export const THREAD_STREAM_SOCKET_LIMITS = {
  /** The largest message a client may send: the `/commands` body limit. */
  maxMessageBytes: 1024 * 1024,
  maxSubscriptions: 16,
  maxCommandsInFlight: 16,
  /** Bytes queued on the client's socket past which every subscription's stream stops being read until it drains. */
  highWaterMark: 1024 * 1024,
  /** A ping this often; a client that answered nothing since the last one is dropped. */
  pingIntervalMs: 30_000,
  /** A refused handshake waits this long for the client's first frame (the JS SDK sends one at once) before it closes. */
  refusalGraceMs: 2_000,
  /** The longest the handshake's admission read may take. */
  admissionTimeoutMs: 10_000,
  /** How long a closing socket waits for the client's close before it is destroyed. */
  closeGraceMs: 2_000,
  /** How long the outbound queue may stay behind (no `drain`) before the client is dropped. */
  stallMs: 60_000
};

/**
 * Whether this Node.js lets a server choose which upgrades it takes (`shouldUpgradeCallback`, Node.js 22.21): only then is the
 * WebSocket transport served, so every other request carrying an `Upgrade` stays an ordinary request.
 */
export const SERVES_THREAD_STREAM_SOCKETS: boolean = (() => {
  const choose = () => false;
  return (createServer({ shouldUpgradeCallback: choose } as ServerOptions) as Server & { shouldUpgradeCallback?: unknown }).shouldUpgradeCallback === choose;
})();

const stats = { connections: 0, subscriptions: 0, commands: 0, pausedSubscriptions: 0, maxQueuedBytes: 0 };
/** Process-wide counters: open connections, open subscriptions, commands in flight, paused subscriptions, the most bytes ever queued on one socket. */
export function threadStreamSocketStats(): Readonly<typeof stats> { return { ...stats }; }

/** Something the outbound queue can stop reading. */
export interface ThreadStreamSource { pause(): unknown; resume(): unknown }

/**
 * The outbound queue of one connection. A frame is always written (the bytes already read are never dropped); once the socket
 * holds more than the high-water mark (at least the socket's own, so the write that crossed it asked for a `drain`), every source
 * is paused until that `drain`. A source added while paused starts paused. A source added with `counted` false (the client's own
 * frames: a client that does not read cannot make the server queue pongs and answers either) is not a subscription in the stats.
 */
export function createThreadStreamOutbound(socket: Writable, highWaterMark: number) {
  const limit = Math.max(highWaterMark, socket.writableHighWaterMark);
  const sources = new Map<ThreadStreamSource, boolean>();
  let paused = false, pausedAt = 0;
  const counted = () => [...sources.values()].filter(Boolean).length;
  const resumeAll = () => {
    if (!paused) return;
    paused = false;
    stats.pausedSubscriptions -= counted();
    for (const source of sources.keys()) source.resume();
  };
  socket.on("drain", resumeAll);
  return {
    get paused() { return paused; },
    /** Since when the queue has been behind (ms epoch), else undefined. */
    get pausedSince(): number | undefined { return paused ? pausedAt : undefined; },
    send(frame: Buffer): void {
      if (socket.destroyed || socket.writableEnded) return;
      socket.write(frame);
      const queued = socket.writableLength;
      if (queued > stats.maxQueuedBytes) stats.maxQueuedBytes = queued;
      if (!paused && queued > limit) {
        paused = true;
        pausedAt = Date.now();
        stats.pausedSubscriptions += counted();
        for (const source of sources.keys()) source.pause();
      }
    },
    add(source: ThreadStreamSource, isSubscription = true): void {
      if (sources.has(source)) return;
      sources.set(source, isSubscription);
      if (paused) { if (isSubscription) stats.pausedSubscriptions += 1; source.pause(); }
    },
    delete(source: ThreadStreamSource): void {
      const isSubscription = sources.get(source);
      if (sources.delete(source) && paused && isSubscription === true) stats.pausedSubscriptions -= 1;
    },
    close(): void {
      socket.off("drain", resumeAll);
      if (paused) stats.pausedSubscriptions -= counted();
      sources.clear();
      paused = false;
    }
  };
}

/** The event stream path's thread segment, as the client wrote it (`/threads/{segment}/stream/events`), else undefined. */
export function threadStreamSocketSegment(pathname: string): string | undefined {
  return /^\/threads\/([^/]+)\/stream\/events$/.exec(pathname)?.[1];
}

/** Whether a request asks for a WebSocket: an `Upgrade` naming `websocket`. */
export const asksForWebSocket = (headers: IncomingHttpHeaders): boolean =>
  typeof headers.upgrade === "string" && headers.upgrade.split(",").some(token => token.trim().toLowerCase() === "websocket");

/**
 * Handshake headers that are not the caller's to forward: hop-by-hop and WebSocket fields, what the loopback request sets itself,
 * and what is one request's own (an idempotency key would make the second command replay the first one's answer; a
 * Last-Event-ID would become every subscription's cursor). Everything else, credentials and a project auth handler's headers
 * included, rides every loopback request, as the client would send it on each HTTP request.
 */
const NOT_FORWARDED = new Set(["connection", "upgrade", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "content-length", "content-type",
  "accept", "accept-encoding", "expect", "http2-settings", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol",
  "sec-websocket-accept", "content-encoding", "idempotency-key", "last-event-id", "prefer"]);
function forwardedHeaders(req: IncomingMessage, ambient: boolean): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  // Every line as sent (`headersDistinct`), so a duplicated credential reaches the admission as the duplicate it refuses.
  for (const [name, values] of Object.entries(req.headersDistinct)) {
    if (values === undefined || NOT_FORWARDED.has(name)) continue;
    // A browser sends its cookies (and any cached HTTP authentication) on a WebSocket handshake to any site; over HTTP, CORS lets
    // only an origin allowed credentials use them. A cross origin that is not loses them here, as its HTTP requests would.
    if (!ambient && (name === "cookie" || name === "authorization")) continue;
    out[name] = values.length === 1 ? values[0]! : values;
  }
  return out;
}

/** The origin policy's view of a handshake: whether its ambient credentials (cookies) may be used, as CORS would decide. */
export interface ThreadStreamOrigins {
  decide(req: IncomingMessage): { readonly kind: string; readonly origin?: string };
  allowsCredentials(origin: string): boolean;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** The protocol error code an HTTP refusal of a command or subscription becomes. */
function errorCodeOf(status: number): string {
  if (status === 404) return "no_such_run";
  if (status === 401 || status === 403) return "permission_denied";
  if (status === 400 || status === 409 || status === 413 || status === 422) return "invalid_argument";
  return "unknown_error";
}
/** The close code a refusal ends a connection with: 4000 + a 4xx status (both SDKs read it as that status), else 1011. */
const closeCodeOf = (status: number): number => status >= 400 && status < 500 ? 4000 + status : 1011;

/** The mount's fixed `{detail}` text of a refusal (never upstream text), else the status text. */
function detailOf(status: number, body: string): string {
  try {
    const value = JSON.parse(body) as unknown;
    if (isObject(value) && typeof value.detail === "string" && value.detail.length <= 200) return value.detail;
  } catch { /* the status text */ }
  return STATUS_CODES[status] ?? "Error";
}

/** Reads a loopback answer's body, up to `limit` bytes (more is cut). */
function readBody(res: IncomingMessage, limit: number): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (chunk: Buffer) => { if (size < limit) { chunks.push(chunk); size += chunk.length; } });
    res.once("end", () => resolve(Buffer.concat(chunks).subarray(0, limit).toString("utf8")));
    res.once("error", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.once("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export interface ThreadStreamSocketTarget { readonly host: string; readonly port: number }

/** One server's WebSocket connections: `upgrade` takes an upgrade the server's `shouldUpgradeCallback` accepted; `closeAll` ends them. */
export interface ThreadStreamSockets {
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  closeAll(code?: number, reason?: string): void;
  readonly size: number;
}

/** The fixed answer to a handshake that is not a WebSocket handshake RFC 6455 accepts (it never reaches admission). */
function refuseHandshake(socket: Duplex, status: 400 | 426, detail: string): void {
  const body = JSON.stringify({ detail });
  socket.on("error", () => { /* the client went away */ });
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nconnection: close\r\ncontent-type: application/json\r\ncache-control: no-store\r\n`
    + `${status === 426 ? "sec-websocket-version: 13\r\n" : ""}content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  setTimeout(() => socket.destroy(), THREAD_STREAM_SOCKET_LIMITS.closeGraceMs).unref();
}

export function createThreadStreamSockets(options: { readonly target: () => ThreadStreamSocketTarget | undefined; readonly origins?: ThreadStreamOrigins }): ThreadStreamSockets {
  const connections = new Set<Connection>();
  const handshakes = new Set<Duplex>();
  let closed = false;
  return {
    get size() { return connections.size; },
    closeAll(code = 1001, reason = "The server is shutting down") {
      closed = true;
      for (const socket of handshakes) socket.destroy();
      handshakes.clear();
      for (const connection of [...connections]) connection.end(code, reason);
    },
    upgrade(req, socket, head) {
      const url = req.url ?? "/";
      const pathname = url.split("?")[0]!.split("#")[0]!;
      const segment = threadStreamSocketSegment(pathname);
      const headers = req.headers;
      const connectionTokens = typeof headers.connection === "string" ? headers.connection.split(",").map(token => token.trim().toLowerCase()) : [];
      if (closed || segment === undefined || req.method !== "GET" || req.httpVersion !== "1.1" || !asksForWebSocket(headers) || !connectionTokens.includes("upgrade")) {
        refuseHandshake(socket, 400, "Bad Request"); return;
      }
      if (headers["sec-websocket-version"] !== "13") { refuseHandshake(socket, 426, "Upgrade Required: WebSocket version 13"); return; }
      const key = headers["sec-websocket-key"];
      if (!isWebSocketKey(key)) { refuseHandshake(socket, 400, "Bad Request: Sec-WebSocket-Key"); return; }
      const target = options.target();
      if (target === undefined) { refuseHandshake(socket, 400, "Bad Request"); return; }
      const origin = options.origins?.decide(req);
      const forwarded = forwardedHeaders(req, origin?.kind !== "cross" || origin.origin === undefined || options.origins!.allowsCredentials(origin.origin));
      const paths = { thread: `/threads/${segment}`, commands: `/threads/${segment}/commands`, events: `/threads/${segment}/stream/events` };
      socket.on("error", () => { /* close follows */ });
      socket.pause();
      handshakes.add(socket);
      // Admission first: the handshake is the thread read, decided by the front server as that route is.
      let settled = false;
      const admit = httpRequest({ host: target.host, port: target.port, method: "GET", path: paths.thread, agent: false, headers: { ...forwarded, accept: "application/json" } });
      const timer = setTimeout(() => admit.destroy(new Error("admission timed out")), THREAD_STREAM_SOCKET_LIMITS.admissionTimeoutMs);
      timer.unref();
      const decide = (status: number, detail: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        handshakes.delete(socket);
        if (closed || socket.destroyed) { socket.destroy(); return; }
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${websocketAccept(key)}\r\n\r\n`);
        if (status === 200 || status === 404) {
          const connection = new Connection(socket, target, forwarded, paths, () => connections.delete(connection));
          connections.add(connection);
          connection.start(head);
          return;
        }
        refuseAfterAccept(socket, closeCodeOf(status), detail);
      };
      socket.once("close", () => { if (!settled) { settled = true; clearTimeout(timer); handshakes.delete(socket); admit.destroy(); } });
      admit.on("response", res => {
        const status = res.statusCode ?? 502;
        // Admitted (or a thread run.start may create): the thread itself is not needed.
        if (status === 200 || status === 404) { res.destroy(); decide(status, ""); return; }
        void readBody(res, 64 * 1024).then(body => decide(status, detailOf(status, body)));
      });
      admit.on("error", () => decide(502, STATUS_CODES[502]!));
      admit.end();
    }
  };
}

/**
 * A refusal decided after the handshake: the socket closes with `code` once the client's first frame arrives (the JS SDK sends its
 * first command as soon as the socket opens, so it reads the close as the refusal of that command) or after a short grace.
 * Nothing the client sends is read.
 */
function refuseAfterAccept(socket: Duplex, code: number, reason: string): void {
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    clearTimeout(grace);
    socket.end(encodeClose(code, reason));
    setTimeout(() => socket.destroy(), THREAD_STREAM_SOCKET_LIMITS.closeGraceMs).unref();
  };
  const grace = setTimeout(close, THREAD_STREAM_SOCKET_LIMITS.refusalGraceMs);
  grace.unref();
  socket.on("data", close);
  socket.once("close", () => { done = true; clearTimeout(grace); });
  socket.resume();
}

interface Paths { readonly thread: string; readonly commands: string; readonly events: string }

interface Subscription {
  readonly id: string;
  request?: ClientRequest;
  response?: IncomingMessage;
  open: boolean;
}

/** One accepted WebSocket connection to one thread's event stream path. */
class Connection {
  readonly #socket: Duplex;
  readonly #target: ThreadStreamSocketTarget;
  readonly #headers: Record<string, string | string[]>;
  readonly #paths: Paths;
  readonly #onEnd: () => void;
  readonly #reader = new WebSocketFrameReader({ maxMessageBytes: THREAD_STREAM_SOCKET_LIMITS.maxMessageBytes });
  readonly #outbound: ReturnType<typeof createThreadStreamOutbound>;
  readonly #subscriptions = new Map<string, Subscription>();
  #nextSubscription = 1;
  #commands = 0;
  /** A close frame was sent (nothing else may follow it). */
  #closing = false;
  #ended = false;
  #alive = true;
  #ping: ReturnType<typeof setInterval> | undefined;

  constructor(socket: Duplex, target: ThreadStreamSocketTarget, headers: Record<string, string | string[]>, paths: Paths, onEnd: () => void) {
    this.#socket = socket;
    this.#target = target;
    this.#headers = headers;
    this.#paths = paths;
    this.#onEnd = onEnd;
    this.#outbound = createThreadStreamOutbound(socket, THREAD_STREAM_SOCKET_LIMITS.highWaterMark);
    stats.connections += 1;
  }

  start(head: Buffer): void {
    const socket = this.#socket as Duplex & { setNoDelay?: (noDelay: boolean) => void; setTimeout?: (ms: number) => void };
    socket.setNoDelay?.(true);
    socket.setTimeout?.(0);
    socket.on("data", (chunk: Buffer) => this.#data(chunk));
    socket.once("close", () => this.#cleanup());
    // A client that does not read is not read either, so its pings and commands cannot grow the outbound queue.
    this.#outbound.add(socket, false);
    // A client that half-closes with no close frame is gone: nothing more is sent.
    socket.once("end", () => {
      if (this.#closing) return;
      this.#closing = true;
      this.#stopSubscriptions();
      socket.end();
      setTimeout(() => socket.destroy(), THREAD_STREAM_SOCKET_LIMITS.closeGraceMs).unref();
    });
    this.#ping = setInterval(() => {
      // While the client is behind, its frames are not read, so its silence says nothing: it is not pinged then, and it is
      // dropped only once it has stayed behind for `stallMs`.
      const since = this.#outbound.pausedSince;
      if (since !== undefined) { if (Date.now() - since > THREAD_STREAM_SOCKET_LIMITS.stallMs) socket.destroy(); return; }
      if (!this.#alive) { socket.destroy(); return; }
      this.#alive = false;
      this.#send(encodeFrame(OPCODE.ping, Buffer.alloc(0)));
    }, THREAD_STREAM_SOCKET_LIMITS.pingIntervalMs);
    this.#ping.unref();
    if (head.length > 0) this.#data(head);
    socket.resume();
  }

  /** Sends a close frame (no code: an empty one), stops every subscription, and ends the socket. */
  end(code: number | undefined, reason: string): void {
    if (this.#closing) return;
    this.#closing = true;
    this.#stopSubscriptions();
    const socket = this.#socket;
    if (!socket.destroyed && !socket.writableEnded) socket.end(code === undefined ? encodeFrame(OPCODE.close, Buffer.alloc(0)) : encodeClose(code, reason));
    setTimeout(() => socket.destroy(), THREAD_STREAM_SOCKET_LIMITS.closeGraceMs).unref();
  }

  #send(frame: Buffer): void { if (!this.#closing) this.#outbound.send(frame); }
  #sendJson(value: unknown): void { this.#send(encodeFrame(OPCODE.text, JSON.stringify(value))); }
  #error(id: number | null, error: string, message: string): void { this.#sendJson({ type: "error", id, error, message }); }

  #data(chunk: Buffer): void {
    if (this.#ended) return;
    this.#alive = true;
    let messages: WebSocketMessage[];
    try { messages = this.#reader.push(chunk); }
    catch (error) {
      if (error instanceof WebSocketProtocolError) { this.#socket.pause(); this.end(error.closeCode, error.closeCode === 1009 ? "Message too big" : error.closeCode === 1007 ? "Invalid UTF-8" : "Protocol error"); return; }
      throw error;
    }
    for (const message of messages) {
      if (this.#closing && message.kind !== "close") continue;
      switch (message.kind) {
        case "text": this.#text(message.data); break;
        case "binary": this.end(1003, "Binary frames are not supported"); return;
        case "ping": this.#send(encodeFrame(OPCODE.pong, message.data)); break;
        case "pong": break;
        case "close":
          // The client's close is echoed with its code (RFC 6455 5.5.1); after our own close, it completes the handshake.
          if (!this.#closing) this.end(message.code, "");
          else this.#socket.end();
          return;
      }
    }
  }

  #text(text: string): void {
    let value: unknown;
    try { value = JSON.parse(text); } catch { this.#error(null, "invalid_argument", "The frame is not a protocol command."); return; }
    const id = isObject(value) && Number.isSafeInteger(value.id) && (value.id as number) >= 0 ? value.id as number : null;
    if (!isObject(value) || id === null || typeof value.method !== "string" || value.method === "") {
      this.#error(id, "invalid_argument", "The frame is not a protocol command."); return;
    }
    const method = value.method;
    if (method === "subscription.subscribe") { this.#subscribe(id, value.params); return; }
    if (method === "subscription.unsubscribe") { this.#unsubscribe(id, value.params); return; }
    if (method === "subscription.reconnect") {
      this.#error(id, "not_supported", "subscription.reconnect is not supported: subscribe again with `since`, the last seq you processed."); return;
    }
    this.#command(id, text);
  }

  #loopback(method: "POST", path: string, accept: string, contentType: string): ClientRequest {
    return httpRequest({ host: this.#target.host, port: this.#target.port, method, path, agent: false, headers: { ...this.#headers, accept, "content-type": contentType } });
  }

  /** A command the mount answers: the frame is the `/commands` body; the answer (or the error envelope its refusal is) goes back. */
  #command(id: number, text: string): void {
    if (this.#commands >= THREAD_STREAM_SOCKET_LIMITS.maxCommandsInFlight) {
      this.#error(id, "unknown_error", `At most ${String(THREAD_STREAM_SOCKET_LIMITS.maxCommandsInFlight)} commands may be in flight on one connection.`); return;
    }
    this.#commands += 1; stats.commands += 1;
    let finished = false;
    const finish = () => { if (finished) return false; finished = true; this.#commands -= 1; stats.commands -= 1; return true; };
    const request = this.#loopback("POST", this.#paths.commands, "application/json", "application/json");
    request.on("response", res => {
      void readBody(res, 4 * 1024 * 1024).then(body => {
        if (!finish() || this.#closing) return;
        const status = res.statusCode ?? 502;
        if (status === 200) {
          let answer: unknown;
          try { answer = JSON.parse(body); } catch { answer = undefined; }
          if (isObject(answer) && (answer.type === "success" || answer.type === "error")) { this.#send(encodeFrame(OPCODE.text, body)); return; }
          this.#error(id, "unknown_error", STATUS_CODES[502]!); return;
        }
        if (status === 202 || status === 204) { this.#sendJson({ type: "success", id, result: {} }); return; }
        this.#error(id, errorCodeOf(status), detailOf(status, body));
        // The credential the socket was admitted with no longer is: the connection ends as the HTTP routes refuse it.
        if (status === 401) this.end(4401, detailOf(status, body));
      });
    });
    request.on("error", () => { if (finish() && !this.#closing) this.#error(id, "unknown_error", STATUS_CODES[502]!); });
    request.end(text);
  }

  /** A subscription is one SSE event stream of the same thread with this filter; its events are sent verbatim. */
  #subscribe(id: number, params: unknown): void {
    if (this.#subscriptions.size >= THREAD_STREAM_SOCKET_LIMITS.maxSubscriptions) {
      this.#error(id, "invalid_argument", `At most ${String(THREAD_STREAM_SOCKET_LIMITS.maxSubscriptions)} subscriptions may be open on one connection.`); return;
    }
    // The filter keys the event stream reads; `since` (langgraph_sdk sends it) replays after that seq.
    const body = isObject(params) ? Object.fromEntries(["channels", "namespaces", "depth", "since"].filter(key => Object.hasOwn(params, key)).map(key => [key, params[key]])) : params;
    const subscription: Subscription = { id: `sub-${String(this.#nextSubscription++)}`, open: true };
    this.#subscriptions.set(subscription.id, subscription);
    stats.subscriptions += 1;
    const request = this.#loopback("POST", this.#paths.events, "text/event-stream", "application/json");
    subscription.request = request;
    const refuse = (status: number, detail: string) => {
      if (!subscription.open || this.#closing) return;
      this.#drop(subscription);
      this.#error(id, errorCodeOf(status), detail);
      this.end(closeCodeOf(status), detail);
    };
    request.on("response", res => {
      if (!subscription.open || this.#closing) { res.destroy(); return; }
      const status = res.statusCode ?? 502;
      if (status !== 200) { void readBody(res, 64 * 1024).then(text => refuse(status, detailOf(status, text))); return; }
      subscription.response = res;
      this.#sendJson({ type: "success", id, result: { subscription_id: subscription.id } });
      this.#outbound.add(res);
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk: string) => {
        if (!subscription.open) return;
        buffer += chunk;
        let end: number;
        while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + (buffer.startsWith("\r\n\r\n", end) ? 4 : buffer.startsWith("\n\r\n", end) || buffer.startsWith("\r\n\n", end) ? 3 : 2));
          const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
          if (data !== "") this.#send(encodeFrame(OPCODE.text, data));
        }
        // No event is near this (the SSE transport sends the same events); a stream that sends no block end is not an event stream.
        if (buffer.length > 64 * 1024 * 1024) ended();
      });
      const ended = () => {
        if (!subscription.open || this.#closing) return;
        // The thread's event stream ended under an open subscription (the server is stopping, or the read failed): the client
        // is told, and reconnects (langgraph_sdk with `since`; the JS SDK re-subscribes and drops what it already has by event_id).
        this.#drop(subscription);
        this.#error(null, "unknown_error", "The thread's event stream ended.");
        this.end(1011, "The thread's event stream ended");
      };
      res.once("end", ended);
      res.once("close", ended);
      res.once("error", ended);
    });
    request.on("error", () => { if (subscription.response === undefined) refuse(502, STATUS_CODES[502]!); });
    request.end(JSON.stringify(body ?? null));
  }

  #unsubscribe(id: number, params: unknown): void {
    const subscriptionId = isObject(params) ? params.subscription_id : undefined;
    const subscription = typeof subscriptionId === "string" ? this.#subscriptions.get(subscriptionId) : undefined;
    if (subscription === undefined) { this.#error(id, "no_such_subscription", "No subscription on this connection has this id."); return; }
    this.#drop(subscription);
    this.#sendJson({ type: "success", id, result: {} });
  }

  /** Stops one subscription: its event stream request is destroyed (the server's SSE path cleans up as for a client that left). */
  #drop(subscription: Subscription): void {
    if (!subscription.open) return;
    subscription.open = false;
    this.#subscriptions.delete(subscription.id);
    stats.subscriptions -= 1;
    if (subscription.response !== undefined) { this.#outbound.delete(subscription.response); subscription.response.destroy(); }
    subscription.request?.destroy();
  }

  #stopSubscriptions(): void { for (const subscription of [...this.#subscriptions.values()]) this.#drop(subscription); }

  /** The socket is gone: every subscription stops; commands in flight finish on their own (their answers are dropped). */
  #cleanup(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#closing = true;
    if (this.#ping !== undefined) clearInterval(this.#ping);
    this.#stopSubscriptions();
    this.#outbound.close();
    stats.connections -= 1;
    this.#onEnd();
  }
}
