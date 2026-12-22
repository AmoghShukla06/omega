/**
 * Interactive PTY & streaming WebSocket shell client for Omega hosted sandboxes (`omega sandbox shell <id>`).
 *
 * Targets the direct sandbox server URL (`OMEGA_SANDBOX_API_URL`, falling back to `OMEGA_BASE_URL`),
 * implementing the `omega.channel.v1` binary frame protocol over WebSocket:
 *   1. Mint a short-lived single-use data token via `POST /workspace/sandboxes/{id}/channel/token`,
 *      expecting `{ schemaVersion, channel: { token, url, transport: { kind, protocols }, limits } }`.
 *   2. Pin `channel.url` to the configured base origin and `wss:` (or `ws:` only for loopback HTTP
 *      matching the base origin), then connect offering `channel.transport.protocols` via
 *      `Sec-WebSocket-Protocol` and `Origin` set to the base origin.
 *   3. Open stream 1 with `ClientFrame.exec` (`{ argv, cwd?, env?, timeoutSeconds?, pty? }`):
 *      - When interactive/TTY (or `pty: true`), request a real PTY (`{ cols, rows, term }`),
 *        enter raw mode on TTY stdin (always restoring it on exit/close/error), and forward
 *        terminal resize events as `ClientFrame.resize` (`0x06`).
 *      - When piped/non-TTY (or `pty: false`), omit `pty` and run clean non-TTY streaming exec.
 *      Stream stdin within the server's 32 KiB stdin window (`ServerFrame.window` `0x85`),
 *      relay stdout/stderr with output window grants (`ClientFrame.window` `0x04`),
 *      and exit with the remote exit code.
 */

import { cutForDisplay } from "./display-cut.js";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";

const MAX_ERROR_BODY_BYTES = 65_536;
const PTY_TERM_PATTERN = /^[a-zA-Z0-9._+-]{1,64}$/;

export class SandboxShellError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "SandboxShellError";
  }
}

export const SANDBOX_CHANNEL_SUBPROTOCOL = "omega.channel.v1";
export const SANDBOX_CHANNEL_TOKEN_PREFIX = "omega.token.";
export const SANDBOX_CHANNEL_TRANSPORT_KIND = "websocket-subprotocol";
export const CHANNEL_HEADER_BYTES = 5;
export const DEFAULT_STDIN_WINDOW_BYTES = 32 * 1024;
export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;
export const PTY_MIN_COLS = 1;
export const PTY_MAX_COLS = 500;
export const PTY_MIN_ROWS = 1;
export const PTY_MAX_ROWS = 200;
export const DEFAULT_PTY_COLS = 80;
export const DEFAULT_PTY_ROWS = 24;
export const DEFAULT_PTY_TERM = "xterm-256color";

export const ClientFrame = {
  exec: 0x01,
  stdin: 0x02,
  stdinEof: 0x03,
  window: 0x04,
  cancel: 0x05,
  resize: 0x06,
} as const;

export const ServerFrame = {
  hello: 0x80,
  stdout: 0x81,
  stderr: 0x82,
  exit: 0x83,
  error: 0x84,
  window: 0x85,
  started: 0x86,
} as const;

export interface ChannelFrame {
  readonly type: number;
  readonly stream: number;
  readonly payload: Uint8Array;
}

export interface ChannelPtySpec {
  readonly cols: number;
  readonly rows: number;
  readonly term: string;
}

export interface TerminalResizeSource {
  readonly columns?: number;
  readonly rows?: number;
  readonly isTTY?: boolean;
  on?(event: string, listener: () => void): unknown;
  off?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
}

export interface SignalEventSource {
  on(event: string, listener: () => void): unknown;
  off?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
}

export interface ChannelSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

export type ChannelWebSocketFactory = (
  url: string,
  protocols: readonly string[],
  origin: string,
) => ChannelSocketLike;

export interface ParsedChannelToken {
  readonly token: string;
  readonly url: string;
  readonly protocols: readonly string[];
  readonly stdinWindowBytes: number;
  readonly maxPayloadBytes: number;
}

export interface SandboxShellOptions {
  readonly id: string;
  readonly base: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly cmd?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly pty?: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly term?: string;
  readonly timeoutSeconds?: number;
  readonly timeoutMs?: number;
  readonly jsonOut?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: ChannelWebSocketFactory;
  readonly writeStdout: (chunk: string | Uint8Array) => void;
  readonly writeStderr: (chunk: string | Uint8Array) => void;
  readonly stdin?: NodeJS.ReadableStream | null;
  readonly stdoutStream?: TerminalResizeSource | null;
  readonly signalSource?: SignalEventSource | null;
}

export interface SandboxShellResult {
  readonly exitCode: number;
  readonly signal?: string;
  readonly durationMs?: number;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = regExpReplace(hostname, /^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const octets = host.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((part) => regExpTest(/^(0|[1-9][0-9]{0,2})$/, part) && Number(part) <= 255)
  );
}

function effectivePort(url: URL): string {
  if (url.port.length > 0) return url.port;
  if (url.protocol === "https:" || url.protocol === "wss:") return "443";
  if (url.protocol === "http:" || url.protocol === "ws:") return "80";
  return "";
}

function positiveSafeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function positiveFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return value;
}

export function normalizePtyDimensions(
  cols: unknown,
  rows: unknown,
): { readonly cols: number; readonly rows: number } {
  const rawCols = positiveFiniteNumber(cols);
  const rawRows = positiveFiniteNumber(rows);
  const safeCols =
    rawCols !== undefined
      ? Math.max(PTY_MIN_COLS, Math.min(PTY_MAX_COLS, Math.trunc(rawCols)))
      : DEFAULT_PTY_COLS;
  const safeRows =
    rawRows !== undefined
      ? Math.max(PTY_MIN_ROWS, Math.min(PTY_MAX_ROWS, Math.trunc(rawRows)))
      : DEFAULT_PTY_ROWS;
  return { cols: safeCols, rows: safeRows };
}

export function normalizePtyTerm(term: unknown): string {
  if (typeof term === "string") {
    const trimmed = term.trim();
    if (trimmed.length > 0 && regExpTest(PTY_TERM_PATTERN, trimmed)) {
      return trimmed;
    }
  }
  return DEFAULT_PTY_TERM;
}

export function encodeChannelFrame(
  type: number,
  stream: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const out = new Uint8Array(CHANNEL_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, type);
  view.setUint32(1, stream, false);
  out.set(payload, CHANNEL_HEADER_BYTES);
  return out;
}

export function decodeChannelFrame(data: Uint8Array): ChannelFrame {
  if (data.byteLength < CHANNEL_HEADER_BYTES) {
    throw new Error("Sandbox channel frame shorter than 5-byte header.");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    type: view.getUint8(0),
    stream: view.getUint32(1, false),
    payload: data.subarray(CHANNEL_HEADER_BYTES),
  };
}

export function encodeWindowGrant(stream: number, bytes: number): Uint8Array {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, bytes >>> 0, false);
  return encodeChannelFrame(ClientFrame.window, stream, payload);
}

export function encodeResizeFrame(stream: number, cols: number, rows: number): Uint8Array {
  const { cols: safeCols, rows: safeRows } = normalizePtyDimensions(cols, rows);
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setUint16(0, safeCols, false);
  view.setUint16(2, safeRows, false);
  return encodeChannelFrame(ClientFrame.resize, stream, payload);
}

/**
 * Resolve and pin the sandbox channel WebSocket URL to the configured base origin and scheme:
 * - `https:` (or `wss:`) base requires `wss:` on the exact same host and port (no downgrade to `ws:`).
 * - Loopback `http:` (or `ws:`) base allows `ws:` on the exact same loopback host and port.
 * - Cross-origin hosts, ports, credentials, query strings, fragments, and non-loopback `ws:` are rejected.
 */
export function buildChannelWebSocketUrl(base: string, id: string, mintedUrl?: string): string {
  const trimmedBase = base.trim();
  if (trimmedBase.length === 0 || regExpTest(/[\s\p{C}]/u, trimmedBase)) {
    throw new Error("Invalid sandbox channel base URL.");
  }
  const baseUrl = new URL(trimmedBase);
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("Sandbox channel base URL must not contain credentials, query, or fragment.");
  }
  const baseIsLoopback = isLoopbackHostname(baseUrl.hostname);
  let expectedProtocol: "wss:" | "ws:";
  if (baseUrl.protocol === "https:" || baseUrl.protocol === "wss:") {
    expectedProtocol = "wss:";
  } else if ((baseUrl.protocol === "http:" || baseUrl.protocol === "ws:") && baseIsLoopback) {
    expectedProtocol = "ws:";
  } else {
    throw new Error(
      `Sandbox channel base URL must use HTTPS (or loopback HTTP), got ${baseUrl.protocol}`,
    );
  }

  let target: URL;
  if (mintedUrl !== undefined) {
    const trimmedMinted = mintedUrl.trim();
    if (trimmedMinted.length === 0 || regExpTest(/[\s\p{C}]/u, trimmedMinted)) {
      throw new Error("Sandbox channel token response included an invalid channel URL.");
    }
    if (trimmedMinted.startsWith("//")) {
      throw new Error("Sandbox channel URL must not be protocol-relative.");
    }
    if (regExpTest(/^[a-zA-Z][a-zA-Z0-9+.-]*:/, trimmedMinted)) {
      target = new URL(trimmedMinted);
      if (target.protocol !== "wss:" && target.protocol !== "ws:") {
        throw new Error(`Unsupported sandbox channel protocol: ${target.protocol}`);
      }
      if (target.protocol !== expectedProtocol) {
        throw new Error(
          `Sandbox channel URL protocol ${target.protocol} does not match pinned protocol ${expectedProtocol}.`,
        );
      }
    } else {
      if (!trimmedMinted.startsWith("/")) {
        throw new Error("Relative sandbox channel URL must start with '/'.");
      }
      target = new URL(trimmedMinted, baseUrl);
      target.protocol = expectedProtocol;
    }
  } else {
    target = new URL(
      `${regExpReplace(baseUrl.pathname, /\/+$/, "")}/workspace/sandboxes/${encodeURIComponent(id)}/channel`,
      baseUrl.origin,
    );
    target.protocol = expectedProtocol;
  }

  if (target.username || target.password || target.search || target.hash) {
    throw new Error("Sandbox channel URL must not contain credentials, query, or fragment.");
  }
  if (target.protocol === "ws:" && !isLoopbackHostname(target.hostname)) {
    throw new Error("Plain ws:// sandbox channel URL is only permitted for loopback hosts.");
  }
  if (
    target.hostname.toLowerCase() !== baseUrl.hostname.toLowerCase() ||
    effectivePort(target) !== effectivePort(baseUrl)
  ) {
    throw new Error("Sandbox channel URL origin does not match configured base origin.");
  }
  return target.href;
}

export function parseChannelTokenResponse(payload: unknown): ParsedChannelToken {
  const root = asObject(payload);
  const channel = asObject(root !== undefined ? ownField(root, "channel") : undefined);
  if (channel === undefined) {
    throw new Error("Sandbox channel token response did not include a valid channel object.");
  }
  const rawToken = ownField(channel, "token");
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (token.length === 0 || regExpTest(/[\s\p{C}]/u, token)) {
    throw new Error("Sandbox channel token response did not include a valid token.");
  }
  const rawUrl = ownField(channel, "url");
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (url.length === 0) {
    throw new Error("Sandbox channel token response did not include a valid channel URL.");
  }
  const transport = asObject(ownField(channel, "transport"));
  if (transport === undefined) {
    throw new Error("Sandbox channel token response did not include channel transport metadata.");
  }
  const kind = ownField(transport, "kind");
  if (kind !== undefined && kind !== SANDBOX_CHANNEL_TRANSPORT_KIND) {
    throw new Error(`Unsupported sandbox channel transport kind: ${String(kind)}`);
  }
  const rawProtocols = ownField(transport, "protocols");
  if (!Array.isArray(rawProtocols) || rawProtocols.length < 2) {
    throw new Error("Sandbox channel token response did not include valid transport protocols.");
  }
  const protocols: string[] = [];
  for (const item of rawProtocols) {
    if (typeof item !== "string" || item.trim().length === 0 || regExpTest(/[\s\p{C}]/u, item)) {
      throw new Error("Sandbox channel token response included an invalid transport subprotocol.");
    }
    protocols.push(item);
  }
  const expectedTokenProtocol = `${SANDBOX_CHANNEL_TOKEN_PREFIX}${token}`;
  const tokenProtocols = protocols.filter((p) => p.startsWith(SANDBOX_CHANNEL_TOKEN_PREFIX));
  if (
    !protocols.includes(SANDBOX_CHANNEL_SUBPROTOCOL) ||
    tokenProtocols.length !== 1 ||
    tokenProtocols[0] !== expectedTokenProtocol
  ) {
    throw new Error(
      "Sandbox channel transport protocols must include omega.channel.v1 and the minted token subprotocol.",
    );
  }

  const limits = asObject(ownField(channel, "limits"));
  const stdinWindowBytes =
    positiveSafeInt(limits !== undefined ? ownField(limits, "stdinWindowBytes") : undefined) ??
    DEFAULT_STDIN_WINDOW_BYTES;
  const maxPayloadBytes =
    positiveSafeInt(limits !== undefined ? ownField(limits, "maxPayloadBytes") : undefined) ??
    DEFAULT_MAX_PAYLOAD_BYTES;

  return {
    token,
    url,
    protocols,
    stdinWindowBytes,
    maxPayloadBytes,
  };
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function defaultWebSocketFactory(
  url: string,
  protocols: readonly string[],
  origin: string,
): ChannelSocketLike {
  const WsCtor = globalThis.WebSocket as unknown as
    | (new (
        u: string,
        init: readonly string[] | { protocols: string[]; headers: Record<string, string> },
      ) => ChannelSocketLike)
    | undefined;
  if (typeof WsCtor !== "function") {
    throw new Error("Node 22+ WebSocket support is required for `omega sandbox shell`.");
  }
  return new WsCtor(url, {
    protocols: [...protocols],
    headers: { Origin: origin },
  });
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  return asObject(parsed) ?? {};
}

function extractSecretValues(
  headers: Readonly<Record<string, string>>,
  extra: readonly string[] = [],
): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      (lower === "authorization" || lower === "x-api-key" || lower === "x-secret-key") &&
      value.length > 0
    ) {
      secrets.push(value);
      if (lower === "authorization") {
        const stripped = regExpReplace(value, /^bearer\s+/i, "").trim();
        if (stripped.length > 0 && stripped !== value) {
          secrets.push(stripped);
        }
      }
    }
  }
  for (const item of extra) {
    if (item.length > 0) secrets.push(item);
  }
  return secrets;
}

function sanitizeErrorText(raw: string, secrets: readonly string[]): string {
  const redacted = secrets.reduce(
    (acc, secret) => splitLiteral(acc, secret).join("[redacted]"),
    raw,
  );
  const cleaned = regExpReplace(
    regExpReplace(redacted, /[\p{C}\p{Zl}\p{Zp}]/gu, " "),
    /\s+/g,
    " ",
  ).trim();
  return cutForDisplay(cleaned, 512, "", secrets);
}

function addListenerSafe(target: unknown, event: string, listener: () => void): boolean {
  if (target === null || target === undefined || typeof target !== "object") return false;
  const on = ownField(target as Record<string, unknown>, "on");
  if (typeof on !== "function") return false;
  (on as (ev: string, fn: () => void) => unknown).call(target, event, listener);
  return true;
}

function removeListenerSafe(target: unknown, event: string, listener: () => void): void {
  if (target === null || target === undefined || typeof target !== "object") return;
  const obj = target as Record<string, unknown>;
  const off = ownField(obj, "off");
  if (typeof off === "function") {
    (off as (ev: string, fn: () => void) => unknown).call(target, event, listener);
    return;
  }
  const removeListener = ownField(obj, "removeListener");
  if (typeof removeListener === "function") {
    (removeListener as (ev: string, fn: () => void) => unknown).call(target, event, listener);
  }
}

async function readMintError(
  response: Response,
  secrets: readonly string[],
): Promise<SandboxShellError> {
  const status = response.status;
  if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
    await response.body?.cancel();
    const label = status > 0 ? `HTTP ${status}` : "redirect";
    return new SandboxShellError(
      `Failed to mint sandbox channel token (${label}: redirects are not allowed).`,
      status > 0 ? status : undefined,
      "redirect_blocked",
    );
  }
  if (status < 400 || response.body === null) {
    await response.body?.cancel();
    return new SandboxShellError(`Failed to mint sandbox channel token (HTTP ${status}).`, status);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_ERROR_BODY_BYTES) {
        const remaining = MAX_ERROR_BODY_BYTES - size;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        await reader.cancel();
        break;
      }
      size += value.byteLength;
      chunks.push(value);
    }
  } catch {
    // Ignore body read errors and fall back to status-only error.
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(combined).trim();
  if (raw.length === 0) {
    return new SandboxShellError(`Failed to mint sandbox channel token (HTTP ${status}).`, status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    if (!regExpTest(/^<(?:!doctype|html)\b/i, raw)) {
      const text = sanitizeErrorText(raw, secrets);
      if (text.length > 0) {
        return new SandboxShellError(
          `Failed to mint sandbox channel token (HTTP ${status}): ${text}`,
          status,
        );
      }
    }
    return new SandboxShellError(`Failed to mint sandbox channel token (HTTP ${status}).`, status);
  }
  const parsedObj = asObject(parsed);
  const rawErr = parsedObj !== undefined ? ownField(parsedObj, "error") : undefined;
  const errObj = asObject(rawErr);
  const rawCode =
    (errObj !== undefined ? ownField(errObj, "code") : undefined) ??
    (parsedObj !== undefined ? ownField(parsedObj, "code") : undefined);
  const rawMessage =
    (errObj !== undefined ? ownField(errObj, "message") : undefined) ??
    (parsedObj !== undefined ? ownField(parsedObj, "message") : undefined) ??
    (parsedObj !== undefined ? ownField(parsedObj, "detail") : undefined) ??
    (parsedObj !== undefined ? ownField(parsedObj, "reason") : undefined) ??
    (typeof rawErr === "string" ? rawErr : undefined);
  const code =
    typeof rawCode === "string" && rawCode.trim().length > 0
      ? sanitizeErrorText(rawCode, secrets)
      : undefined;
  const message =
    typeof rawMessage === "string" && rawMessage.trim().length > 0
      ? sanitizeErrorText(rawMessage, secrets)
      : undefined;
  if (code !== undefined && message !== undefined) {
    return new SandboxShellError(
      `Failed to mint sandbox channel token (HTTP ${status}, ${code}): ${message}`,
      status,
      code,
    );
  }
  if (message !== undefined) {
    return new SandboxShellError(
      `Failed to mint sandbox channel token (HTTP ${status}): ${message}`,
      status,
      code,
    );
  }
  if (code !== undefined) {
    return new SandboxShellError(
      `Failed to mint sandbox channel token (HTTP ${status}, ${code}).`,
      status,
      code,
    );
  }
  return new SandboxShellError(`Failed to mint sandbox channel token (HTTP ${status}).`, status);
}

export async function runSandboxShell(options: SandboxShellOptions): Promise<SandboxShellResult> {
  const fetchFn = ownField(options, "fetchImpl") ?? globalThis.fetch;
  const wsFactory = ownField(options, "webSocketFactory") ?? defaultWebSocketFactory;
  const cleanBase = regExpReplace(options.base.trim(), /\/+$/, "");
  const baseOrigin = new URL(cleanBase).origin;
  const tokenEndpoint = `${cleanBase}/workspace/sandboxes/${encodeURIComponent(options.id)}/channel/token`;

  const mintSecrets = extractSecretValues(options.headers);
  const timeoutMs = ownField(options, "timeoutMs") ?? 30000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let tokenResponse: Response;
  try {
    tokenResponse = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: { ...options.headers, accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (
    tokenResponse.type === "opaqueredirect" ||
    !tokenResponse.ok ||
    tokenResponse.status < 200 ||
    tokenResponse.status >= 300
  ) {
    throw await readMintError(tokenResponse, mintSecrets);
  }

  const parsedToken = parseChannelTokenResponse(await tokenResponse.json());
  const sessionSecrets = extractSecretValues(options.headers, [parsedToken.token]);
  const wsUrl = buildChannelWebSocketUrl(cleanBase, options.id, parsedToken.url);
  const ws = wsFactory(wsUrl, parsedToken.protocols, baseOrigin);
  ws.binaryType = "arraybuffer";

  const streamId = 1;
  const cmd = ownField(options, "cmd");
  const cwd = ownField(options, "cwd");
  const execEnv = ownField(options, "env");
  const timeoutSeconds = ownField(options, "timeoutSeconds");
  const jsonOut = ownField(options, "jsonOut") === true;
  const stdin = ownField(options, "stdin") ?? null;
  const stdinObj = stdin !== null ? (stdin as unknown as Record<string, unknown>) : undefined;
  const stdinIsTty = stdinObj !== undefined && ownField(stdinObj, "isTTY") === true;
  const ptyOpt = ownField(options, "pty");
  const usePty = typeof ptyOpt === "boolean" ? ptyOpt : stdinIsTty && !jsonOut;

  const stdoutStreamOpt = ownField(options, "stdoutStream");
  const stdoutStream: TerminalResizeSource | null =
    stdoutStreamOpt !== undefined
      ? stdoutStreamOpt
      : stdin === process.stdin
        ? (process.stdout as unknown as TerminalResizeSource)
        : null;
  const signalSourceOpt = ownField(options, "signalSource");
  const signalSource: SignalEventSource | null =
    signalSourceOpt !== undefined
      ? signalSourceOpt
      : stdin === process.stdin
        ? (process as unknown as SignalEventSource)
        : null;

  const stdoutStreamObj =
    stdoutStream !== null ? (stdoutStream as unknown as Record<string, unknown>) : undefined;
  const initialSize = normalizePtyDimensions(
    ownField(options, "cols") ??
      (stdoutStreamObj !== undefined ? ownField(stdoutStreamObj, "columns") : undefined),
    ownField(options, "rows") ??
      (stdoutStreamObj !== undefined ? ownField(stdoutStreamObj, "rows") : undefined),
  );
  const termOpt = ownField(options, "term");
  const ptyTerm = normalizePtyTerm(
    termOpt ?? (stdin === process.stdin ? ownField(process.env, "TERM") : undefined),
  );
  const argv =
    typeof cmd === "string" && cmd.length > 0
      ? ["/bin/sh", "-lc", cmd]
      : usePty
        ? ["/bin/sh", "-i"]
        : ["/bin/sh"];

  return new Promise<SandboxShellResult>((resolve, reject) => {
    let settled = false;
    let execSent = false;
    let cancelSent = false;
    let rawModeActive = false;
    let stdinAttached = false;
    let resizeListenerAttached = false;
    let sigwinchAttached = false;
    let sigintAttached = false;
    let lastSentCols = initialSize.cols;
    let lastSentRows = initialSize.rows;
    let stdinWindowLimit = parsedToken.stdinWindowBytes;
    let maxPayloadBytes = parsedToken.maxPayloadBytes;
    let stdinUnacked = 0;
    let stdinEofPending = false;
    let stdinEofSent = false;
    let stdinPaused = false;
    let flushingStdin = false;
    const stdinQueue: Array<{ data: Uint8Array; offset: number }> = [];

    const pauseStdin = (): void => {
      if (!stdinObj) return;
      const pause = ownField(stdinObj, "pause");
      if (typeof pause === "function") {
        (pause as () => void).call(stdin);
      }
    };

    const resumeStdin = (): void => {
      if (!stdinObj) return;
      const resume = ownField(stdinObj, "resume");
      if (typeof resume === "function") {
        (resume as () => void).call(stdin);
      }
    };

    const enterRawMode = (): void => {
      if (!usePty || !stdinIsTty || stdinObj === undefined || rawModeActive) return;
      const setRawMode = ownField(stdinObj, "setRawMode");
      if (typeof setRawMode !== "function") return;
      if (ownField(stdinObj, "isRaw") === true) return;
      try {
        (setRawMode as (mode: boolean) => unknown).call(stdin, true);
        rawModeActive = true;
      } catch {
        // Ignore raw-mode failures on pseudo-TTY descriptors that reject tcsetattr.
      }
    };

    const restoreRawMode = (): void => {
      if (!rawModeActive || stdinObj === undefined) return;
      rawModeActive = false;
      const setRawMode = ownField(stdinObj, "setRawMode");
      if (typeof setRawMode !== "function") return;
      try {
        (setRawMode as (mode: boolean) => unknown).call(stdin, false);
      } catch {
        // Never throw while restoring terminal raw mode on teardown.
      }
    };

    const onResize = (): void => {
      if (settled || !usePty || !execSent || ws.readyState !== 1 || stdoutStreamObj === undefined) {
        return;
      }
      const rawCols = positiveFiniteNumber(ownField(stdoutStreamObj, "columns"));
      const rawRows = positiveFiniteNumber(ownField(stdoutStreamObj, "rows"));
      if (rawCols === undefined && rawRows === undefined) return;
      const next = normalizePtyDimensions(rawCols ?? lastSentCols, rawRows ?? lastSentRows);
      if (next.cols === lastSentCols && next.rows === lastSentRows) return;
      lastSentCols = next.cols;
      lastSentRows = next.rows;
      ws.send(encodeResizeFrame(streamId, next.cols, next.rows));
    };

    const onSigint = (): void => {
      if (settled) return;
      if (usePty && rawModeActive && execSent && ws.readyState === 1) {
        stdinQueue.push({ data: new Uint8Array([0x03]), offset: 0 });
        flushStdin();
        return;
      }
      if (!cancelSent && execSent && ws.readyState === 1) {
        cancelSent = true;
        ws.send(encodeChannelFrame(ClientFrame.cancel, streamId));
        return;
      }
      finish({ exitCode: 130, signal: "SIGINT" });
    };

    const detachAll = (): void => {
      restoreRawMode();
      if (resizeListenerAttached) {
        resizeListenerAttached = false;
        removeListenerSafe(stdoutStream, "resize", onResize);
      }
      if (sigwinchAttached) {
        sigwinchAttached = false;
        removeListenerSafe(signalSource, "SIGWINCH", onResize);
      }
      if (sigintAttached) {
        sigintAttached = false;
        removeListenerSafe(signalSource, "SIGINT", onSigint);
      }
      if (stdin && stdinAttached) {
        stdinAttached = false;
        stdin.off("data", onStdinData);
        stdin.off("end", onStdinEnd);
        pauseStdin();
      }
    };

    const flushStdin = (): void => {
      if (settled || ws.readyState !== 1 || flushingStdin) return;
      flushingStdin = true;
      try {
        while (!settled && ws.readyState === 1 && stdinQueue.length > 0) {
          const availableCredit = stdinWindowLimit - stdinUnacked;
          if (availableCredit <= 0) {
            if (!stdinPaused) {
              stdinPaused = true;
              pauseStdin();
            }
            return;
          }
          const head = stdinQueue[0]!;
          const remaining = head.data.byteLength - head.offset;
          const chunkLen = Math.min(remaining, availableCredit, maxPayloadBytes);
          const chunk = head.data.subarray(head.offset, head.offset + chunkLen);
          stdinUnacked += chunkLen;
          head.offset += chunkLen;
          if (head.offset >= head.data.byteLength) {
            stdinQueue.shift();
          }
          ws.send(encodeChannelFrame(ClientFrame.stdin, streamId, chunk));
        }
        if (!settled && ws.readyState === 1 && stdinQueue.length === 0) {
          if (stdinEofPending && !stdinEofSent) {
            stdinEofSent = true;
            ws.send(encodeChannelFrame(ClientFrame.stdinEof, streamId));
          } else if (stdinPaused && stdinWindowLimit - stdinUnacked > 0) {
            stdinPaused = false;
            resumeStdin();
          }
        }
      } finally {
        flushingStdin = false;
      }
    };

    const finish = (result: SandboxShellResult): void => {
      if (settled) return;
      settled = true;
      detachAll();
      try {
        ws.close(1000, "done");
      } catch {
        // ignore close errors on already-closing socket
      }
      resolve(result);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      detachAll();
      try {
        ws.close(4000, "client_error");
      } catch {
        // ignore close errors
      }
      reject(error);
    };

    const onStdinData = (chunk: Buffer | string): void => {
      if (settled) return;
      const bytes =
        typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
      if (bytes.byteLength > 0) {
        stdinQueue.push({ data: bytes, offset: 0 });
        flushStdin();
      }
    };

    const onStdinEnd = (): void => {
      if (settled) return;
      stdinEofPending = true;
      flushStdin();
    };

    ws.addEventListener("open", () => {
      if (settled) return;
      try {
        const execReq: Record<string, unknown> = { argv };
        if (typeof cwd === "string" && cwd.length > 0) {
          execReq.cwd = cwd;
        }
        if (execEnv !== undefined) {
          execReq.env = execEnv;
        }
        if (
          typeof timeoutSeconds === "number" &&
          Number.isFinite(timeoutSeconds) &&
          timeoutSeconds > 0
        ) {
          execReq.timeoutSeconds = timeoutSeconds;
        }
        if (usePty) {
          const ptySpec: ChannelPtySpec = {
            cols: lastSentCols,
            rows: lastSentRows,
            term: ptyTerm,
          };
          execReq.pty = ptySpec;
        }
        ws.send(
          encodeChannelFrame(
            ClientFrame.exec,
            streamId,
            new TextEncoder().encode(JSON.stringify(execReq)),
          ),
        );
        execSent = true;
        if (usePty) {
          enterRawMode();
          if (stdoutStream !== null) {
            resizeListenerAttached = addListenerSafe(stdoutStream, "resize", onResize);
          }
          if (signalSource !== null) {
            sigwinchAttached = addListenerSafe(signalSource, "SIGWINCH", onResize);
          }
        }
        if (signalSource !== null) {
          sigintAttached = addListenerSafe(signalSource, "SIGINT", onSigint);
        }
        if (stdin) {
          stdinAttached = true;
          stdin.on("data", onStdinData);
          stdin.on("end", onStdinEnd);
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("message", (event: unknown) => {
      if (settled) return;
      const eventObj = asObject(event);
      const raw = eventObj !== undefined ? ownField(eventObj, "data") : undefined;
      const bytes = toBytes(raw);
      if (!bytes) return;
      let frame: ChannelFrame;
      try {
        frame = decodeChannelFrame(bytes);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (frame.type === ServerFrame.hello || frame.type === ServerFrame.started) {
        let info: Record<string, unknown>;
        try {
          info = parseJsonObject(frame.payload);
        } catch {
          return;
        }
        const serverStdinWindow = positiveSafeInt(ownField(info, "stdinWindowBytes"));
        if (serverStdinWindow !== undefined) {
          stdinWindowLimit = Math.min(stdinWindowLimit, serverStdinWindow);
        }
        const serverMaxPayload = positiveSafeInt(ownField(info, "maxPayloadBytes"));
        if (serverMaxPayload !== undefined) {
          maxPayloadBytes = Math.min(maxPayloadBytes, serverMaxPayload);
        }
        flushStdin();
      } else if (frame.type === ServerFrame.window) {
        if (frame.stream !== streamId) return;
        if (frame.payload.byteLength !== 4) {
          fail(
            new SandboxShellError("Sandbox channel window frame must carry a 4-byte credit grant."),
          );
          return;
        }
        const grant = new DataView(
          frame.payload.buffer,
          frame.payload.byteOffset,
          frame.payload.byteLength,
        ).getUint32(0, false);
        stdinUnacked = Math.max(0, stdinUnacked - grant);
        flushStdin();
      } else if (frame.type === ServerFrame.stdout) {
        if (!jsonOut && frame.payload.byteLength > 0) {
          options.writeStdout(frame.payload);
        }
        if (frame.payload.byteLength > 0 && ws.readyState === 1) {
          ws.send(encodeWindowGrant(frame.stream, frame.payload.byteLength));
        }
      } else if (frame.type === ServerFrame.stderr) {
        if (!jsonOut && frame.payload.byteLength > 0) {
          options.writeStderr(frame.payload);
        }
        if (frame.payload.byteLength > 0 && ws.readyState === 1) {
          ws.send(encodeWindowGrant(frame.stream, frame.payload.byteLength));
        }
      } else if (frame.type === ServerFrame.exit) {
        let info: Record<string, unknown>;
        try {
          info = parseJsonObject(frame.payload);
        } catch {
          info = {};
        }
        const rawExitCode = ownField(info, "exitCode");
        const exitCode =
          typeof rawExitCode === "number" && Number.isInteger(rawExitCode) ? rawExitCode : 1;
        const rawSignal = ownField(info, "signal");
        const signal = typeof rawSignal === "string" ? rawSignal : undefined;
        const rawDurationMs = ownField(info, "durationMs");
        const durationMs = typeof rawDurationMs === "number" ? rawDurationMs : undefined;
        finish({
          exitCode,
          ...(signal !== undefined ? { signal } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      } else if (frame.type === ServerFrame.error) {
        let info: Record<string, unknown>;
        try {
          info = parseJsonObject(frame.payload);
        } catch {
          info = {};
        }
        const rawMessage = ownField(info, "message");
        const rawCode = ownField(info, "code");
        const code =
          typeof rawCode === "string" && rawCode.trim().length > 0
            ? sanitizeErrorText(rawCode, sessionSecrets)
            : undefined;
        const message =
          typeof rawMessage === "string" && rawMessage.trim().length > 0
            ? sanitizeErrorText(rawMessage, sessionSecrets)
            : code !== undefined
              ? code
              : "Sandbox channel error.";
        fail(new SandboxShellError(message, undefined, code));
      }
    });

    ws.addEventListener("error", () => {
      fail(new SandboxShellError("Sandbox shell WebSocket connection failed."));
    });

    ws.addEventListener("close", (event: unknown) => {
      if (settled) return;
      const eventObj = asObject(event);
      const rawCode = eventObj !== undefined ? ownField(eventObj, "code") : undefined;
      const rawReason = eventObj !== undefined ? ownField(eventObj, "reason") : undefined;
      const code = typeof rawCode === "number" ? rawCode : 1006;
      const reason =
        typeof rawReason === "string" && rawReason.trim().length > 0
          ? sanitizeErrorText(rawReason, sessionSecrets)
          : "";
      fail(
        new SandboxShellError(
          `Sandbox shell closed unexpectedly (${code}${reason ? `: ${reason}` : ""}).`,
        ),
      );
    });
  });
}
