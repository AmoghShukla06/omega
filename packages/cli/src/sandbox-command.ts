import { readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import {
  DAYTONA_API_KEY_VARIABLE,
  DAYTONA_OWNER_LABEL,
  DAYTONA_OWNER_VALUE,
  E2B_API_KEY_VARIABLE,
  E2B_OWNER_METADATA_KEY,
  E2B_OWNER_METADATA_VALUE,
  MODAL_OWNER_LABEL,
  MODAL_OWNER_VALUE,
  MODAL_TOKEN_ID_VARIABLE,
  MODAL_TOKEN_SECRET_VARIABLE,
  OMEGA_FI_API_KEY_VARIABLE,
  OMEGA_FI_SECRET_KEY_VARIABLE,
  OMEGA_SANDBOX_API_KEY_VARIABLE,
  OMEGA_SANDBOX_BASE_URL_VARIABLE
} from "@omega/sandbox-hosted-provider";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import { cutForDisplay } from "./display-cut.js";
import { runSandboxShell, SandboxShellError, type SignalEventSource, type TerminalResizeSource } from "./sandbox-shell.js";
import { isPathSegment } from "./path-segment.js";

type Provider = "e2b" | "daytona" | "omega" | "modal";
export interface SandboxCommandIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly stdin?: NodeJS.ReadableStream | null; readonly stdoutStream?: TerminalResizeSource | null; readonly signalSource?: SignalEventSource | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Control-plane overrides for loopback fixtures; no public override flag. */
  readonly apiUrls?: Readonly<Partial<Record<Provider, string>>>;
  readonly timeoutMs?: number;
}
export const SANDBOX_COMMAND_USAGE = [
  "omega sandbox list [--provider omega|modal|e2b|daytona] [--metadata <key=value>]... [--json]",
  "omega sandbox create [--provider omega|modal|e2b|daytona] [--name <name>] [--template <tpl>] [--image <imgId>] [--size small|medium|large|xl] [--gpu T4|L4|A10G|L40S|A100|H100] [--network none|egress|open] [--idle-ttl <sec>] [--metadata <key=value>]... [--json]",
  "omega sandbox info <sandboxId> [--provider omega|modal|e2b|daytona] [--json]",
  "omega sandbox exec <sandboxId> [--provider omega|modal] [--cwd <dir>] [--timeout <sec>] [--json] -- <cmd...>",
  "omega sandbox shell <sandboxId> [--cmd <command>] [--cwd <dir>] [--tty|-t|--no-tty] [--provider omega] [--json]",
  "omega sandbox code <sandboxId> --code <snippet> [--lang python|js|bash] [--context <id>] [--provider omega] [--json]",
  "omega sandbox processes list|start|logs|stop <sandboxId> [processId] [--cmd <command>] [--provider omega] [--json]",
  "omega sandbox auth-proxy list|set <sandboxId> [--host <pattern>] [--secret-ref <ref>] [--scheme bearer|header|aws_sigv4] [--provider omega] [--json]",
  "omega sandbox pause|hibernate|resume <sandboxId> [--provider omega] [--json]",
  "omega sandbox resize <sandboxId> [--cpu <vcpus>] [--memory <mb>] [--gpu T4|L4|A10G|L40S|A100|H100|none] [--provider omega] [--json]",
  "omega sandbox fork <sandboxId> [--provider omega] [--snapshot <snapId>] [--count <1..10>] [--name <name>] [--json]",
  "omega sandbox snapshot create|list|restore|delete <sandboxId> [snapshotId] [--provider omega|modal] [--name <name>] [--json]",
  "omega sandbox files ls|read|write|upload|download|rm <sandboxId> [path] [destPath] [--provider omega] [--content <text>] [--recursive] [--json]",
  "omega sandbox image build|list|push|tag|warm|delete [imageId] [--name <name>] [--dockerfile <path>] [--base <ref>] [--tag <tag>] [--warm <n>] [--gpu] [--provider omega] [--json]",
  "omega sandbox warm-pool [--provider omega] [--json]",
  "omega sandbox metrics|logs <sandboxId> [--provider omega] [--cursor <cursor>] [--json]",
  "omega sandbox templates [--provider omega] [--json]",
  "omega sandbox ports <sandboxId> [--port <1..65535>] [--provider omega|modal|e2b|daytona] [--json]",
  "omega sandbox tunnel <sandboxId> --port <1..65535> [--provider omega|modal|e2b|daytona] [--json]",
  "omega sandbox stop <sandboxId> [--provider omega|modal|e2b|daytona] --yes [--json]"
];

class UsageError extends Error {}
class RemoteError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) { super(message); }
}

function requireUsage(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function requireReply(ok: unknown, message = "Invalid sandbox service response."): asserts ok { if (!ok) throw new RemoteError(message); }
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? ownField(value, key) : undefined;
}

const validHostedId = (value: unknown): value is string =>
  typeof value === "string" && regExpTest(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}(?![\s\S])/, value);
const validOmegaId = (value: unknown): value is string =>
  typeof value === "string" && (
    regExpTest(/^sbx_[0-9a-f]{24}(?![\s\S])/, value) ||
    regExpTest(/^agent-task-[a-zA-Z0-9._-]{1,120}(?![\s\S])/, value) ||
    validHostedId(value)
  );
const validModalId = (value: unknown): value is string =>
  typeof value === "string" && regExpTest(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?![\s\S])/, value);

function validIdForProvider(value: unknown, provider: Provider | undefined): value is string {
  if (provider === "omega") return validOmegaId(value);
  if (provider === "modal") return validModalId(value);
  return validHostedId(value);
}

const validDomain = (value: unknown): value is string => typeof value === "string" && value.length <= 253
  && regExpTest(/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}(?![\s\S])/, value);

function safeUrl(raw: string, loopbackAllowed: boolean): URL {
  const url = new URL(raw);
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
  if (!(url.protocol === "https:" || (loopbackAllowed && loopback && url.protocol === "http:"))
    || url.username || url.password || raw.includes("?") || raw.includes("#") || raw.includes("@") || regExpTest(/[\s\p{C}]/u, raw)) throw new Error("Invalid URL");
  return url;
}

function safeWorkspacePath(raw: string): string {
  requireUsage(raw.length <= 1024 && !raw.includes("\0") && !raw.includes("..") && !regExpTest(/[\r\n]/u, raw), "Invalid sandbox file path.");
  return regExpReplace(raw, /^\/+/, "");
}

/** Whether a workspace path names something below the workspace root: one made only of "" and "." parts is the root itself. */
function namesFile(rel: string): boolean {
  return rel.split("/").some((part) => part !== "" && part !== ".");
}

interface Config {
  provider: Provider;
  key: string;
  secondaryKey?: string;
  redactKeys?: readonly string[];
  base: string;
  domain: string;
  timeoutMs: number;
  workspaceId?: string;
  organizationId?: string;
}
interface Row { id: string; provider: Provider; state: string; startedAt?: string; metadata?: Record<string, string> }

function authHeaders(config: Config): Record<string, string> {
  if (config.provider === "e2b") return { "X-API-Key": config.key };
  if (config.provider === "daytona") return { Authorization: `Bearer ${config.key}` };
  if (config.provider === "modal") return { "X-Modal-Token-Id": config.key, "X-Modal-Token-Secret": ownField(config, "secondaryKey") ?? "" };
  const workspaceId = ownField(config, "workspaceId");
  const organizationId = ownField(config, "organizationId");
  const secondaryKey = ownField(config, "secondaryKey");
  const extra: Record<string, string> = {
    ...(workspaceId !== undefined ? { "x-omega-workspace": workspaceId, "X-Workspace-Id": workspaceId } : {}),
    ...(organizationId !== undefined ? { "x-omega-org": organizationId, "X-Organization-Id": organizationId } : {})
  };
  if (secondaryKey !== undefined) {
    return { "X-Api-Key": config.key, "X-Secret-Key": secondaryKey, ...extra };
  }
  return { Authorization: `Bearer ${config.key}`, ...extra };
}

function shellQuote(arg: string): string {
  if (arg.length > 0 && regExpTest(/^[a-zA-Z0-9_./:@%+=,-]+(?![\s\S])/, arg)) return arg;
  return `'${splitLiteral(arg, "'").join("'\\''")}'`;
}

const MAX_ERROR_BODY_BYTES = 65_536;

function sanitizeRemoteErrorText(config: Config, raw: string): string {
  const configured = ownField(config, "redactKeys");
  const secondary = ownField(config, "secondaryKey");
  const keys = configured !== undefined
    ? configured
    : [config.key, ...(typeof secondary === "string" && secondary.length > 0 ? [secondary] : [])].filter((k) => k.length > 0);
  const redacted = keys.reduce((acc, key) => splitLiteral(acc, key).join("[redacted]"), raw);
  const cleaned = regExpReplace(regExpReplace(redacted, /[\p{C}\p{Zl}\p{Zp}]/gu, " "), /\s+/g, " ").trim();
  return cutForDisplay(cleaned, 512);
}

async function readRemoteError(config: Config, response: Response): Promise<RemoteError> {
  const status = response.status;
  if (status < 400 || response.body === null) {
    await response.body?.cancel();
    return new RemoteError(`Sandbox service returned HTTP ${status}.`, status);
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
    // Ignore body read failures and fall back to status-only error.
  } finally {
    reader.releaseLock();
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return new RemoteError(`Sandbox service returned HTTP ${status}.`, status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return new RemoteError(`Sandbox service returned HTTP ${status}.`, status);
  }
  const errObj = field(parsed, "error");
  const rawCode = field(errObj, "code") ?? field(parsed, "code");
  const rawMessage = field(errObj, "message")
    ?? field(parsed, "message")
    ?? field(parsed, "detail")
    ?? field(parsed, "reason")
    ?? (typeof errObj === "string" ? errObj : undefined);
  const code = typeof rawCode === "string" && rawCode.trim().length > 0
    ? sanitizeRemoteErrorText(config, rawCode)
    : undefined;
  const message = typeof rawMessage === "string" && rawMessage.trim().length > 0
    ? sanitizeRemoteErrorText(config, rawMessage)
    : undefined;
  if (code !== undefined && message !== undefined) {
    return new RemoteError(`Sandbox service returned HTTP ${status} (${code}): ${message}`, status, code);
  }
  if (message !== undefined) {
    return new RemoteError(`Sandbox service returned HTTP ${status}: ${message}`, status, code);
  }
  if (code !== undefined) {
    return new RemoteError(`Sandbox service returned HTTP ${status} (${code}).`, status, code);
  }
  return new RemoteError(`Sandbox service returned HTTP ${status}.`, status);
}

async function requestExecStream(
  config: Config,
  path: string,
  payload: unknown,
  onChunk?: (stream: "stdout" | "stderr", data: string) => void
): Promise<{ exitCode: number; stdout: string; stderr: string; streamed: boolean }> {
  try {
    const response = await fetch(`${config.base}${path}`, {
      method: "POST",
      headers: {
        ...authHeaders(config),
        "Content-Type": "application/json",
        Accept: config.provider === "modal"
          ? "application/x-ndjson, application/json"
          : "text/event-stream, application/json"
      },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(config.timeoutMs)
    });
    if (!response.ok) {
      throw await readRemoteError(config, response);
    }
    const ct = (response.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/event-stream") && response.body !== null) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = "", currentEvent = "message", dataLines: string[] = [];
      let stdout = "", stderr = "", exitCode = 0, totalBytes = 0;
      const flush = (): void => {
        if (dataLines.length === 0) { currentEvent = "message"; return; }
        const rawData = dataLines.join("\n");
        dataLines = [];
        let parsed: unknown;
        try { parsed = JSON.parse(rawData) as unknown; } catch { parsed = undefined; }
        const ev = currentEvent;
        currentEvent = "message";
        if (ev === "stdout" || ev === "stderr") {
          const chunk = typeof field(parsed, "data") === "string"
            ? (field(parsed, "data") as string)
            : typeof field(parsed, "chunk") === "string"
              ? (field(parsed, "chunk") as string)
              : rawData;
          if (ev === "stdout") stdout += chunk;
          else stderr += chunk;
          if (chunk.length > 0) onChunk?.(ev, chunk);
        } else if (ev === "exit") {
          const code = field(parsed, "exitCode");
          if (typeof code === "number") exitCode = code;
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > 4194304) { await reader.cancel(); throw new RemoteError("Sandbox exec stream exceeds 4 MiB."); }
          buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = regExpReplace(buf.slice(0, nl), /\r$/, "");
            buf = buf.slice(nl + 1);
            if (line.length === 0) flush();
            else if (line.startsWith("event:")) currentEvent = line.slice("event:".length).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trimStart());
            nl = buf.indexOf("\n");
          }
        }
        buf += decoder.decode();
        if (buf.trim().length > 0) {
          for (const line of splitLiteral(buf, "\n")) {
            const cleanLine = regExpReplace(line, /\r$/, "");
            if (cleanLine.startsWith("event:")) currentEvent = cleanLine.slice("event:".length).trim();
            else if (cleanLine.startsWith("data:")) dataLines.push(cleanLine.slice("data:".length).trimStart());
          }
        }
        flush();
      } finally {
        reader.releaseLock();
      }
      return { exitCode, stdout, stderr, streamed: true };
    }
    if (ct.includes("ndjson") && response.body !== null) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = "", stdout = "", stderr = "", exitCode = 0, totalBytes = 0;
      const processLine = (line: string): void => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return;
        let parsed: unknown;
        try { parsed = JSON.parse(trimmed) as unknown; } catch { return; }
        const st = field(parsed, "stream");
        const data = field(parsed, "data");
        if ((st === "stdout" || st === "stderr") && typeof data === "string") {
          if (st === "stdout") stdout += data;
          else stderr += data;
          if (data.length > 0) onChunk?.(st, data);
        }
        const code = field(parsed, "exit_code") ?? field(parsed, "exitCode");
        if (typeof code === "number") exitCode = code;
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > 4194304) { await reader.cancel(); throw new RemoteError("Sandbox exec stream exceeds 4 MiB."); }
          buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            processLine(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
          }
        }
        buf += decoder.decode();
        if (buf.trim().length > 0) processLine(buf);
      } finally {
        reader.releaseLock();
      }
      return { exitCode, stdout, stderr, streamed: true };
    }
    const raw = await response.text();
    const body = raw.length === 0 ? {} : (JSON.parse(raw) as unknown);
    const rec = field(body, "exec") ?? body;
    const code = field(rec, "exitCode") ?? field(rec, "exit_code");
    const stdout = String(field(rec, "stdout") ?? "");
    const stderr = String(field(rec, "stderr") ?? "");
    return { exitCode: typeof code === "number" ? code : 0, stdout, stderr, streamed: false };
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError("Sandbox request failed, timed out, or returned invalid JSON.");
  }
}

async function request(
  config: Config,
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  payload?: unknown
): Promise<{ body: unknown; next: string | null }> {
  try {
    const headers: Record<string, string> = {
      ...authHeaders(config),
      ...(payload === undefined ? {} : { "Content-Type": "application/json" })
    };
    const response = await fetch(`${config.base}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      redirect: "manual",
      signal: AbortSignal.timeout(config.timeoutMs)
    });
    if (!response.ok) {
      throw await readRemoteError(config, response);
    }
    const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
    if (reader) try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > 1048576) { await reader.cancel(); throw new RemoteError("Sandbox response exceeds 1 MiB."); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const raw = Buffer.concat(chunks).toString("utf8");
    return {
      body: method === "DELETE" ? undefined : raw.length === 0 ? {} : (JSON.parse(raw) as unknown),
      next: response.headers.get("x-next-token")
    };
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError("Sandbox request failed, timed out, or returned invalid JSON.");
  }
}

function owned(value: unknown, provider: Provider): boolean {
  if (provider === "omega") return value !== null && typeof value === "object";
  if (provider === "modal") {
    const labels = field(value, "labels");
    return labels === undefined || field(labels, MODAL_OWNER_LABEL) === MODAL_OWNER_VALUE;
  }
  return provider === "e2b" ? field(field(value, "metadata"), E2B_OWNER_METADATA_KEY) === E2B_OWNER_METADATA_VALUE
    : field(field(value, "labels"), DAYTONA_OWNER_LABEL) === DAYTONA_OWNER_VALUE;
}

/** A `key=value` label filter or label for `--metadata`. */
export interface MetadataPair { readonly key: string; readonly value: string }

export function parseMetadataPair(raw: string): MetadataPair {
  const eq = raw.indexOf("=");
  const key = eq > 0 ? raw.slice(0, eq) : "", value = eq > 0 ? raw.slice(eq + 1) : "";
  requireUsage(
    regExpTest(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}(?![\s\S])/, key) && value.length > 0 && value.length <= 512 && !regExpTest(/[\p{C}\p{Zl}\p{Zp}]/u, value),
    "Metadata must be key=value with a key of letters, digits, '_', '.', ':', '/' or '-' and a non-empty value."
  );
  return { key, value };
}

/** Labels live under `metadata` on Omega and E2B, and under `labels` on Daytona and Modal. */
function hasMetadata(item: unknown, provider: Provider, pairs: readonly MetadataPair[]): boolean {
  const labels = field(item, provider === "omega" || provider === "e2b" ? "metadata" : "labels");
  return pairs.every((pair) => field(labels, pair.key) === pair.value);
}

/** The string labels of an Omega sandbox row, cleaned for display; undefined when the server sent none. */
function rowMetadata(item: unknown, clean: (text: string) => string): Record<string, string> | undefined {
  const raw = field(item, "metadata");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string").map(([k, v]) => [clean(k), clean(v)]));
}

/**
 * The server filters Omega sandboxes by `?metadata=key=value`; every provider is also checked here, so an
 * older server that ignores the query, or a provider listed without a server-side filter, never widens the result.
 */
async function list(config: Config, clean: (text: string) => string, filter: readonly MetadataPair[] = []): Promise<Row[]> {
  const matches = (item: unknown): boolean => hasMetadata(item, config.provider, filter);
  if (config.provider === "omega") {
    const query = filter.length === 0 ? "" : `?${filter.map((pair) => `metadata=${encodeURIComponent(`${pair.key}=${pair.value}`)}`).join("&")}`;
    const { body } = await request(config, `/workspace/sandboxes${query}`);
    const items = field(body, "sandboxes");
    requireReply(Array.isArray(items));
    const rows: Row[] = [];
    for (const item of items) {
      if (!matches(item)) continue;
      const id = field(item, "id"), state = field(item, "state"), startedAt = field(item, "createdAt") ?? field(item, "startedAt");
      requireReply(validOmegaId(id) && typeof state === "string" && state.length > 0);
      requireReply(startedAt === undefined || startedAt === null || typeof startedAt === "string");
      const labels = rowMetadata(item, clean);
      rows.push({ id: clean(id), provider: "omega", state: clean(state), ...(typeof startedAt === "string" ? { startedAt: clean(startedAt) } : {}), ...(labels !== undefined ? { metadata: labels } : {}) });
    }
    return rows;
  }
  if (config.provider === "modal") {
    const { body } = await request(config, `/v1/sandboxes?label=${encodeURIComponent(`${MODAL_OWNER_LABEL}=${MODAL_OWNER_VALUE}`)}`);
    const items = Array.isArray(body) ? body : field(body, "sandboxes");
    requireReply(Array.isArray(items));
    const rows: Row[] = [];
    for (const item of items) {
      if (!owned(item, "modal") || !matches(item)) continue;
      const id = field(item, "sandbox_id") ?? field(item, "id");
      const state = field(item, "state") ?? field(item, "status");
      const startedAt = field(item, "created_at") ?? field(item, "startedAt");
      requireReply(validModalId(id) && typeof state === "string" && state.length > 0);
      requireReply(startedAt === undefined || startedAt === null || typeof startedAt === "string");
      rows.push({ id: clean(id), provider: "modal", state: clean(state), ...(typeof startedAt === "string" ? { startedAt: clean(startedAt) } : {}) });
    }
    return rows;
  }

  const route = config.provider === "e2b" ? `/v2/sandboxes?metadata=${encodeURIComponent(`${E2B_OWNER_METADATA_KEY}=${E2B_OWNER_METADATA_VALUE}`)}&state=running,paused`
    : `/sandbox?labels=${encodeURIComponent(JSON.stringify({ [DAYTONA_OWNER_LABEL]: DAYTONA_OWNER_VALUE }))}&includeErroredDeleted=true`;
  const rows: Row[] = [], tokens = new Set<string>(); let next: string | null = null;
  for (let page = 1; page <= 100; page++) {
    const suffix = config.provider === "e2b" ? next === null ? "" : `&nextToken=${encodeURIComponent(next)}` : `&page=${page}`;
    const response = await request(config, route + suffix), body = response.body;
    const items: unknown = Array.isArray(body) ? body : config.provider === "daytona" ? field(body, "items") : undefined;
    requireReply(Array.isArray(items));
    for (const item of items) {
      if (!owned(item, config.provider) || !matches(item)) continue;
      const id = field(item, config.provider === "e2b" ? "sandboxID" : "id"), state = field(item, "state"), startedAt = field(item, "startedAt");
      requireReply(validHostedId(id) && typeof state === "string" && state.length > 0);
      requireReply(startedAt === undefined || startedAt === null || typeof startedAt === "string");
      rows.push({ id: clean(id), provider: config.provider, state: clean(state), ...(typeof startedAt === "string" ? { startedAt: clean(startedAt) } : {}) });
    }
    if (config.provider === "e2b") {
      next = response.next;
      if (!next) return rows;
      requireReply(next.length <= 4096 && !tokens.has(next), "Invalid sandbox pagination token."); tokens.add(next);
    } else {
      const totalPages = field(body, "totalPages");
      if (totalPages === undefined) return rows;
      requireReply(typeof totalPages === "number" && Number.isSafeInteger(totalPages) && totalPages >= 0 && totalPages <= 100);
      if (page >= totalPages) return rows;
    }
  }
  throw new RemoteError("Sandbox listing exceeded 100 pages; no partial list was printed.");
}

async function tunnel(config: Config, id: string, port: number, keys: readonly string[]): Promise<string> {
  if (config.provider === "omega") {
    let serviceTarget = String(port);
    try {
      const { body: listed } = await request(config, `/workspace/sandboxes/${encodeURIComponent(id)}/services`);
      const services = field(listed, "services");
      if (Array.isArray(services)) {
        for (const entry of services) {
          if (field(entry, "port") === port) {
            const sid = field(entry, "id") ?? field(entry, "serviceId");
            if (typeof sid === "string" && isPathSegment(sid)) {
              serviceTarget = sid;
              break;
            }
          }
        }
      }
    } catch {
      // Fall back to direct port target when service listing is unavailable.
    }
    const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(id)}/services/${encodeURIComponent(serviceTarget)}/preview-token`, "POST", {});
    const value = field(body, "url") ?? field(field(body, "preview"), "url");
    requireReply(typeof value === "string" && value.length <= 4096, "Invalid sandbox public URL.");
    requireReply(!keys.some((key) => value.includes(key)), "Invalid sandbox public URL.");
    try { safeUrl(value, true); } catch { throw new RemoteError("Invalid sandbox public URL."); }
    return value;
  }
  if (config.provider === "modal") {
    const { body } = await request(config, `/v1/sandboxes/${encodeURIComponent(id)}/tunnels/${port}`);
    const value = field(body, "url");
    requireReply(typeof value === "string" && value.length <= 4096, "Invalid sandbox public URL.");
    requireReply(!keys.some((key) => value.includes(key)), "Invalid sandbox public URL.");
    try { safeUrl(value, false); } catch { throw new RemoteError("Invalid sandbox public URL."); }
    return value;
  }

  const path = `${config.provider === "e2b" ? "/sandboxes" : "/sandbox"}/${encodeURIComponent(id)}`;
  const { body } = await request(config, path);
  requireReply(owned(body, config.provider), "Sandbox is not owned by Omega.");
  requireReply(field(body, config.provider === "e2b" ? "sandboxID" : "id") === id, "Sandbox identity does not match.");
  let value: unknown;
  if (config.provider === "e2b") {
    const domain = field(body, "domain") ?? config.domain;
    requireReply(validDomain(domain)); value = `https://${port}-${id}.${domain}`;
  } else value = field((await request(config, `${path}/ports/${port}/preview-url`)).body, "url");
  requireReply(typeof value === "string" && value.length <= 4096, "Invalid sandbox public URL.");
  const url = value;
  requireReply(!keys.some((key) => url.includes(key)), "Invalid sandbox public URL.");
  try { safeUrl(url, false); } catch { throw new RemoteError("Invalid sandbox public URL."); }
  return url;
}

async function stop(config: Config, id: string): Promise<void> {
  if (config.provider === "omega") {
    try {
      await request(config, `/workspace/sandboxes/${encodeURIComponent(id)}`, "DELETE");
      return;
    } catch (error) {
      if (error instanceof RemoteError && Object.hasOwn(error, "status") && ownField(error, "status") === 404) {
        throw new RemoteError("Sandbox not found (HTTP 404).");
      }
      throw error;
    }
  }
  if (config.provider === "modal") {
    const path = `/v1/sandboxes/${encodeURIComponent(id)}`;
    let body: unknown;
    try { body = (await request(config, path)).body; }
    catch (error) {
      if (error instanceof RemoteError && Object.hasOwn(error, "status") && ownField(error, "status") === 404) {
        throw new RemoteError("Sandbox not found (HTTP 404).");
      }
      throw error;
    }
    requireReply(owned(body, "modal"), "Sandbox is not owned by Omega.");
    requireReply((field(body, "sandbox_id") ?? field(body, "id")) === id, "Sandbox identity does not match.");
    await request(config, path, "DELETE");
    return;
  }

  const path = `${config.provider === "e2b" ? "/sandboxes" : "/sandbox"}/${encodeURIComponent(id)}`;
  let body: unknown;
  try { body = (await request(config, path)).body; }
  catch (error) {
    if (error instanceof RemoteError && Object.hasOwn(error, "status") && ownField(error, "status") === 404) throw new RemoteError("Sandbox not found (HTTP 404).");
    throw error;
  }
  requireReply(owned(body, config.provider), "Sandbox is not owned by Omega.");
  requireReply(field(body, config.provider === "e2b" ? "sandboxID" : "id") === id, "Sandbox identity does not match.");
  await request(config, path, "DELETE");
}

type Action =
  | "list" | "tunnel" | "ports" | "stop" | "create" | "info" | "exec"
  | "code" | "processes" | "auth-proxy" | "image" | "warm-pool"
  | "pause" | "hibernate" | "resume" | "resize" | "fork" | "snapshot"
  | "files" | "metrics" | "logs" | "templates" | "shell";

const ACTIONS: ReadonlySet<string> = new Set<Action>([
  "list", "tunnel", "ports", "stop", "create", "info", "exec",
  "code", "processes", "auth-proxy", "image", "warm-pool",
  "pause", "hibernate", "resume", "resize", "fork", "snapshot",
  "files", "metrics", "logs", "templates", "shell"
]);

function allowedFlagsFor(action: Action): readonly string[] {
  const base = ["--provider", "--json"];
  switch (action) {
    case "list": return [...base, "--metadata"];
    case "tunnel":
    case "ports": return [...base, "--port"];
    case "stop": return [...base, "--yes"];
    case "create": return [...base, "--name", "--template", "--image", "--size", "--gpu", "--network", "--idle-ttl", "--metadata"];
    case "info": return base;
    case "exec": return [...base, "--cwd", "--timeout"];
    case "code": return [...base, "--code", "--lang", "--context", "--timeout"];
    case "processes": return [...base, "--cmd", "--cwd", "--signal"];
    case "auth-proxy": return [...base, "--host", "--secret-ref", "--scheme", "--header"];
    case "image": return [...base, "--name", "--dockerfile", "--base", "--tag", "--warm", "--gpu"];
    case "warm-pool": return base;
    case "pause":
    case "hibernate":
    case "resume": return base;
    case "resize": return [...base, "--cpu", "--memory", "--gpu"];
    case "fork": return [...base, "--snapshot", "--count", "--name"];
    case "snapshot": return [...base, "--name"];
    case "files": return [...base, "--content", "--recursive"];
    case "metrics": return base;
    case "logs": return [...base, "--cursor"];
    case "templates": return base;
    case "shell": return [...base, "--cmd", "--cwd", "--tty", "-t", "--no-tty"];
  }
}

const BOOLEAN_FLAGS = new Set(["--json", "--yes", "--recursive", "--gpu", "--tty", "-t", "--no-tty"]);

const SANDBOX_HELP_FOOTER =
  "Only Omega-owned hosted sandboxes. Set FUTUREAGI_OMEGA_API_KEY + OMEGA_BASE_URL (or FI_API_KEY/FI_SECRET_KEY), MODAL_TOKEN_ID + MODAL_TOKEN_SECRET, E2B_API_KEY and/or DAYTONA_API_KEY. Tunnel and stop need --provider when multiple providers are configured. Stop requires --yes. Requests time out after 30 seconds.";

const SANDBOX_HELP_FLAG_VALUES = new Set([
  "--provider", "--name", "--template", "--image", "--size", "--gpu", "--network", "--idle-ttl",
  "--port", "--cwd", "--timeout", "--code", "--lang", "--context", "--cmd", "--signal", "--host",
  "--secret-ref", "--scheme", "--header", "--cpu", "--memory", "--snapshot", "--count", "--content",
  "--dockerfile", "--base", "--tag", "--warm", "--cursor"
]);

function sandboxUsageLineMatchesAction(line: string, action: Action): boolean {
  const parts = line.split(" ");
  const token = parts[2];
  return token !== undefined && splitLiteral(token, "|").includes(action);
}

function sandboxHelpActionTarget(args: readonly string[]): Action | undefined {
  if (args[0] === "help") {
    const sub = args[1];
    return sub !== undefined && ACTIONS.has(sub) ? (sub as Action) : undefined;
  }
  const stopAt = args.indexOf("--");
  const head = stopAt === -1 ? args : args.slice(0, stopAt);
  for (let i = 0; i < head.length; i++) {
    const arg = head[i]!;
    if (arg === "--help" || arg === "-h") continue;
    if (arg.startsWith("-")) {
      if (SANDBOX_HELP_FLAG_VALUES.has(arg) && !arg.includes("=")) i++;
      continue;
    }
    return ACTIONS.has(arg) ? (arg as Action) : undefined;
  }
  return undefined;
}

function renderSandboxHelp(args: readonly string[]): string {
  const action = sandboxHelpActionTarget(args);
  if (action === undefined) {
    return `${SANDBOX_COMMAND_USAGE.join("\n")}\n${SANDBOX_HELP_FOOTER}\n`;
  }
  const usageLines = SANDBOX_COMMAND_USAGE.filter((line) => sandboxUsageLineMatchesAction(line, action));
  const flags = allowedFlagsFor(action).join(", ");
  return `${usageLines.join("\n")}\nAllowed flags: ${flags}\n${SANDBOX_HELP_FOOTER}\n`;
}

export async function sandboxCommand(args: readonly string[], io: SandboxCommandIo = {}): Promise<number> {
  const out = ownField(io, "stdout") ?? ((text: string) => void process.stdout.write(text));
  const sep = args.indexOf("--");
  const headForHelp = sep === -1 ? args : args.slice(0, sep);
  if (!args.length || args[0] === "help" || headForHelp.includes("--help") || headForHelp.includes("-h")) {
    out(renderSandboxHelp(args));
    return 0;
  }
  let jsonOut = false;
  try {
    const rawAction = args[0]!;
    requireUsage(ACTIONS.has(rawAction), "Unknown sandbox action.");
    const action = rawAction as Action;

    // For `exec`, split at `--` so command arguments after `--` are passed verbatim.
    const sepIdx = action === "exec" ? args.indexOf("--") : -1;
    const headArgs = sepIdx === -1 ? args.slice(1) : args.slice(1, sepIdx);
    const execCmdArgs = sepIdx === -1 ? [] : args.slice(sepIdx + 1);

    const allowedFlags = allowedFlagsFor(action);
    const options = new Map<string, string>(), positional: string[] = [], metadataRaw: string[] = [];
    for (let i = 0; i < headArgs.length; i++) {
      const arg = headArgs[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireUsage(allowedFlags.includes(arg) && (arg === "--metadata" || !options.has(arg)), "Unknown or repeated sandbox option.");
      const isBoolFlag = BOOLEAN_FLAGS.has(arg) && !((action === "create" || action === "resize") && arg === "--gpu");
      const value = isBoolFlag ? "true" : headArgs[++i];
      requireUsage(value !== undefined && value.length > 0 && (arg === "--content" || arg === "--code" || arg === "--cmd" || !value.startsWith("-")), "Missing sandbox option value.");
      if (arg === "--metadata") metadataRaw.push(value); else options.set(arg, value);
    }

    // `--metadata key=value` may repeat; a sandbox must carry every pair. A key given twice is a usage error.
    const metadata = metadataRaw.map(parseMetadataPair);
    requireUsage(metadata.length <= 32 && new Set(metadata.map((pair) => pair.key)).size === metadata.length, "Repeat --metadata with distinct keys (at most 32).");

    const selectedRaw = options.get("--provider");
    requireUsage(
      selectedRaw === undefined || selectedRaw === "e2b" || selectedRaw === "daytona" || selectedRaw === "omega" || selectedRaw === "modal",
      "Provider must be omega, modal, e2b, or daytona."
    );
    const selected = selectedRaw as Provider | undefined;

    // Validate positional counts early before any credential or network lookup.
    if (action === "list" || action === "create" || action === "templates" || action === "warm-pool") {
      requireUsage(positional.length === 0, "Wrong number of sandbox arguments.");
    } else if (action === "tunnel" || action === "ports" || action === "stop" || action === "info" || action === "code" || action === "pause" || action === "hibernate" || action === "resume" || action === "resize" || action === "fork" || action === "metrics" || action === "logs" || action === "shell") {
      requireUsage(positional.length === 1, "Wrong number of sandbox arguments.");
    } else if (action === "exec") {
      requireUsage(positional.length === 1 && execCmdArgs.length >= 1, "Exec requires <sandboxId> -- <command...>.");
    } else if (action === "snapshot") {
      requireUsage(positional.length >= 2 && positional.length <= 3, "Snapshot requires create|list|restore|delete <sandboxId> [snapshotId].");
    } else if (action === "files") {
      requireUsage(positional.length >= 2 && positional.length <= 4, "Files requires ls|read|write|upload|download|rm <sandboxId> [path] [destPath].");
    } else if (action === "processes") {
      requireUsage(positional.length >= 2 && positional.length <= 3, "Processes requires list|start|logs|stop <sandboxId> [processId].");
    } else if (action === "auth-proxy") {
      requireUsage(positional.length === 2, "Auth-proxy requires list|set <sandboxId>.");
    } else if (action === "image") {
      requireUsage(positional.length >= 1 && positional.length <= 2, "Image requires build|list|push|tag|warm|delete [imageId].");
    }

    const env = ownField(io, "env") ?? process.env;
    const providers: readonly Provider[] = ["e2b", "daytona", "omega", "modal"];

    const credsFor = (provider: Provider): { key: string; secondaryKey?: string } | undefined => {
      if (provider === "e2b") {
        const k = ownField(env, E2B_API_KEY_VARIABLE)?.trim() ?? "";
        return k.length > 0 ? { key: k } : undefined;
      }
      if (provider === "daytona") {
        const k = ownField(env, DAYTONA_API_KEY_VARIABLE)?.trim() ?? "";
        return k.length > 0 ? { key: k } : undefined;
      }
      if (provider === "modal") {
        const id = ownField(env, MODAL_TOKEN_ID_VARIABLE)?.trim() ?? "";
        const sec = ownField(env, MODAL_TOKEN_SECRET_VARIABLE)?.trim() ?? "";
        return id.length > 0 && sec.length > 0 ? { key: id, secondaryKey: sec } : undefined;
      }
      const bearer = ownField(env, OMEGA_SANDBOX_API_KEY_VARIABLE)?.trim() ?? "";
      if (bearer.length > 0) return { key: bearer };
      const fiKey = ownField(env, OMEGA_FI_API_KEY_VARIABLE)?.trim() ?? "";
      const fiSec = ownField(env, OMEGA_FI_SECRET_KEY_VARIABLE)?.trim() ?? "";
      return fiKey.length > 0 && fiSec.length > 0 ? { key: fiKey, secondaryKey: fiSec } : undefined;
    };

    const omegaUrlPresent = (): boolean => {
      const overridden = field(ownField(io, "apiUrls"), "omega");
      if (typeof overridden === "string" && overridden.trim().length > 0) return true;
      const fromEnv = ownField(env, "OMEGA_SANDBOX_API_URL") ?? ownField(env, OMEGA_SANDBOX_BASE_URL_VARIABLE);
      return typeof fromEnv === "string" && fromEnv.trim().length > 0;
    };

    const configuredFor = (provider: Provider): boolean => {
      const creds = credsFor(provider);
      if (creds === undefined) return false;
      if (provider === "omega") return omegaUrlPresent();
      return true;
    };

    const active = providers.filter((provider) => (selected === undefined ? configuredFor(provider) : provider === selected));
    const singleProvider = selected ?? (active.length === 1 ? active[0] : undefined);

    // Validate IDs and action-specific flags BEFORE checking credentials so usage errors stay deterministic.
    const idPos = action === "snapshot" || action === "files" || action === "processes" || action === "auth-proxy" ? (positional[1] ?? "") : (positional[0] ?? "");
    const portText = options.get("--port") ?? "", port = Number(portText);
    if (action === "tunnel") {
      requireUsage(validIdForProvider(idPos, singleProvider) && regExpTest(/^[0-9]+(?![\s\S])/, portText) && Number.isInteger(port) && port >= 1 && port <= 65535, "Tunnel needs a valid sandbox ID and --port from 1 to 65535.");
    } else if (action === "ports") {
      requireUsage(validIdForProvider(idPos, singleProvider), "Ports needs a valid sandbox ID.");
      if (options.has("--port")) {
        requireUsage(regExpTest(/^[0-9]+(?![\s\S])/, portText) && Number.isInteger(port) && port >= 1 && port <= 65535, "Ports --port must be from 1 to 65535.");
      }
    } else if (action === "stop") {
      requireUsage(validIdForProvider(idPos, singleProvider), "Stop needs a valid sandbox ID.");
      requireUsage(options.has("--yes"), "Stopping a sandbox requires --yes.");
    } else if (action === "info" || action === "exec" || action === "code" || action === "processes" || action === "auth-proxy" || action === "pause" || action === "hibernate" || action === "resume" || action === "resize" || action === "fork" || action === "metrics" || action === "logs" || action === "snapshot" || action === "files" || action === "shell") {
      requireUsage(validIdForProvider(idPos, singleProvider), `Invalid sandbox ID for ${action}.`);
    }

    requireUsage(
      active.length > 0 && active.every((provider) => credsFor(provider) !== undefined),
      "Set FUTUREAGI_OMEGA_API_KEY + OMEGA_BASE_URL, MODAL_TOKEN_ID + MODAL_TOKEN_SECRET, E2B_API_KEY and/or DAYTONA_API_KEY for the selected providers."
    );
    requireUsage(action === "list" || active.length === 1, `Choose --provider omega, modal, e2b, or daytona for this ${action}.`);
    requireUsage(action !== "create" || metadata.length === 0 || active[0] === "omega", "Create --metadata is supported for --provider omega.");

    const timeoutMs = ownField(io, "timeoutMs") ?? 30000;
    requireUsage(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, "Invalid sandbox request timeout.");

    const keys = providers.flatMap((provider) => {
      const c = credsFor(provider);
      if (c === undefined) return [];
      return c.secondaryKey !== undefined ? [c.key, c.secondaryKey] : [c.key];
    }).filter((k) => k.length > 0);
    const redact = (text: string) => keys.reduce((result, key) => splitLiteral(result, key).join("[redacted]"), text);
    const clean = (text: string) => redact(cutForDisplay(regExpReplace(redact(text), /[\p{C}\p{Zl}\p{Zp}]/gu, " "), 4096));

    // Map all configs first: one invalid provider must never cause a partial request set.
    const configs: Config[] = active.map((provider) => {
      const domain = ownField(env, "E2B_DOMAIN") ?? "e2b.app";
      requireUsage(provider !== "e2b" || validDomain(domain), "Invalid E2B_DOMAIN.");
      const raw = field(ownField(io, "apiUrls"), provider) ?? (
        provider === "e2b" ? `https://api.${domain}`
          : provider === "daytona" ? (ownField(env, "DAYTONA_API_URL") ?? "https://app.daytona.io/api")
            : provider === "modal" ? (ownField(env, "MODAL_API_URL") ?? "https://api.modal.com")
              : (ownField(env, "OMEGA_SANDBOX_API_URL") ?? ownField(env, OMEGA_SANDBOX_BASE_URL_VARIABLE))
      );
      let base: string;
      try { requireUsage(typeof raw === "string" && raw.length > 0, "Invalid sandbox API URL."); base = regExpReplace(safeUrl(raw, true).href, /\/+$/, ""); }
      catch { throw new UsageError("Sandbox API URL must use HTTPS or loopback HTTP, without credentials, query or fragment."); }
      const creds = credsFor(provider)!;
      const ws = (ownField(env, "OMEGA_WORKSPACE_ID") ?? ownField(env, "FI_WORKSPACE_ID"))?.trim();
      const org = (ownField(env, "OMEGA_ORG_ID") ?? ownField(env, "FI_ORGANIZATION_ID"))?.trim();
      return {
        provider,
        key: creds.key,
        ...(creds.secondaryKey !== undefined ? { secondaryKey: creds.secondaryKey } : {}),
        redactKeys: keys,
        base,
        domain,
        timeoutMs,
        ...(ws ? { workspaceId: ws } : {}),
        ...(org ? { organizationId: org } : {})
      };
    });

    jsonOut = options.has("--json");

    if (action === "list") {
      const rows: Row[] = [];
      for (const config of configs) rows.push(...await list(config, clean, metadata));
      out(jsonOut ? `${JSON.stringify(rows)}\n` : rows.length ? `${rows.map((row) => {
        const labels = ownField(row, "metadata");
        const labelColumn = labels === undefined ? "" : `  ${Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(",") || "-"}`;
        return `${row.id}  ${row.provider}  ${row.state}  ${ownField(row, "startedAt") ?? "-"}${labelColumn}`;
      }).join("\n")}\n` : "(no Omega sandboxes)\n");
      return 0;
    }

    const config = configs[0]!;
    if (action === "stop") {
      await stop(config, idPos);
      out(jsonOut ? `${JSON.stringify({ id: clean(idPos), provider: config.provider, stopped: true })}\n` : `Stopped ${clean(idPos)}\n`);
      return 0;
    }
    if (action === "shell") {
      requireUsage(config.provider === "omega", "Sandbox shell is supported for --provider omega.");
      const headers = authHeaders(config);
      const shellCmd = options.get("--cmd");
      const shellCwd = options.get("--cwd");
      const wantTty = options.has("--tty") || options.has("-t");
      const wantNoTty = options.has("--no-tty");
      requireUsage(!(options.has("--tty") && options.has("-t")), "Unknown or repeated sandbox option.");
      requireUsage(!(wantTty && wantNoTty), "Cannot combine --tty/-t with --no-tty.");
      const ptyMode = wantTty ? true : wantNoTty ? false : undefined;
      const stdinOpt = ownField(io, "stdin");
      const stdinStream = stdinOpt !== undefined ? stdinOpt : process.stdin;
      const stdoutStreamOpt = ownField(io, "stdoutStream");
      const signalSourceOpt = ownField(io, "signalSource");
      const termEnv = ownField(env, "TERM");
      const stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
      const stderrDecoder = new TextDecoder("utf-8", { fatal: false });
      const writeStderrText = (textChunk: string): void => {
        if (textChunk.length === 0) return;
        const stderrWriter = ownField(io, "stderr");
        if (typeof stderrWriter === "function") stderrWriter(textChunk);
        else process.stderr.write(textChunk);
      };
      const flushDecoders = (): void => {
        if (jsonOut) return;
        const tailOut = stdoutDecoder.decode();
        if (tailOut.length > 0) out(tailOut);
        const tailErr = stderrDecoder.decode();
        if (tailErr.length > 0) writeStderrText(tailErr);
      };
      let result: Awaited<ReturnType<typeof runSandboxShell>>;
      try {
        result = await runSandboxShell({
          id: idPos,
          base: config.base,
          headers,
          ...(shellCmd !== undefined ? { cmd: shellCmd } : {}),
          ...(shellCwd !== undefined ? { cwd: shellCwd } : {}),
          ...(ptyMode !== undefined ? { pty: ptyMode } : {}),
          ...(typeof termEnv === "string" && termEnv.trim().length > 0 ? { term: termEnv } : {}),
          ...(stdoutStreamOpt !== undefined ? { stdoutStream: stdoutStreamOpt } : stdinStream === process.stdin ? { stdoutStream: process.stdout } : {}),
          ...(signalSourceOpt !== undefined ? { signalSource: signalSourceOpt } : stdinStream === process.stdin ? { signalSource: process } : {}),
          timeoutMs: config.timeoutMs,
          jsonOut,
          writeStdout: (chunk) => {
            const textChunk = typeof chunk === "string" ? chunk : stdoutDecoder.decode(chunk, { stream: true });
            if (textChunk.length > 0) out(textChunk);
          },
          writeStderr: (chunk) => {
            const textChunk = typeof chunk === "string" ? chunk : stderrDecoder.decode(chunk, { stream: true });
            writeStderrText(textChunk);
          },
          stdin: stdinStream
        });
      } catch (error) {
        if (error instanceof SandboxShellError) {
          const errStatus = ownField(error, "status");
          const errCode = ownField(error, "code");
          throw new RemoteError(
            sanitizeRemoteErrorText(config, error.message),
            typeof errStatus === "number" ? errStatus : undefined,
            typeof errCode === "string" ? sanitizeRemoteErrorText(config, errCode) : undefined
          );
        }
        throw error;
      } finally {
        flushDecoders();
      }
      if (jsonOut) {
        out(`${JSON.stringify({ id: clean(idPos), provider: config.provider, ...result })}\n`);
      }
      return result.exitCode;
    }
    if (action === "tunnel" || (action === "ports" && options.has("--port"))) {
      const url = clean(await tunnel(config, idPos, port, keys));
      out(jsonOut ? `${JSON.stringify({ id: clean(idPos), provider: config.provider, port, url })}\n` : `${url}\n`);
      return 0;
    }
    if (action === "ports") {
      requireUsage(config.provider === "omega", "Listing ports without --port is supported for --provider omega; pass --port <N> for other providers.");
      const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/services`);
      const items = field(body, "services");
      requireReply(Array.isArray(items));
      const rows = items.map((entry) => ({
        id: clean(String(field(entry, "id") ?? field(entry, "serviceId") ?? "")),
        port: field(entry, "port"),
        state: clean(String(field(entry, "state") ?? field(entry, "status") ?? "running"))
      }));
      out(jsonOut
        ? `${JSON.stringify({ id: clean(idPos), services: rows })}\n`
        : rows.length ? `${rows.map((r) => `${r.id}  port=${r.port ?? "-"}  ${r.state}`).join("\n")}\n` : "(no open ports)\n");
      return 0;
    }
    if (action === "create") {
      const name = options.get("--name");
      const template = options.get("--template");
      const size = options.get("--size");
      const network = options.get("--network");
      const idleTtlRaw = options.get("--idle-ttl");
      if (size !== undefined) requireUsage(["small", "medium", "large", "xl"].includes(size), "Size must be small, medium, large, or xl.");
      if (network !== undefined) requireUsage(["none", "egress", "open"].includes(network), "Network must be none, egress, or open.");
      // Only the Omega service is sent `egress` (and refuses what it cannot enforce); the other create calls have no allow-list field.
      requireUsage(network !== "egress" || config.provider === "omega", `--network egress is not supported for ${config.provider}: its create request cannot carry an allow-list. Use --network none or --network open.`);
      let idleTtlSeconds: number | undefined;
      if (idleTtlRaw !== undefined) {
        idleTtlSeconds = Number(idleTtlRaw);
        requireUsage(Number.isInteger(idleTtlSeconds) && idleTtlSeconds >= 60 && idleTtlSeconds <= 86400, "Idle TTL must be an integer from 60 to 86400 seconds.");
      }
      let createdId: string | undefined;
      let createdState = "running";
      if (config.provider === "omega") {
        const imageOpt = options.get("--image");
        const gpuOpt = options.get("--gpu");
        if (gpuOpt !== undefined) {
          requireUsage(["T4", "L4", "A10G", "L40S", "A100", "H100"].includes(gpuOpt), "GPU must be T4, L4, A10G, L40S, A100, or H100.");
        }
        const { body } = await request(config, "/workspace/sandboxes", "POST", {
          ...(name !== undefined ? { name } : {}),
          ...(template !== undefined ? { template } : {}),
          ...(imageOpt !== undefined ? { image: imageOpt } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(gpuOpt !== undefined ? { gpu: gpuOpt } : {}),
          ...(idleTtlSeconds !== undefined ? { idleTtlSeconds } : {}),
          ...(metadata.length > 0 ? { metadata: Object.fromEntries(metadata.map((pair) => [pair.key, pair.value])) } : {}),
          ...(network !== undefined ? { network: network === "none" ? "none" : network === "egress" ? "egress" : "full" } : {})
        });
        const sbx = field(body, "sandbox") ?? body;
        createdId = String(field(sbx, "id") ?? "");
        createdState = String(field(sbx, "state") ?? "running");
      } else if (config.provider === "modal") {
        const { body } = await request(config, "/v1/sandboxes", "POST", {
          app_name: name ?? "omega-sandbox",
          image: template ?? "debian:bookworm-slim",
          ...(network === "none" ? { block_network: true } : {}),
          ...(idleTtlSeconds !== undefined ? { idle_timeout: idleTtlSeconds } : {}),
          labels: { [MODAL_OWNER_LABEL]: MODAL_OWNER_VALUE }
        });
        createdId = String(field(body, "sandbox_id") ?? field(body, "id") ?? "");
        createdState = String(field(body, "state") ?? "running");
      } else if (config.provider === "e2b") {
        const { body } = await request(config, "/v2/sandboxes", "POST", {
          templateID: template ?? "base",
          timeout: idleTtlSeconds ?? 1800,
          metadata: { [E2B_OWNER_METADATA_KEY]: E2B_OWNER_METADATA_VALUE },
          ...(network === "none" ? { allow_internet_access: false } : {})
        });
        createdId = String(field(body, "sandboxID") ?? "");
      } else {
        const { body } = await request(config, "/sandbox", "POST", {
          ...(template !== undefined ? { snapshot: template } : {}),
          ...(network === "none" ? { networkBlockAll: true } : {}),
          labels: { [DAYTONA_OWNER_LABEL]: DAYTONA_OWNER_VALUE }
        });
        createdId = String(field(body, "id") ?? "");
        createdState = String(field(body, "state") ?? "started");
      }
      requireReply(createdId !== undefined && createdId.length > 0, "Sandbox service did not return an ID.");
      const result = { id: clean(createdId), provider: config.provider, state: clean(createdState) };
      out(jsonOut ? `${JSON.stringify(result)}\n` : `${result.id}  ${result.provider}  ${result.state}\n`);
      return 0;
    }
    if (action === "info") {
      const path = config.provider === "omega" ? `/workspace/sandboxes/${encodeURIComponent(idPos)}`
        : config.provider === "modal" ? `/v1/sandboxes/${encodeURIComponent(idPos)}`
          : config.provider === "e2b" ? `/sandboxes/${encodeURIComponent(idPos)}`
            : `/sandbox/${encodeURIComponent(idPos)}`;
      const { body } = await request(config, path);
      const rec = config.provider === "omega" ? (field(body, "sandbox") ?? body) : body;
      const state = String(field(rec, "state") ?? field(rec, "status") ?? "unknown");
      const tpl = field(rec, "template") ?? field(rec, "image");
      const iso = field(field(rec, "provider"), "isolationStatement")
        ?? field(field(rec, "isolation"), "statement")
        ?? field(rec, "isolationStatement");
      const summary = {
        id: clean(idPos),
        provider: config.provider,
        state: clean(state),
        ...(typeof tpl === "string" ? { template: clean(tpl) } : {}),
        ...(typeof iso === "string" ? { isolation: clean(iso) } : {})
      };
      out(jsonOut
        ? `${JSON.stringify(summary)}\n`
        : `${summary.id}  ${summary.provider}  ${summary.state}${summary.template ? `  template=${summary.template}` : ""}${summary.isolation ? `\nisolation: ${summary.isolation}` : ""}\n`);
      return 0;
    }
    if (action === "exec") {
      requireUsage(config.provider === "omega" || config.provider === "modal", "Exec is supported for --provider omega or modal.");
      const cwd = options.get("--cwd");
      const timeoutSecRaw = options.get("--timeout");
      let timeoutSec: number | undefined;
      if (timeoutSecRaw !== undefined) {
        timeoutSec = Number(timeoutSecRaw);
        requireUsage(Number.isInteger(timeoutSec) && timeoutSec >= 1 && timeoutSec <= 3600, "Timeout must be an integer from 1 to 3600 seconds.");
      }
      let livePrinted = false;
      const onChunk = !jsonOut
        ? (_stream: "stdout" | "stderr", chunk: string): void => {
          const safe = redact(chunk);
          if (safe.length > 0) {
            livePrinted = true;
            out(safe);
          }
        }
        : undefined;
      const omegaCommand = execCmdArgs.length === 1 ? execCmdArgs[0]! : execCmdArgs.map(shellQuote).join(" ");
      const execPath = config.provider === "omega"
        ? `/workspace/sandboxes/${encodeURIComponent(idPos)}/exec`
        : `/v1/sandboxes/${encodeURIComponent(idPos)}/exec`;
      const execBody = config.provider === "omega"
        ? {
          command: omegaCommand,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(timeoutSec !== undefined ? { timeoutSeconds: timeoutSec } : {})
        }
        : {
          command: execCmdArgs,
          ...(cwd !== undefined ? { workdir: cwd } : {}),
          ...(timeoutSec !== undefined ? { timeout: timeoutSec } : {})
        };
      const execResult = await requestExecStream(config, execPath, execBody, onChunk);
      const exitCode = execResult.exitCode;
      const stdoutText = redact(execResult.stdout);
      const stderrText = redact(execResult.stderr);
      if (jsonOut) {
        out(`${JSON.stringify({ id: clean(idPos), provider: config.provider, exitCode, stdout: stdoutText, stderr: stderrText })}\n`);
      } else if (!livePrinted) {
        if (stdoutText.length > 0) out(stdoutText.endsWith("\n") ? stdoutText : `${stdoutText}\n`);
        if (stderrText.length > 0) out(stderrText.endsWith("\n") ? stderrText : `${stderrText}\n`);
      }
      return exitCode === 0 ? 0 : Math.min(255, Math.max(1, Math.trunc(exitCode)));
    }

    // Remaining actions target Omega's rich lifecycle/files/metrics/templates API (plus Modal snapshot create).
    if (action === "pause" || action === "hibernate" || action === "resume") {
      requireUsage(config.provider === "omega", `${action} is supported for --provider omega.`);
      const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/${action}`, "POST", {});
      const sbx = field(body, "sandbox") ?? body;
      const state = clean(String(field(sbx, "state") ?? action));
      out(jsonOut ? `${JSON.stringify({ id: clean(idPos), provider: "omega", state })}\n` : `${clean(idPos)}  ${state}\n`);
      return 0;
    }
    if (action === "resize") {
      requireUsage(config.provider === "omega", "Resize is supported for --provider omega.");
      const cpuRaw = options.get("--cpu");
      const memRaw = options.get("--memory");
      const gpuRaw = options.get("--gpu");
      requireUsage(cpuRaw !== undefined || memRaw !== undefined || gpuRaw !== undefined, "Resize requires at least one of --cpu, --memory, or --gpu.");
      let cpu: number | undefined;
      if (cpuRaw !== undefined) {
        cpu = Number(cpuRaw);
        requireUsage(Number.isFinite(cpu) && cpu >= 0.5 && cpu <= 64, "Resize --cpu must be between 0.5 and 64.");
      }
      let memoryMb: number | undefined;
      if (memRaw !== undefined) {
        memoryMb = Number(memRaw);
        requireUsage(Number.isInteger(memoryMb) && memoryMb >= 256 && memoryMb <= 262144, "Resize --memory must be an integer MB from 256 to 262144.");
      }
      let gpu: string | null | undefined;
      if (gpuRaw !== undefined) {
        if (gpuRaw.toLowerCase() === "none") {
          gpu = null;
        } else {
          requireUsage(["T4", "L4", "A10G", "L40S", "A100", "H100"].includes(gpuRaw), "Resize --gpu must be T4, L4, A10G, L40S, A100, H100, or none.");
          gpu = gpuRaw;
        }
      }
      const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/resize`, "POST", {
        ...(cpu !== undefined ? { cpu } : {}),
        ...(memoryMb !== undefined ? { memoryMb } : {}),
        ...(gpu !== undefined ? { gpu } : {})
      });
      const res = field(body, "resize") ?? body;
      const cur = field(res, "current") ?? res;
      const dir = clean(String(field(res, "direction") ?? "resized"));
      out(jsonOut
        ? `${JSON.stringify({ resize: res })}\n`
        : `${clean(idPos)}  ${dir}  cpu=${String(field(cur, "cpu") ?? "-")}  memoryMb=${String(field(cur, "memoryMb") ?? "-")}  gpu=${String(field(cur, "gpu") ?? "none")}\n`);
      return 0;
    }
    if (action === "fork") {
      requireUsage(config.provider === "omega", "Fork is supported for --provider omega.");
      const countRaw = options.get("--count");
      let count: number | undefined;
      if (countRaw !== undefined) {
        count = Number(countRaw);
        requireUsage(Number.isInteger(count) && count >= 1 && count <= 10, "Fork --count must be an integer from 1 to 10.");
      }
      const snapshotId = options.get("--snapshot");
      requireUsage(snapshotId === undefined || isPathSegment(snapshotId), "Fork --snapshot requires a valid snapshotId.");
      const name = options.get("--name");
      const ids: string[] = [];
      if (snapshotId !== undefined) {
        const { body } = await request(
          config,
          `/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
          "POST",
          {
            ...(name !== undefined ? { name } : {}),
            ...(count !== undefined && count > 1 ? { count } : {})
          }
        );
        const rawCopies = field(body, "copies");
        const listCopies = Array.isArray(rawCopies) ? rawCopies : [field(body, "sandbox") ?? body];
        for (const item of listCopies) {
          const itemSbx = field(item, "sandbox") ?? item;
          const sid = clean(String(field(itemSbx, "id") ?? ""));
          if (sid.length > 0) ids.push(sid);
        }
      } else {
        const total = count ?? 1;
        for (let i = 0; i < total; i += 1) {
          // Real Omega EE `POST /workspace/sandboxes/{id}/fork` requires strictly `{}`.
          const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/fork`, "POST", {});
          const rawCopies = field(body, "copies");
          const listCopies = Array.isArray(rawCopies) ? rawCopies : [field(body, "sandbox") ?? body];
          for (const item of listCopies) {
            const itemSbx = field(item, "sandbox") ?? item;
            const sid = clean(String(field(itemSbx, "id") ?? ""));
            if (sid.length > 0) ids.push(sid);
          }
        }
      }
      requireReply(ids.length > 0, "Fork did not return any new sandbox IDs.");
      out(jsonOut ? `${JSON.stringify({ sourceId: clean(idPos), copies: ids })}\n` : `${ids.join("\n")}\n`);
      return 0;
    }
    if (action === "snapshot") {
      const sub = positional[0]!;
      requireUsage(["create", "list", "restore", "delete"].includes(sub), "Snapshot subcommand must be create, list, restore, or delete.");
      if (sub === "create" && config.provider === "modal") {
        const { body } = await request(config, `/v1/sandboxes/${encodeURIComponent(idPos)}/snapshot`, "POST", {
          ...(options.has("--name") ? { name: options.get("--name") } : {})
        });
        const snapId = clean(String(field(body, "image_id") ?? field(body, "snapshot_id") ?? field(body, "id") ?? ""));
        requireReply(snapId.length > 0, "Snapshot did not return an ID.");
        out(jsonOut ? `${JSON.stringify({ sandboxId: clean(idPos), provider: "modal", snapshotId: snapId })}\n` : `${snapId}\n`);
        return 0;
      }
      requireUsage(config.provider === "omega", `Snapshot ${sub} is supported for --provider omega.`);
      if (sub === "create") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots`, "POST", {
          ...(options.has("--name") ? { name: options.get("--name") } : {})
        });
        const snap = field(body, "snapshot") ?? body;
        const snapId = clean(String(field(snap, "id") ?? ""));
        requireReply(snapId.length > 0, "Snapshot did not return an ID.");
        out(jsonOut ? `${JSON.stringify({ sandboxId: clean(idPos), snapshotId: snapId })}\n` : `${snapId}\n`);
        return 0;
      }
      if (sub === "list") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots`);
        const snaps = field(body, "snapshots");
        requireReply(Array.isArray(snaps));
        const rows = snaps.map((s) => ({
          id: clean(String(field(s, "id") ?? "")),
          ...(typeof field(s, "name") === "string" ? { name: clean(field(s, "name") as string) } : {}),
          ...(typeof field(s, "createdAt") === "string" ? { createdAt: clean(field(s, "createdAt") as string) } : {})
        }));
        out(jsonOut ? `${JSON.stringify(rows)}\n` : rows.length ? `${rows.map((r) => `${r.id}  ${r.name ?? "-"}  ${r.createdAt ?? "-"}`).join("\n")}\n` : "(no snapshots)\n");
        return 0;
      }
      const snapId = positional[2] ?? "";
      requireUsage(validOmegaId(snapId) || validModalId(snapId), `Snapshot ${sub} requires a valid snapshotId.`);
      if (sub === "restore") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots/${encodeURIComponent(snapId)}/restore`, "POST", {});
        const sbx = field(body, "sandbox") ?? body;
        const restoredId = clean(String(field(sbx, "id") ?? ""));
        requireReply(restoredId.length > 0, "Restore did not return a sandbox ID.");
        out(jsonOut ? `${JSON.stringify({ restoredId, snapshotId: clean(snapId) })}\n` : `${restoredId}\n`);
        return 0;
      }
      await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots/${encodeURIComponent(snapId)}`, "DELETE");
      out(jsonOut ? `${JSON.stringify({ deleted: true, snapshotId: clean(snapId) })}\n` : `Deleted snapshot ${clean(snapId)}\n`);
      return 0;
    }
    if (action === "files") {
      requireUsage(config.provider === "omega", "Files is supported for --provider omega.");
      const sub = positional[0]!;
      requireUsage(["ls", "read", "write", "upload", "download", "rm"].includes(sub), "Files subcommand must be ls, read, write, upload, download, or rm.");
      if (sub === "upload") {
        const localPath = positional[2] ?? "";
        const remoteRel = safeWorkspacePath(positional[3] ?? "");
        requireUsage(localPath.length > 0 && namesFile(remoteRel), "Files upload requires <sandboxId> <localPath> <remotePath>.");
        const encodedRemote = remoteRel.split("/").map(encodeURIComponent).join("/");
        let localBytes: Buffer;
        try { localBytes = readFileSync(localPath); } catch { throw new UsageError(`Could not read local file: ${localPath}`); }
        await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRemote}`, "PUT", {
          content: localBytes.toString("base64"),
          encoding: "base64"
        });
        out(jsonOut ? `${JSON.stringify({ path: clean(remoteRel), bytes: localBytes.byteLength, uploaded: true })}\n` : `Uploaded ${clean(remoteRel)} (${localBytes.byteLength} bytes)\n`);
        return 0;
      }
      if (sub === "download") {
        const remoteRel = safeWorkspacePath(positional[2] ?? "");
        const localPath = positional[3] ?? "";
        requireUsage(namesFile(remoteRel) && localPath.length > 0, "Files download requires <sandboxId> <remotePath> <localPath>.");
        const encodedRemote = remoteRel.split("/").map(encodeURIComponent).join("/");
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRemote}`);
        const f = field(body, "file") ?? body;
        const b64 = field(f, "contentBase64");
        const enc = field(f, "encoding");
        const rawContent = field(f, "content");
        const data = typeof b64 === "string"
          ? Buffer.from(b64, "base64")
          : enc === "base64" && typeof rawContent === "string"
            ? Buffer.from(rawContent, "base64")
            : Buffer.from(String(rawContent ?? ""), "utf8");
        try { writeFileSync(localPath, data); } catch { throw new UsageError(`Could not write local file: ${localPath}`); }
        out(jsonOut ? `${JSON.stringify({ path: clean(remoteRel), dest: clean(localPath), bytes: data.byteLength, downloaded: true })}\n` : `Downloaded ${clean(remoteRel)} (${data.byteLength} bytes)\n`);
        return 0;
      }
      const rel = safeWorkspacePath(positional[2] ?? "");
      if (sub === "ls") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/files?path=${encodeURIComponent(rel)}`);
        const entries = field(body, "entries") ?? field(body, "files") ?? [];
        requireReply(Array.isArray(entries));
        const names = entries.map((e) => clean(typeof e === "string" ? e : String(field(e, "name") ?? field(e, "path") ?? "")));
        out(jsonOut ? `${JSON.stringify(names)}\n` : names.length ? `${names.join("\n")}\n` : "(empty)\n");
        return 0;
      }
      requireUsage(namesFile(rel), `Files ${sub} requires a file path.`);
      const encodedRel = rel.split("/").map(encodeURIComponent).join("/");
      if (sub === "read") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRel}`);
        const f = field(body, "file") ?? body;
        const b64 = field(f, "contentBase64");
        const enc = field(f, "encoding");
        const rawContent = field(f, "content");
        const content = typeof b64 === "string"
          ? Buffer.from(b64, "base64").toString("utf8")
          : enc === "base64" && typeof rawContent === "string"
            ? Buffer.from(rawContent, "base64").toString("utf8")
            : String(rawContent ?? "");
        const safeText = redact(content);
        out(jsonOut ? `${JSON.stringify({ path: clean(rel), content: safeText })}\n` : safeText.endsWith("\n") ? safeText : `${safeText}\n`);
        return 0;
      }
      if (sub === "write") {
        requireUsage(options.has("--content"), "Files write requires --content <text>.");
        const content = options.get("--content")!;
        await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRel}`, "PUT", {
          content: Buffer.from(content, "utf8").toString("base64"),
          encoding: "base64"
        });
        out(jsonOut ? `${JSON.stringify({ path: clean(rel), written: true })}\n` : `Wrote ${clean(rel)}\n`);
        return 0;
      }
      const rec = options.has("--recursive") ? "?recursive=1" : "";
      await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRel}${rec}`, "DELETE");
      out(jsonOut ? `${JSON.stringify({ path: clean(rel), deleted: true })}\n` : `Deleted ${clean(rel)}\n`);
      return 0;
    }
    if (action === "metrics") {
      requireUsage(config.provider === "omega", "Metrics is supported for --provider omega.");
      const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/metrics`);
      const m = field(body, "metrics") ?? body;
      const cpuObj = field(m, "cpu");
      const memObj = field(m, "memory");
      const diskObj = field(m, "disk");
      const summary = {
        id: clean(idPos),
        cpuPercent: field(cpuObj, "usedPercent") ?? field(m, "cpuPercent"),
        memoryUsedBytes: field(memObj, "usedBytes") ?? field(m, "memoryUsedBytes"),
        memoryLimitBytes: field(memObj, "limitBytes") ?? field(m, "memoryLimitBytes"),
        diskUsedBytes: field(diskObj, "usedBytes") ?? field(m, "diskUsedBytes"),
        diskLimitBytes: field(diskObj, "limitBytes") ?? field(m, "diskLimitBytes")
      };
      out(jsonOut
        ? `${JSON.stringify(summary)}\n`
        : `${summary.id}  cpu=${summary.cpuPercent ?? "-"}%  mem=${summary.memoryUsedBytes ?? "-"}/${summary.memoryLimitBytes ?? "-"}B  disk=${summary.diskUsedBytes ?? "-"}/${summary.diskLimitBytes ?? "-"}B\n`);
      return 0;
    }
    if (action === "logs") {
      requireUsage(config.provider === "omega", "Logs is supported for --provider omega.");
      const cursor = options.get("--cursor");
      const q = cursor !== undefined ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/activity${q}`);
      const items = field(body, "activity");
      requireReply(Array.isArray(items));
      const cleanItems = items.map((entry) => {
        const verb = field(entry, "verb") ?? field(entry, "type") ?? field(entry, "event") ?? "event";
        const actor = field(entry, "actor");
        const outcome = field(entry, "outcome");
        const detail = field(entry, "detail");
        const detailCmd = field(detail, "command");
        const fallbackSummary = [
          typeof outcome === "string" && outcome.length > 0 ? outcome : "",
          typeof detailCmd === "string" && detailCmd.length > 0 ? detailCmd : "",
          typeof actor === "string" && actor.length > 0 ? `actor=${actor}` : ""
        ].filter((part) => part.length > 0).join(" ");
        const summary = field(entry, "summary") ?? field(entry, "message") ?? fallbackSummary;
        return {
          at: clean(String(field(entry, "at") ?? "")),
          event: clean(String(verb)),
          ...(typeof actor === "string" ? { actor: clean(actor) } : {}),
          ...(typeof outcome === "string" ? { outcome: clean(outcome) } : {}),
          summary: clean(String(summary))
        };
      });
      out(jsonOut
        ? `${JSON.stringify({ activity: cleanItems, cursor: field(body, "cursor") ?? null })}\n`
        : cleanItems.length ? `${cleanItems.map((i) => `${i.at}  ${i.event}  ${i.summary}`).join("\n")}\n` : "(no activity)\n");
      return 0;
    }
    if (action === "code") {
      requireUsage(config.provider === "omega", "Code interpreter is supported for --provider omega.");
      const snippet = options.get("--code");
      requireUsage(snippet !== undefined && snippet.length > 0, "Code requires --code <snippet>.");
      const lang = options.get("--lang") ?? "python";
      const contextId = options.get("--context");
      const timeoutRaw = options.get("--timeout");
      let timeoutSeconds: number | undefined;
      if (timeoutRaw !== undefined) {
        timeoutSeconds = Number(timeoutRaw);
        requireUsage(Number.isInteger(timeoutSeconds) && timeoutSeconds >= 1 && timeoutSeconds <= 3600, "Timeout must be 1 to 3600 seconds.");
      }
      const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/code`, "POST", {
        code: snippet,
        language: lang,
        ...(contextId !== undefined ? { contextId } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {})
      });
      const rec = field(body, "execution") ?? body;
      const stdoutText = redact(String(field(rec, "stdout") ?? ""));
      const stderrText = redact(String(field(rec, "stderr") ?? ""));
      const resultVal = field(rec, "result");
      const artifacts = field(rec, "artifacts");
      const ctxOut = field(rec, "contextId");
      if (jsonOut) {
        out(`${JSON.stringify({ id: clean(idPos), ok: field(rec, "ok") !== false, stdout: stdoutText, stderr: stderrText, ...(resultVal !== undefined ? { result: resultVal } : {}), ...(Array.isArray(artifacts) ? { artifacts } : {}), ...(typeof ctxOut === "string" ? { contextId: clean(ctxOut) } : {}) })}\n`);
      } else {
        if (stdoutText.length > 0) out(stdoutText.endsWith("\n") ? stdoutText : `${stdoutText}\n`);
        if (stderrText.length > 0) out(stderrText.endsWith("\n") ? stderrText : `${stderrText}\n`);
        if (stdoutText.length === 0 && resultVal !== undefined) out(`${JSON.stringify(resultVal)}\n`);
      }
      return field(rec, "ok") === false ? 1 : 0;
    }

    if (action === "processes") {
      requireUsage(config.provider === "omega", "Processes is supported for --provider omega.");
      const sub = positional[0]!;
      requireUsage(["list", "start", "logs", "stop"].includes(sub), "Processes subcommand must be list, start, logs, or stop.");
      if (sub === "list") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/processes`);
        const items = field(body, "processes") ?? field(body, "executions") ?? [];
        requireReply(Array.isArray(items));
        const rows = items.map((p) => ({
          id: clean(String(field(p, "execId") ?? field(p, "id") ?? "")),
          status: clean(String(field(p, "state") ?? field(p, "status") ?? "running")),
          command: clean(String(field(p, "command") ?? ""))
        }));
        out(jsonOut ? `${JSON.stringify(rows)}\n` : rows.length ? `${rows.map((r) => `${r.id}  ${r.status}  ${r.command}`).join("\n")}\n` : "(no processes)\n");
        return 0;
      }
      if (sub === "start") {
        const cmd = options.get("--cmd");
        requireUsage(cmd !== undefined && cmd.length > 0, "Processes start requires --cmd <command>.");
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/exec`, "POST", {
          command: cmd,
          detached: true,
          ...(options.has("--cwd") ? { cwd: options.get("--cwd") } : {})
        });
        const proc = field(body, "process") ?? body;
        const pid = clean(String(field(body, "execId") ?? field(proc, "execId") ?? field(proc, "id") ?? ""));
        const procState = clean(String(field(proc, "state") ?? field(proc, "status") ?? "running"));
        requireReply(pid.length > 0, "Process start did not return a process ID.");
        out(jsonOut ? `${JSON.stringify({ id: pid, status: procState, command: clean(cmd) })}\n` : `${pid}  ${procState}\n`);
        return 0;
      }
      const procId = positional[2] ?? "";
      requireUsage(procId.length > 0 && validModalId(procId), `Processes ${sub} requires a valid processId.`);
      if (sub === "logs") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/processes/${encodeURIComponent(procId)}/logs`);
        const logs = redact(String(field(body, "logs") ?? field(body, "output") ?? ""));
        out(jsonOut ? `${JSON.stringify({ id: clean(procId), logs })}\n` : logs.endsWith("\n") ? logs : `${logs}\n`);
        return 0;
      }
      const signal = options.get("--signal") ?? "SIGTERM";
      await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/processes/${encodeURIComponent(procId)}/signal`, "POST", { signal });
      out(jsonOut ? `${JSON.stringify({ id: clean(procId), stopped: true, signal })}\n` : `Stopped process ${clean(procId)}\n`);
      return 0;
    }

    if (action === "auth-proxy") {
      requireUsage(config.provider === "omega", "Auth-proxy is supported for --provider omega.");
      const sub = positional[0]!;
      requireUsage(sub === "list" || sub === "set", "Auth-proxy subcommand must be list or set.");
      if (sub === "list") {
        const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/auth-proxy`);
        const rules = field(body, "rules") ?? [];
        requireReply(Array.isArray(rules));
        out(jsonOut ? `${JSON.stringify({ rules })}\n` : rules.length ? `${rules.map((r) => `${clean(String(field(r, "hostPattern") ?? ""))}  ${clean(String(field(r, "authScheme") ?? "bearer"))}  secret:${clean(String(field(r, "secretRef") ?? ""))}`).join("\n")}\n` : "(no auth-proxy rules)\n");
        return 0;
      }
      const hostPattern = options.get("--host");
      const secretRef = options.get("--secret-ref");
      const authScheme = options.get("--scheme") ?? "bearer";
      const headerName = options.get("--header");
      requireUsage(hostPattern !== undefined && secretRef !== undefined, "Auth-proxy set requires --host <pattern> and --secret-ref <ref>.");
      requireUsage(["bearer", "header", "aws_sigv4"].includes(authScheme), "Auth-proxy --scheme must be bearer, header, or aws_sigv4.");
      const rule = {
        hostPattern,
        secretRef,
        authScheme,
        ...(headerName !== undefined ? { headerName } : {})
      };
      const { body } = await request(config, `/workspace/sandboxes/${encodeURIComponent(idPos)}/auth-proxy`, "PUT", { rules: [rule] });
      out(jsonOut ? `${JSON.stringify({ rules: field(body, "rules") ?? [rule] })}\n` : `Configured auth-proxy for ${clean(hostPattern)} -> secret:${clean(secretRef)}\n`);
      return 0;
    }

    if (action === "image") {
      requireUsage(config.provider === "omega", "Image management is supported for --provider omega.");
      const sub = positional[0]!;
      requireUsage(["build", "list", "push", "tag", "warm", "delete"].includes(sub), "Image subcommand must be build, list, push, tag, warm, or delete.");
      if (sub === "list") {
        const { body } = await request(config, "/workspace/sandboxes/images");
        const listImgs = field(body, "images");
        requireReply(Array.isArray(listImgs));
        const rows = listImgs.map((img) => ({
          id: clean(String(field(img, "id") ?? "")),
          name: clean(String(field(img, "name") ?? "")),
          tag: clean(String(field(img, "tag") ?? "latest")),
          source: clean(String(field(img, "source") ?? "custom")),
          digest: clean(String(field(img, "contentDigest") ?? "")),
          warmReady: Number(field(img, "warmPoolReady") ?? 0),
          warmTarget: Number(field(img, "warmPoolTarget") ?? 0)
        }));
        out(jsonOut
          ? `${JSON.stringify({ images: rows })}\n`
          : rows.length
            ? `${rows.map((r) => `${r.id}  ${r.name}:${r.tag}  ${r.source}  warm=${r.warmReady}/${r.warmTarget}  ${r.digest.slice(0, 19)}`).join("\n")}\n`
            : "(no images)\n");
        return 0;
      }
      if (sub === "build" || sub === "push") {
        const name = options.get("--name");
        requireUsage(name !== undefined && name.length > 0, `Image ${sub} requires --name <name>.`);
        const dockerfilePath = options.get("--dockerfile");
        const baseRef = options.get("--base");
        let dockerfile: string;
        if (dockerfilePath !== undefined) {
          try { dockerfile = readFileSync(dockerfilePath, "utf8"); } catch { throw new UsageError(`Could not read Dockerfile: ${dockerfilePath}`); }
        } else {
          dockerfile = `FROM ${baseRef ?? "python:3.12-slim-bookworm"}\nWORKDIR /workspace\n`;
        }
        const tag = options.get("--tag") ?? "latest";
        const warmRaw = options.get("--warm");
        let warmPoolTarget: number | undefined;
        if (warmRaw !== undefined) {
          warmPoolTarget = Number(warmRaw);
          requireUsage(Number.isInteger(warmPoolTarget) && warmPoolTarget >= 0 && warmPoolTarget <= 64, "Image --warm must be an integer from 0 to 64.");
        }
        const { body } = await request(config, "/workspace/sandboxes/images/build", "POST", {
          name,
          tag,
          dockerfile,
          ...(baseRef !== undefined ? { baseImage: baseRef } : {}),
          ...(warmPoolTarget !== undefined ? { warmPoolTarget } : {}),
          ...(options.has("--gpu") ? { gpuRequired: true } : {})
        });
        const img = field(body, "image") ?? body;
        const imgId = clean(String(field(img, "id") ?? ""));
        const digest = clean(String(field(img, "contentDigest") ?? ""));
        requireReply(imgId.length > 0, "Image build did not return an ID.");
        out(jsonOut ? `${JSON.stringify({ image: img })}\n` : `${imgId}  ${clean(name)}:${clean(tag)}  ${digest}\n`);
        return 0;
      }
      const imageId = positional[1] ?? "";
      requireUsage(imageId.length > 0 && validModalId(imageId), `Image ${sub} requires a valid imageId.`);
      if (sub === "tag") {
        const tag = options.get("--tag");
        requireUsage(tag !== undefined && tag.length > 0, "Image tag requires --tag <tag>.");
        const { body } = await request(config, `/workspace/sandboxes/images/${encodeURIComponent(imageId)}/tag`, "POST", { tag });
        const img = field(body, "image") ?? body;
        out(jsonOut ? `${JSON.stringify({ image: img })}\n` : `Tagged ${clean(imageId)} as ${clean(tag)}\n`);
        return 0;
      }
      if (sub === "warm") {
        const warmRaw = options.get("--warm");
        const target = Number(warmRaw);
        requireUsage(warmRaw !== undefined && Number.isInteger(target) && target >= 0 && target <= 64, "Image warm requires --warm <0..64>.");
        const { body } = await request(config, `/workspace/sandboxes/images/${encodeURIComponent(imageId)}/warm`, "POST", { target });
        const bucket = field(body, "bucket") ?? body;
        out(jsonOut ? `${JSON.stringify({ bucket })}\n` : `Warmed ${clean(imageId)} -> target=${target}\n`);
        return 0;
      }
      await request(config, `/workspace/sandboxes/images/${encodeURIComponent(imageId)}`, "DELETE");
      out(jsonOut ? `${JSON.stringify({ deleted: true, imageId: clean(imageId) })}\n` : `Deleted image ${clean(imageId)}\n`);
      return 0;
    }

    if (action === "warm-pool") {
      requireUsage(config.provider === "omega", "Warm-pool is supported for --provider omega.");
      const { body } = await request(config, "/workspace/sandboxes/warm-pool");
      const wp = field(body, "warmPool") ?? body;
      out(jsonOut
        ? `${JSON.stringify({ warmPool: wp })}\n`
        : `warm=${String(field(wp, "totalReady") ?? 0)}/${String(field(wp, "totalTarget") ?? 0)}  hitRate=${String(field(wp, "hitRate") ?? 0)}  p50=${String(field(wp, "p50ClaimMs") ?? "-")}ms\n`);
      return 0;
    }

    // templates
    requireUsage(config.provider === "omega", "Templates is supported for --provider omega.");
    const { body } = await request(config, "/workspace/sandboxes/templates");
    const listTpls = field(body, "templates");
    requireReply(Array.isArray(listTpls));
    const tpls = listTpls.map((t) => ({
      id: clean(String(field(t, "id") ?? field(t, "name") ?? "")),
      description: clean(String(field(t, "description") ?? ""))
    }));
    out(jsonOut ? `${JSON.stringify(tpls)}\n` : tpls.length ? `${tpls.map((t) => `${t.id}  ${t.description}`).join("\n")}\n` : "(no templates)\n");
    return 0;
  } catch (error) {
    if (jsonOut && error instanceof RemoteError) {
      const errStatus = ownField(error, "status");
      const errCode = ownField(error, "code");
      out(`${JSON.stringify({
        error: {
          ...(errCode !== undefined ? { code: errCode } : {}),
          message: error.message,
          ...(errStatus !== undefined ? { status: errStatus } : {})
        }
      })}\n`);
      return 1;
    }
    out(`error: ${error instanceof UsageError || error instanceof RemoteError ? error.message : "Sandbox request failed."}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}
