/**
 * The two MCP transports for an `McpToolServer`: standard streams (`serveMcpStdio`, what a desktop
 * client starts as a child process) and Streamable HTTP (`serveMcpHttp`, a local or remote URL).
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import type { McpSamplingHandler, McpToolServer } from "./mcp-server.js";
import type { JsonObject, JsonValue } from "./types.js";

/** A sampling refusal, timeout, cancellation or disconnect; never retains the client's error payload. */
export class McpSamplingError extends Error {
  constructor() { super("MCP sampling request failed."); this.name = "McpSamplingError"; }
}

/** Where `serveMcpStdio` reads requests and writes responses. */
export interface McpStdioServeOptions {
  /**
   * The stream requests arrive on, one JSON-RPC message per line.
   *
   * @default process.stdin
   */
  readonly input?: NodeJS.ReadableStream;
  /**
   * The stream responses are written to, one JSON-RPC message per line. Nothing else is written to it.
   *
   * @default process.stdout
   */
  readonly output?: NodeJS.WritableStream;
  /** Sampling response deadline in milliseconds (positive integer, at most 2147483647). @default 60000 */
  readonly samplingTimeoutMs?: number;
}

/** A server running on standard streams. */
export interface McpStdioServer {
  /** Resolves once the input has ended, or `close()` was called, and every response has been written. */
  readonly done: Promise<void>;
  /** Stops reading, cancels the calls still running (their responses are dropped), and resolves `done`. */
  close(): Promise<void>;
}

/** Where `serveMcpHttp` listens and whom it answers. */
export interface McpHttpServeOptions {
  /**
   * The port to listen on. `0` picks a free port; read it from `url`.
   *
   * @default 0
   */
  readonly port?: number;
  /**
   * The address to listen on. Any address other than loopback (`127.0.0.1`, `::1`, `localhost`)
   * needs `authToken`.
   *
   * @default "127.0.0.1"
   */
  readonly host?: string;
  /**
   * The URL path of the endpoint. Other paths get 404.
   *
   * @default "/mcp"
   */
  readonly path?: string;
  /**
   * A bearer token every request must carry as `Authorization: Bearer <token>`; others get 401. It must
   * not be empty or blank: `serveMcpHttp` throws `TypeError` for one, since it would match a request
   * with no `Authorization` header.
   */
  readonly authToken?: string;
  /**
   * Browser origins allowed to call the server; they get CORS headers and their preflight is answered.
   * A request with an `Origin` header not in the list gets 403, which stops a web page from reaching a
   * local server (DNS rebinding).
   *
   * @default []
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * The largest request body accepted, in bytes; a larger one gets 413.
   *
   * @default 4194304
   */
  readonly maxRequestBytes?: number;
}

/** A server listening on Streamable HTTP. */
export interface McpHttpServer {
  /** The endpoint to give clients, such as `http://127.0.0.1:3333/mcp`. */
  readonly url: string;
  /** Stops listening and closes open connections. */
  close(): Promise<void>;
}

const PARSE_ERROR_RESPONSE: JsonObject = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
const DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const CORS_HEADERS = "content-type, authorization, accept, mcp-protocol-version, mcp-session-id";

/**
 * Serve `server` over standard streams: one JSON-RPC message per line in, one response per line out,
 * as an MCP client that starts this process expects. A `notifications/cancelled` from the client
 * aborts that call's `context.signal`, and its response is not sent. Write logs to standard error:
 * anything else on standard output breaks the client. Clients advertising sampling receive
 * sampling/createMessage requests from tools calling context.mcpSample; responses are matched by id.
 */
export function serveMcpStdio(server: McpToolServer, options: McpStdioServeOptions = {}): McpStdioServer {
  const input = ownField(options, "input") ?? process.stdin;
  const output = ownField(options, "output") ?? process.stdout;
  const samplingTimeoutMs = ownField(options, "samplingTimeoutMs") ?? 60_000;
  if (!Number.isInteger(samplingTimeoutMs) || samplingTimeoutMs <= 0 || samplingTimeoutMs > 2_147_483_647) throw new TypeError("Invalid samplingTimeoutMs.");
  const samples = new Map<string, (response?: JsonObject) => void>();
  let supportsSampling = false, open = true, sequence = 0;
  const inFlight = new Map<string | number, AbortController>();
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Infinity });
  let writable = true;
  const write = (message: JsonValue): void => {
    if (writable) output.write(`${JSON.stringify(maskKnownSecretValuesInReply(message))}\n`); // fw121 r14: as the HTTP reply (fi-security 1743)
  };
  output.on("error", () => {
    writable = false;
    lines.close();
  });
  const sample: McpSamplingHandler = (params, signal) => {
    if (!open || !writable || !supportsSampling || signal?.aborted) return Promise.reject(new McpSamplingError());
    return new Promise<JsonObject>((resolve, reject) => {
      const id = `omega_sampling_${++sequence}`;
      const finish = (response?: JsonObject): void => {
        if (!samples.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        const result = response && ownField(response, "result");
        if (response && ownField(response, "error") === undefined && isObject(result)) resolve(result);
        else reject(new McpSamplingError());
      };
      const cancel = (): void => {
        finish();
        try { write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }); } catch { /* Output is closed. */ }
      };
      const timer = setTimeout(finish, samplingTimeoutMs);
      timer.unref?.();
      samples.set(id, finish);
      signal?.addEventListener("abort", cancel, { once: true });
      try { write({ jsonrpc: "2.0", id, method: "sampling/createMessage", params }); } catch { finish(); }
    });
  };
  const accept = (message: JsonValue): boolean => {
    if (!isObject(message) || ownField(message, "jsonrpc") !== "2.0") return true;
    const method = ownField(message, "method"), id = ownField(message, "id");
    if (method === undefined && typeof id === "string" && samples.has(id)) {
      samples.get(id)!(message);
      return false;
    }
    if (method === "initialize" && (typeof id === "string" || typeof id === "number")) {
      const params = ownField(message, "params");
      const capabilities = isObject(params) ? ownField(params, "capabilities") : undefined;
      supportsSampling = isObject(capabilities) && isObject(ownField(capabilities, "sampling"));
    }
    return true;
  };

  lines.on("line", (line) => {
    if (line.trim() === "") return;
    let message: JsonValue;
    try {
      message = JSON.parse(line) as JsonValue;
    } catch {
      write(PARSE_ERROR_RESPONSE);
      return;
    }
    if (Array.isArray(message)) {
      const entries = message.filter(accept);
      if (message.length > 0 && entries.length === 0) return;
      message = entries;
    } else if (!accept(message)) return;
    const cancelled = cancelledRequestId(message);
    if (cancelled !== undefined) {
      inFlight.get(cancelled)?.abort();
      return;
    }
    const controller = new AbortController();
    const id = isObject(message) && typeof message.method === "string" && (typeof message.id === "string" || typeof message.id === "number")
      ? message.id
      : undefined;
    if (id !== undefined) inFlight.set(id, controller);
    const work = server.handle(message, controller.signal, supportsSampling ? sample : undefined).then(
      (response) => {
        if (response !== undefined && !controller.signal.aborted) write(response);
      },
      () => undefined
    ).finally(() => {
      if (id !== undefined && inFlight.get(id) === controller) inFlight.delete(id);
      pending.delete(work);
    });
    pending.add(work);
  });

  const done = new Promise<void>((resolve) => {
    lines.once("close", () => {
      open = false;
      for (const finish of samples.values()) finish();
      void Promise.allSettled([...pending]).then(() => resolve());
    });
  });
  return {
    done,
    async close() {
      for (const controller of inFlight.values()) controller.abort();
      lines.close();
      await done;
    }
  };
}

/**
 * Serve `server` over Streamable HTTP: each JSON-RPC message is a `POST` to `url`, answered with an
 * `application/json` response, or `202` with no body for a notification. The server keeps no session
 * and opens no event stream, so `GET` gets 405. A client that drops the connection cancels its call.
 * Tools never receive context.mcpSample on this stateless transport, even if the client advertises sampling.
 *
 * @remarks Security: it listens on `127.0.0.1` by default. A request from a browser origin not in
 * `allowedOrigins` is refused, and any other host needs `authToken`.
 * @throws TypeError when `authToken` is empty or blank.
 * @throws Error when `host` is not loopback and no `authToken` is set, or the port cannot be bound.
 */
export async function serveMcpHttp(server: McpToolServer, options: McpHttpServeOptions = {}): Promise<McpHttpServer> {
  const host = ownField(options, "host") ?? "127.0.0.1";
  // An empty token matches a request with no Authorization header, so it would answer every caller.
  if (ownField(options, "authToken") !== undefined && ownField(options, "authToken")!.trim() === "") {
    throw new TypeError("serveMcpHttp: authToken is empty; pass a non-empty token, or leave authToken out to serve loopback without one.");
  }
  if (!isLoopback(host) && !ownField(options, "authToken")) {
    throw new Error(`serveMcpHttp: host ${host} is reachable from other machines; pass authToken (a secret held in an environment variable; omega mcp serve --http takes it as --auth-token-env <VAR>).`);
  }
  const endpoint = ownField(options, "path") ?? "/mcp";
  if (!endpoint.startsWith("/")) throw new TypeError(`serveMcpHttp: path must start with "/": ${endpoint}`);
  const maxBytes = ownField(options, "maxRequestBytes") ?? DEFAULT_MAX_REQUEST_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError("serveMcpHttp: maxRequestBytes must be a positive integer.");
  const origins = new Set(ownField(options, "allowedOrigins") ?? []);
  const expected = ownField(options, "authToken") !== undefined ? Buffer.from(ownField(options, "authToken")!) : undefined;

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (new URL(request.url ?? "/", "http://localhost").pathname !== endpoint) return plain(response, 404, "Not found.");
    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (!origins.has(origin)) return plain(response, 403, "Origin not allowed.");
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "origin");
      // A browser's preflight carries no credentials, so it is answered before the token check.
      if (request.method === "OPTIONS") {
        response.writeHead(204, { "access-control-allow-methods": "POST", "access-control-allow-headers": CORS_HEADERS }).end();
        return;
      }
    }
    if (expected !== undefined && !sameSecret(request.headers.authorization, expected)) {
      response.setHeader("www-authenticate", "Bearer");
      return plain(response, 401, "Unauthorized.");
    }
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      return plain(response, 405, "Use POST: this server opens no event stream and keeps no session.");
    }
    if (!/^application\/json\s*(;|$)/i.test(request.headers["content-type"] ?? "")) return plain(response, 415, "Send application/json.");
    const body = await readBody(request, maxBytes);
    if (body === undefined) {
      response.setHeader("connection", "close");
      return plain(response, 413, `Request body is over ${maxBytes} bytes.`);
    }
    let message: JsonValue;
    try {
      message = JSON.parse(body) as JsonValue;
    } catch {
      return json(response, 400, PARSE_ERROR_RESPONSE);
    }
    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) controller.abort();
    });
    const reply = await server.handle(message, controller.signal);
    if (controller.signal.aborted) return;
    if (reply === undefined) {
      response.writeHead(202).end();
      return;
    }
    json(response, 200, reply);
  };

  const http = createServer((request, response) => {
    answer(request, response).catch(() => {
      if (!response.headersSent) plain(response, 500, "Internal error.");
      else response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(ownField(options, "port") ?? 0, host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const address = http.address() as AddressInfo;
  const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    url: `http://${urlHost}:${address.port}${endpoint}`,
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      })
  };
}

/** The request body as text, or `undefined` when it is longer than `maxBytes`. */
async function readBody(request: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function plain(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(`${text}\n`);
}

function json(response: ServerResponse, status: number, body: JsonValue): void {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(maskKnownSecretValuesInReply(body)));
}

function sameSecret(header: string | undefined, expected: Buffer): boolean {
  const actual = Buffer.from(bearerToken(header ?? "")); // the scheme in any case (RFC 6750)
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

function cancelledRequestId(message: JsonValue): string | number | undefined {
  if (!isObject(message) || message.method !== "notifications/cancelled" || Object.prototype.hasOwnProperty.call(message, "id")) return undefined;
  const requestId = isObject(message.params) ? message.params.requestId : undefined;
  return typeof requestId === "string" || typeof requestId === "number" ? requestId : undefined;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { ownField } from "./own-fields.js";

/**
 * A JSON-RPC reply sent over HTTP with every credential value this process holds replaced by `[redacted]` in the
 * string leaves of its `result` and `error` (fw121, fi-security): a tool error or result from the served agent can
 * quote a key, and the caller may be on another host. Exact values only (provider-secret-mask.ts). The envelope is
 * returned as it was: `jsonrpc` and the caller's `id` exactly (so the caller can match the reply to its request), every
 * field name unchanged, and a batch reply element by element. A reply that is not an envelope is masked leaf by leaf.
 */
function maskKnownSecretValuesInReply(body: JsonValue): JsonValue {
  const values = knownSecretValuesNow();
  if (values.length === 0) return body;
  const spellings = secretValueSpellings(values);
  const reply = (item: JsonValue): JsonValue => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return maskKnownSecretSpellingsInJson(item, spellings);
    const out: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const [key, field] of Object.entries(item)) {
      out[key] = key === "jsonrpc" || key === "id" ? (field as JsonValue) : maskKnownSecretSpellingsInJson(field as JsonValue, spellings);
    }
    return { ...out };
  };
  return Array.isArray(body) ? body.map(reply) : reply(body);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { knownSecretValuesNow, maskKnownSecretSpellingsInJson, secretValueSpellings } from "./provider-secret-mask.js";

// The token a bearer `Authorization` header carries, without the spaces and tabs around it; "" when it carries none.
// (At the end so that no cited line above moves.)
function bearerToken(header: string): string {
  const token = /^bearer[ \t]+(?![ \t])(.*)$/i.exec(header)?.[1] ?? "";
  let end = token.length;
  while (end > 0 && (token[end - 1] === " " || token[end - 1] === "\t")) end -= 1;
  return token.slice(0, end);
}
