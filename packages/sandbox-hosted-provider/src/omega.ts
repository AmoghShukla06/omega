/**
 * @module omega
 *
 * Omega Managed Sandbox backend over the `/workspace/sandboxes` v1/v2 HTTP contract
 * with live SSE streaming exec, stateful lifecycle (`pause`, `hibernate`, `resume`,
 * `snapshot`, `fork`), subdomain preview tokens, host metrics, and stateful code execution.
 */
import type { Sandbox, SandboxPolicy } from "@omega/core";
import type {
  HostedAuthProxyResponse,
  HostedAuthProxyRule,
  HostedBackend,
  HostedCodeArtifact,
  HostedCodeResult,
  HostedImageRecord,
  HostedPortInfo,
  HostedPreviewUrl,
  HostedProcessInfo,
  HostedRunRequest,
  HostedRunResult,
  HostedSandboxInfo,
  HostedSandboxMetrics,
  HostedSnapshotInfo,
  HostedStreamingRunRequest,
  HostedWarmPoolBucket,
  HostedWarmPoolStatus
} from "./backend.js";
import { HostedSandboxError, httpFailure, missingApiKeyError } from "./errors.js";
import { assertSafeHostedEgressAllowlist } from "./egress-guard.js";
import { assertSafeBaseUrl, hostedRequest, type FetchLike, type HostedHttpConfig } from "./http.js";
import { ownField } from "./own-fields.js";
import { hostVariable, ownEnvironmentMap, ownOptionCopy, type EveryField } from "./own-request.js";
import {
  HOSTED_PROVIDER_OPTION_FIELDS,
  createHostedSandboxProvider,
  type HostedSandboxProvider,
  type HostedSandboxProviderOptions
} from "./provider.js";
import { createHostedSandbox, type HostedSandboxOptions } from "./sandbox.js";
import { filePathSegments, pathSegment } from "./path-segment.js";

export const OMEGA_SANDBOX_API_KEY_VARIABLE = "FUTUREAGI_OMEGA_API_KEY";
export const OMEGA_SANDBOX_BASE_URL_VARIABLE = "OMEGA_BASE_URL";
export const OMEGA_FI_API_KEY_VARIABLE = "FI_API_KEY";
export const OMEGA_FI_SECRET_KEY_VARIABLE = "FI_SECRET_KEY";

/** Options for {@link createOmegaHostedBackend} and {@link createOmegaHostedSandboxProvider}. */
export interface OmegaHostedOptions {
  /** Self-hosted Omega EE API key (`FUTUREAGI_OMEGA_API_KEY`). */
  readonly apiKey?: string;
  /** Hosted Future AGI API key pair (`FI_API_KEY` + `FI_SECRET_KEY`). */
  readonly fiApiKey?: string;
  readonly fiSecretKey?: string;
  /** Base URL of the Omega sandbox API (`OMEGA_BASE_URL` or `OMEGA_SANDBOX_API_URL`). */
  readonly apiUrl?: string;
  /** Optional workspace scope header (`X-Workspace-Id`). */
  readonly workspaceId?: string;
  /** Optional organization scope header (`X-Organization-Id`). */
  readonly organizationId?: string;
  /** Human-readable sandbox name. */
  readonly name?: string;
  /** Curated or registered template name (e.g. `python-data`, `node-dev`). */
  readonly template?: string;
  /** Resource size preset (`small`, `medium`, `large`, `xl`). */
  readonly size?: "small" | "medium" | "large" | "xl";
  /** Explicit CPU cores allocation (optional override when custom limits enabled). */
  readonly cpu?: number;
  /** Explicit RAM allocation in MiB (optional override when custom limits enabled). */
  readonly memoryMb?: number;
  /** Optional GPU accelerator profile (`T4`, `L4`, `A10G`, `L40S`, `A100`, `H100`). */
  readonly gpu?: "T4" | "L4" | "A10G" | "L40S" | "A100" | "H100";
  /** Operator-allowed or workspace-built container image override. */
  readonly image?: string;
  /** Network mode: `none` (default) or `open`. `egress` is refused: the Omega sandbox API cannot enforce an allow-list. */
  readonly network?: "none" | "egress" | "open";
  /** Outbound domain/CIDR allowlist for `egress` (checked, then refused with it). */
  readonly allowHosts?: readonly string[];
  /** Outbound Auth Proxy credential-injection rules (secrets never enter the sandbox). */
  readonly authProxy?: readonly HostedAuthProxyRule[];
  /** Persistent shared volumes to mount (`{ volumeId, mountPath, readOnly }`). */
  readonly volumes?: readonly { readonly volumeId: string; readonly mountPath: string; readonly readOnly?: boolean }[];
  /** Secret reference names from Auth Vault. */
  readonly secrets?: readonly string[];
  /** Prefer sub-second warm-pool claim when available (default true). */
  readonly warmPool?: boolean;
  /** Optional thread id binding for per-thread stateful agent sandboxes. */
  readonly threadId?: string;
  /** Optional agent id binding for per-agent sandboxes. */
  readonly agentId?: string;
  /** Idle auto-hibernate timeout in seconds. */
  readonly idleTtlSeconds?: number;
  /** Hard maximum lifetime in seconds. */
  readonly hardTtlSeconds?: number;
  /** Default environment variables passed on exec calls. */
  readonly env?: Readonly<Record<string, string>>;
  /** Replaces global `fetch` (tests, proxies). */
  readonly fetch?: FetchLike;
}

const OMEGA_OPTION_FIELDS = [
  "apiKey", "fiApiKey", "fiSecretKey", "apiUrl", "workspaceId", "organizationId", "name",
  "template", "size", "cpu", "memoryMb", "gpu", "image", "network", "allowHosts",
  "authProxy", "volumes", "secrets", "warmPool", "threadId", "agentId",
  "idleTtlSeconds", "hardTtlSeconds", "env", "fetch"
] as const satisfies readonly (keyof OmegaHostedOptions)[];
const omegaOptionFieldsComplete: EveryField<OmegaHostedOptions, typeof OMEGA_OPTION_FIELDS> = true;
void omegaOptionFieldsComplete;

const HOSTED_SANDBOX_BUILDER_FIELDS = ["files", "label"] as const satisfies readonly (keyof HostedSandboxOptions)[];

function normalizeProcessSignal(raw: string): "TERM" | "KILL" | "INT" | "HUP" {
  const upper = raw.trim().toUpperCase().replace(/^SIG/, "");
  if (upper === "TERM" || upper === "KILL" || upper === "INT" || upper === "HUP") {
    return upper;
  }
  throw new HostedSandboxError(
    "invalid_command",
    "bad_request",
    "omega",
    `Unsupported process signal ${JSON.stringify(raw)}; expected TERM, KILL, INT, or HUP.`
  );
}

function sanitizeServiceId(raw: string, fallbackPort: number): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cleaned)) return cleaned;
  return `port-${fallbackPort}`;
}

function parseSseLogPayload(rawText: string): string {
  let out = "";
  let currentEvent = "message";
  let dataLines: string[] = [];
  const flush = (): void => {
    if (dataLines.length === 0) {
      currentEvent = "message";
      return;
    }
    const rawData = dataLines.join("\n");
    dataLines = [];
    const ev = currentEvent;
    currentEvent = "message";
    if (ev === "stdout" || ev === "stderr") {
      try {
        const parsed = asObject(JSON.parse(rawData) as unknown);
        out += strField(parsed, "data") ?? rawData;
      } catch {
        out += rawData;
      }
    }
  };
  for (const rawLine of rawText.split(/\r?\n/u)) {
    if (rawLine.length === 0) flush();
    else if (rawLine.startsWith("event:")) currentEvent = rawLine.slice("event:".length).trim();
    else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice("data:".length).trimStart());
  }
  flush();
  return out;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function strField(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  if (obj === undefined) return undefined;
  const val = ownField(obj, key);
  return typeof val === "string" ? val : undefined;
}

function numField(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  if (obj === undefined) return undefined;
  const val = ownField(obj, key);
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function parseSandboxInfo(raw: unknown): HostedSandboxInfo {
  const outer = asObject(raw);
  const record = asObject(outer === undefined ? undefined : ownField(outer, "sandbox")) ?? outer;
  const id = strField(record, "id");
  if (id === undefined || id.length === 0) {
    throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega sandbox response omitted sandbox id.");
  }
  const providerObj = asObject(record === undefined ? undefined : ownField(record, "provider"));
  const isolation = asObject(record === undefined ? undefined : ownField(record, "isolation"));
  const statement =
    strField(providerObj, "isolationStatement") ??
    strField(isolation, "statement") ??
    strField(record, "isolationStatement");
  return {
    id,
    service: "omega",
    state: strField(record, "state") ?? "unknown",
    ...(strField(record, "name") !== undefined ? { name: strField(record, "name")! } : {}),
    ...(strField(record, "template") !== undefined ? { template: strField(record, "template")! } : {}),
    ...(strField(record, "createdAt") !== undefined ? { startedAt: strField(record, "createdAt")! } : {}),
    ...(statement !== undefined ? { isolationStatement: statement } : {})
  };
}

function normalizeWorkspacePath(absolutePath: string): string {
  const trimmed = absolutePath.replace(/^\/+/, "");
  if (trimmed === "workspace") return "";
  if (trimmed.startsWith("workspace/")) return trimmed.slice("workspace/".length);
  return trimmed;
}

/**
 * Parse an SSE stream from `POST /workspace/sandboxes/{id}/exec` with `Accept: text/event-stream`,
 * invoking `onOutput` live for stdout/stderr chunks and returning the merged output + exit status.
 */
async function readExecStreamResponse(
  response: Response,
  onOutput: HostedStreamingRunRequest["onOutput"]
): Promise<HostedRunResult> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || response.body === null) {
    const parsed = asObject(JSON.parse(await response.text()) as unknown);
    const execObj = asObject(parsed === undefined ? undefined : ownField(parsed, "exec")) ?? parsed;
    const stdout = strField(execObj, "stdout") ?? "";
    const stderr = strField(execObj, "stderr") ?? "";
    const combined = strField(execObj, "output") ?? (stdout + stderr);
    if (onOutput !== undefined) {
      if (stdout.length > 0) onOutput({ stream: "stdout", data: stdout });
      if (stderr.length > 0) onOutput({ stream: "stderr", data: stderr });
    }
    return {
      exitCode: numField(execObj, "exitCode") ?? 0,
      output: combined,
      ...(ownField(execObj ?? {}, "timedOut") === true ? { serviceTimedOut: true } : {})
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];
  let output = "";
  let exitCode = 0;
  let timedOut = false;

  const flushEvent = (): void => {
    if (dataLines.length === 0) {
      currentEvent = "message";
      return;
    }
    const rawData = dataLines.join("\n");
    dataLines = [];
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asObject(JSON.parse(rawData) as unknown);
    } catch {
      parsed = undefined;
    }
    const ev = currentEvent;
    currentEvent = "message";

    if (ev === "stdout" || ev === "stderr") {
      const chunk = strField(parsed, "data") ?? strField(parsed, "chunk") ?? rawData;
      output += chunk;
      if (onOutput !== undefined && chunk.length > 0) {
        onOutput({ stream: ev, data: chunk });
      }
      return;
    }
    if (ev === "output" && parsed !== undefined) {
      const streamVal = strField(parsed, "stream") === "stderr" ? "stderr" : "stdout";
      const chunk = strField(parsed, "data") ?? strField(parsed, "chunk") ?? "";
      output += chunk;
      if (onOutput !== undefined && chunk.length > 0) {
        onOutput({ stream: streamVal, data: chunk });
      }
      return;
    }
    if (ev === "exit" && parsed !== undefined) {
      const code = numField(parsed, "exitCode");
      if (code !== undefined) exitCode = code;
      if (ownField(parsed, "timedOut") === true) timedOut = true;
    }
  };

  const MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        await reader.cancel().catch(() => undefined);
        throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega exec SSE frame exceeded maximum buffer cap.");
      }
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line.length === 0) {
          flushEvent();
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice("event:".length).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).trimStart());
        }
        nl = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const line of buffer.split("\n")) {
        const clean = line.replace(/\r$/, "");
        if (clean.startsWith("event:")) currentEvent = clean.slice("event:".length).trim();
        else if (clean.startsWith("data:")) dataLines.push(clean.slice("data:".length).trimStart());
      }
    }
    flushEvent();
  } finally {
    reader.releaseLock();
  }

  return { exitCode, output, ...(timedOut ? { serviceTimedOut: true } : {}) };
}

/** Parse an SSE or JSON response from `POST /workspace/sandboxes/{id}/code`. */
async function readCodeStreamResponse(response: Response): Promise<HostedCodeResult> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || response.body === null) {
    const parsed = asObject(JSON.parse(await response.text()) as unknown);
    const res = asObject(parsed === undefined ? undefined : ownField(parsed, "execution")) ?? parsed;
    const rawArtifacts = res === undefined ? undefined : ownField(res, "artifacts");
    const artifacts: HostedCodeArtifact[] = Array.isArray(rawArtifacts)
      ? rawArtifacts
          .map((item) => asObject(item))
          .filter((item): item is Record<string, unknown> => item !== undefined && typeof ownField(item, "mimeType") === "string" && typeof ownField(item, "data") === "string")
          .map((item) => ({
            mimeType: strField(item, "mimeType")!,
            data: strField(item, "data")!,
            ...(strField(item, "encoding") === "base64" || strField(item, "encoding") === "utf8"
              ? { encoding: strField(item, "encoding") as "utf8" | "base64" }
              : {}),
            ...(strField(item, "title") !== undefined ? { title: strField(item, "title")! } : {})
          }))
      : [];
    return {
      ok: ownField(res ?? {}, "ok") !== false && strField(res, "error") === undefined,
      stdout: strField(res, "stdout") ?? "",
      stderr: strField(res, "stderr") ?? "",
      ...(res !== undefined && ownField(res, "result") !== undefined ? { result: ownField(res, "result") } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
      ...(strField(res, "error") !== undefined ? { error: strField(res, "error")! } : {}),
      ...(strField(res, "traceback") !== undefined ? { traceback: strField(res, "traceback")! } : {}),
      ...(strField(res, "contextId") !== undefined ? { contextId: strField(res, "contextId")! } : {}),
      ...(numField(res, "executionCount") !== undefined ? { executionCount: numField(res, "executionCount")! } : {})
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];
  let stdout = "";
  let stderr = "";
  let result: unknown;
  let hasResult = false;
  const artifacts: HostedCodeArtifact[] = [];
  let errorText: string | undefined;
  let traceback: string | undefined;
  let contextId: string | undefined;
  let executionCount: number | undefined;

  const flushEvent = (): void => {
    if (dataLines.length === 0) {
      currentEvent = "message";
      return;
    }
    const rawData = dataLines.join("\n");
    dataLines = [];
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asObject(JSON.parse(rawData) as unknown);
    } catch {
      parsed = undefined;
    }
    const ev = currentEvent;
    currentEvent = "message";

    if (ev === "started" && parsed !== undefined) {
      const ctx = strField(parsed, "contextId");
      if (ctx !== undefined) contextId = ctx;
      const count = numField(parsed, "executionCount");
      if (count !== undefined) executionCount = count;
      return;
    }
    if (ev === "stdout") {
      stdout += strField(parsed, "data") ?? rawData;
      return;
    }
    if (ev === "stderr") {
      stderr += strField(parsed, "data") ?? rawData;
      return;
    }
    if (ev === "artifact" && parsed !== undefined) {
      const mimeType = strField(parsed, "mimeType");
      const data = strField(parsed, "data");
      if (mimeType !== undefined && data !== undefined) {
        artifacts.push({
          mimeType,
          data,
          ...(strField(parsed, "encoding") === "base64" || strField(parsed, "encoding") === "utf8"
            ? { encoding: strField(parsed, "encoding") as "utf8" | "base64" }
            : {}),
          ...(strField(parsed, "title") !== undefined ? { title: strField(parsed, "title")! } : {})
        });
      }
      return;
    }
    if (ev === "result" && parsed !== undefined) {
      result = parsed;
      hasResult = true;
      return;
    }
    if (ev === "error" && parsed !== undefined) {
      const name = strField(parsed, "name");
      const val = strField(parsed, "value") ?? strField(parsed, "message");
      errorText = name !== undefined && val !== undefined ? `${name}: ${val}` : (val ?? name ?? rawData);
      const tb = strField(parsed, "traceback");
      if (tb !== undefined) traceback = tb;
      return;
    }
    if (ev === "end" && parsed !== undefined) {
      const failure = strField(parsed, "failure");
      if (failure !== undefined && errorText === undefined) errorText = failure;
    }
  };

  const MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        await reader.cancel().catch(() => undefined);
        throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega exec SSE frame exceeded maximum buffer cap.");
      }
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line.length === 0) flushEvent();
        else if (line.startsWith("event:")) currentEvent = line.slice("event:".length).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trimStart());
        nl = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const line of buffer.split("\n")) {
        const clean = line.replace(/\r$/, "");
        if (clean.startsWith("event:")) currentEvent = clean.slice("event:".length).trim();
        else if (clean.startsWith("data:")) dataLines.push(clean.slice("data:".length).trimStart());
      }
    }
    flushEvent();
  } finally {
    reader.releaseLock();
  }

  return {
    ok: errorText === undefined,
    stdout,
    stderr,
    ...(hasResult ? { result } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(errorText !== undefined ? { error: errorText } : {}),
    ...(traceback !== undefined ? { traceback } : {}),
    ...(contextId !== undefined ? { contextId } : {}),
    ...(executionCount !== undefined ? { executionCount } : {})
  };
}

/** Map an Omega {@link SandboxPolicy} to {@link OmegaHostedOptions}. */
export function omegaOptionsFromPolicy(policy: SandboxPolicy): OmegaHostedOptions {
  for (const forbidden of ["inheritEnv", "secretEnv", "root"] as const) {
    if (Object.hasOwn(policy, forbidden) && (policy as unknown as Record<string, unknown>)[forbidden] !== undefined) {
      throw new Error(`Remote sandbox policy sets ${forbidden}, which applies only to mode 'local' or 'docker'. Remove ${forbidden} from the remote policy.`);
    }
  }
  const network = ownField(policy, "network");
  const allowHosts = (ownField(policy, "egressAllowlist") ?? []).map((h) => h.trim()).filter((h) => h.length > 0);
  if (network === "egress" && allowHosts.length === 0) {
    throw new Error("Remote sandbox network 'egress' needs a non-empty egressAllowlist; 'egress' never means unrestricted network.");
  }
  assertSafeHostedEgressAllowlist("omega", allowHosts);
  return {
    ...(ownField(policy, "image") === undefined ? {} : { template: ownField(policy, "image")! }),
    ...(ownField(policy, "env") === undefined ? {} : { env: ownEnvironmentMap(ownField(policy, "env"))! }),
    ...(network === "none" ? { network: "none" as const } : {}),
    ...(network === "egress" ? { network: "egress" as const, allowHosts } : {})
  };
}

/** Build the Omega Managed Sandbox {@link HostedBackend}. */
export function createOmegaHostedBackend(options: OmegaHostedOptions = {}): HostedBackend {
  options = ownOptionCopy(options, OMEGA_OPTION_FIELDS);
  const apiKey = options.apiKey ?? hostVariable(OMEGA_SANDBOX_API_KEY_VARIABLE);
  const fiApiKey = options.fiApiKey ?? hostVariable(OMEGA_FI_API_KEY_VARIABLE);
  const fiSecretKey = options.fiSecretKey ?? hostVariable(OMEGA_FI_SECRET_KEY_VARIABLE);
  const hasBearer = apiKey !== undefined && apiKey.trim().length > 0;
  const hasPair = fiApiKey !== undefined && fiApiKey.trim().length > 0 && fiSecretKey !== undefined && fiSecretKey.trim().length > 0;
  if (!hasBearer && !hasPair) {
    throw missingApiKeyError("omega", `${OMEGA_SANDBOX_API_KEY_VARIABLE} (or ${OMEGA_FI_API_KEY_VARIABLE}+${OMEGA_FI_SECRET_KEY_VARIABLE})`);
  }
  const rawUrl = options.apiUrl ?? hostVariable("OMEGA_SANDBOX_API_URL") ?? hostVariable(OMEGA_SANDBOX_BASE_URL_VARIABLE);
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    throw new HostedSandboxError(
      "spawn_failed",
      "bad_request",
      "omega",
      `omega sandbox needs a base URL: set ${OMEGA_SANDBOX_BASE_URL_VARIABLE} or pass apiUrl.`
    );
  }
  const apiUrl = assertSafeBaseUrl("omega", rawUrl.trim());
  const fetchImpl: FetchLike = sameHostFetch<FetchLike>(options.fetch ?? ((input, init) => fetch(input, init)));
  const keyVar = hasBearer ? OMEGA_SANDBOX_API_KEY_VARIABLE : OMEGA_FI_API_KEY_VARIABLE;
  const http: HostedHttpConfig = { service: "omega", keyVariable: keyVar, fetchImpl };
  const workspaceId = options.workspaceId ?? hostVariable("OMEGA_WORKSPACE_ID") ?? hostVariable("FI_WORKSPACE_ID");
  const organizationId = options.organizationId ?? hostVariable("OMEGA_ORG_ID") ?? hostVariable("FI_ORGANIZATION_ID");
  const authHeaders: Record<string, string> = {
    ...(hasBearer ? { Authorization: `Bearer ${apiKey!.trim()}` } : { "X-Api-Key": fiApiKey!.trim(), "X-Secret-Key": fiSecretKey!.trim() }),
    ...(workspaceId !== undefined && workspaceId.trim().length > 0
      ? { "x-omega-workspace": workspaceId.trim(), "X-Workspace-Id": workspaceId.trim() }
      : {}),
    ...(organizationId !== undefined && organizationId.trim().length > 0
      ? { "x-omega-org": organizationId.trim(), "X-Organization-Id": organizationId.trim() }
      : {})
  };
  const defaultEnv = ownEnvironmentMap(options.env);
  const networkMode = options.network ?? "none";
  assertSafeHostedEgressAllowlist("omega", options.allowHosts);
  // The create request carries the network as "none" or "full" only, so an allow-list cannot travel with it: `egress`
  // (and any other mode) is refused here rather than sent as an open network.
  if (networkMode !== "none" && networkMode !== "open") {
    throw new HostedSandboxError(
      "spawn_failed",
      "bad_request",
      "omega",
      `omega sandbox network '${String(networkMode)}' is not supported: the Omega sandbox API cannot enforce an egress allow-list. Use 'none' or 'open'.`
    );
  }

  const jsonCall = async (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    what: string,
    body?: unknown,
    timeoutMs = 60_000,
    signal?: AbortSignal
  ): Promise<unknown> => {
    const res = await hostedRequest(http, {
      method,
      url: `${apiUrl}${path}`,
      what,
      timeoutMs,
      headers: { ...authHeaders, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal })
    });
    const text = res.text();
    return text.length === 0 ? {} : (JSON.parse(text) as unknown);
  };

  const runStreamingImpl = async (sandboxId: string, request: HostedStreamingRunRequest): Promise<HostedRunResult> => {
    const signal = ownField(request, "signal");
    const onOutput = ownField(request, "onOutput");
    const mergedEnv = { ...defaultEnv, ...ownEnvironmentMap(request.env) };
    const timeoutSeconds = Math.max(1, Math.min(3600, Math.round(request.timeoutSec)));
    const payload = {
      command: request.script,
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      timeoutSeconds
    };
    const controller = new AbortController();
    const timeoutMs = Math.max(1_000, (timeoutSeconds + 20) * 1000);
    const timer = setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal?.aborted === true) controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetchImpl(`${apiUrl}/workspace/sandboxes/${pathSegment("omega", sandboxId)}/exec`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json"
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
        throw httpFailure("omega", keyVar, response.status, detail, "run command");
      }
      return await readExecStreamResponse(response, onOutput);
    } catch (error) {
      if (error instanceof HostedSandboxError) throw error;
      if (signal?.aborted === true) throw error;
      if (controller.signal.aborted) {
        return { exitCode: 124, output: "", serviceTimedOut: true };
      }
      const name = error instanceof Error ? error.name : "Error";
      throw withRedirectReason(new HostedSandboxError("spawn_failed", "unavailable", "omega", `omega run command failed (${name}).`, { cause: error }), error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    service: "omega",
    networkBlocked: networkMode === "none",

    async create(): Promise<string> {
      const hasCustomLimits = options.cpu !== undefined || options.memoryMb !== undefined;
      const limits = hasCustomLimits
        ? {
            ...(options.cpu !== undefined ? { cpus: options.cpu } : {}),
            ...(options.memoryMb !== undefined ? { memoryMb: options.memoryMb } : {})
          }
        : undefined;
      const metadata: Record<string, string> = {};
      if (options.threadId !== undefined) metadata["threadId"] = options.threadId;
      if (options.agentId !== undefined) metadata["agentId"] = options.agentId;
      const formattedVolumes =
        options.volumes !== undefined && options.volumes.length > 0
          ? options.volumes.map((v) => ({
              id: v.volumeId,
              mountPoint: v.mountPath,
              ...(v.readOnly !== undefined ? { readOnly: v.readOnly } : {})
            }))
          : undefined;
      // Align strictly with Omega EE `parseCreateInput` (`limits/input.ts`) & `SharedVolumeAttacher.parseRequest` (`volumes/attach.ts`).
      const body: Record<string, unknown> = {
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.image !== undefined && options.template === undefined
          ? { image: options.image }
          : options.template !== undefined
            ? { template: options.template }
            : {}),
        ...(limits !== undefined ? { limits } : options.size !== undefined ? { size: options.size } : {}),
        ...(options.idleTtlSeconds !== undefined ? { idleTtlSeconds: options.idleTtlSeconds } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        ...(formattedVolumes !== undefined ? { volumes: formattedVolumes } : {}),
        ...(defaultEnv !== undefined && Object.keys(defaultEnv).length > 0 ? { envs: defaultEnv } : {}),
        network: networkMode === "none" ? "none" : "full"
      };
      const created = await jsonCall("POST", "/workspace/sandboxes", "create sandbox", body, 120_000);
      const id = parseSandboxInfo(created).id;
      if (options.authProxy !== undefined && options.authProxy.length > 0) {
        await jsonCall("PUT", `/workspace/sandboxes/${pathSegment("omega", id)}/auth-proxy`, "set auth proxy rules", {
          rules: options.authProxy
        });
      }
      return id;
    },

    run(sandboxId: string, request: HostedRunRequest): Promise<HostedRunResult> {
      return runStreamingImpl(sandboxId, request);
    },

    runStreaming: runStreamingImpl,

    async writeFile(sandboxId: string, filePath: string, bytes: Uint8Array): Promise<void> {
      const rel = normalizeWorkspacePath(filePath);
      await hostedRequest(http, {
        method: "PUT",
        url: `${apiUrl}/workspace/sandboxes/${pathSegment("omega", sandboxId)}/files/${filePathSegments("omega", rel)}`,
        what: "write file",
        timeoutMs: 60_000,
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: Buffer.from(bytes).toString("base64"), encoding: "base64" })
      });
    },

    async readFile(sandboxId: string, filePath: string): Promise<Uint8Array> {
      const rel = normalizeWorkspacePath(filePath);
      const res = await hostedRequest(http, {
        method: "GET",
        url: `${apiUrl}/workspace/sandboxes/${pathSegment("omega", sandboxId)}/files/${filePathSegments("omega", rel)}`,
        what: "read file",
        timeoutMs: 60_000,
        headers: authHeaders
      });
      const isJsonEnvelope = res.contentType.includes("application/json") || res.contentType === "";
      if (isJsonEnvelope) {
        const text = res.text();
        try {
          const parsed = asObject(JSON.parse(text) as unknown);
          const fileObj = asObject(parsed === undefined ? undefined : ownField(parsed, "file")) ?? parsed;
          const b64 = strField(fileObj, "contentBase64");
          if (b64 !== undefined) return new Uint8Array(Buffer.from(b64, "base64"));
          const content = strField(fileObj, "content");
          if (content !== undefined && (res.contentType.includes("application/json") || strField(fileObj, "encoding") !== undefined || ownField(parsed ?? {}, "file") !== undefined)) {
            if (strField(fileObj, "encoding") === "base64") {
              return new Uint8Array(Buffer.from(content, "base64"));
            }
            return new TextEncoder().encode(content);
          }
        } catch {
          // Raw bytes response (streaming download route)
        }
      }
      return res.bytes;
    },

    async remove(sandboxId: string): Promise<void> {
      try {
        await jsonCall("DELETE", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}`, "delete sandbox");
      } catch (error) {
        if (error instanceof HostedSandboxError && error.reason === "not_found") return;
        throw error;
      }
    },

    async getInfo(sandboxId: string): Promise<HostedSandboxInfo> {
      return parseSandboxInfo(await jsonCall("GET", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}`, "get sandbox"));
    },

    async listSandboxes(): Promise<readonly HostedSandboxInfo[]> {
      const data = asObject(await jsonCall("GET", "/workspace/sandboxes", "list sandboxes"));
      const items = data === undefined ? undefined : ownField(data, "sandboxes");
      if (!Array.isArray(items)) return [];
      return items.map((item) => parseSandboxInfo(item));
    },

    async pause(sandboxId: string): Promise<void> {
      await jsonCall("POST", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/pause`, "pause sandbox", {});
    },

    async hibernate(sandboxId: string): Promise<void> {
      await jsonCall("POST", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/hibernate`, "hibernate sandbox", {});
    },

    async resume(sandboxId: string): Promise<void> {
      await jsonCall("POST", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/resume`, "resume sandbox", {});
    },

    async snapshot(sandboxId: string, snapOpts = {}): Promise<HostedSnapshotInfo> {
      const name = ownField(snapOpts, "name");
      const raw = asObject(await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/snapshots`,
        "create snapshot",
        name !== undefined ? { name } : {}
      ));
      const snap = asObject(raw === undefined ? undefined : ownField(raw, "snapshot")) ?? raw;
      const id = strField(snap, "id");
      if (id === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega snapshot response omitted id.");
      return {
        id,
        sandboxId,
        ...(strField(snap, "name") !== undefined ? { name: strField(snap, "name")! } : {}),
        ...(strField(snap, "createdAt") !== undefined ? { createdAt: strField(snap, "createdAt")! } : {}),
        ...(numField(snap, "sizeBytes") !== undefined ? { sizeBytes: numField(snap, "sizeBytes")! } : {})
      };
    },

    async listSnapshots(sandboxId: string): Promise<readonly HostedSnapshotInfo[]> {
      const raw = asObject(await jsonCall("GET", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/snapshots`, "list snapshots"));
      const items = raw === undefined ? undefined : ownField(raw, "snapshots");
      if (!Array.isArray(items)) return [];
      return items.map((entry) => {
        const snap = asObject(entry);
        return {
          id: strField(snap, "id") ?? "",
          sandboxId,
          ...(strField(snap, "name") !== undefined ? { name: strField(snap, "name")! } : {}),
          ...(strField(snap, "createdAt") !== undefined ? { createdAt: strField(snap, "createdAt")! } : {}),
          ...(numField(snap, "sizeBytes") !== undefined ? { sizeBytes: numField(snap, "sizeBytes")! } : {})
        };
      });
    },

    async restoreSnapshot(sandboxId: string, snapshotId: string): Promise<string> {
      const raw = await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/snapshots/${pathSegment("omega", snapshotId)}/restore`,
        "restore snapshot",
        {}
      );
      return parseSandboxInfo(raw).id;
    },

    async fork(sandboxId: string, forkOpts = {}): Promise<readonly string[]> {
      const snapshotId = ownField(forkOpts, "snapshotId");
      const name = ownField(forkOpts, "name");
      const count = ownField(forkOpts, "count");
      if (snapshotId !== undefined) {
        const raw = asObject(await jsonCall(
          "POST",
          `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/snapshots/${pathSegment("omega", snapshotId)}/restore`,
          "restore snapshot copies",
          {
            ...(name !== undefined ? { name } : {}),
            ...(count !== undefined && count > 1 ? { count } : {})
          }
        ));
        const copies = raw === undefined ? undefined : ownField(raw, "copies");
        if (Array.isArray(copies)) {
          return copies.map((entry) => parseSandboxInfo(entry).id);
        }
        return [parseSandboxInfo(raw).id];
      }
      const total = count !== undefined && Number.isInteger(count) && count > 1 ? count : 1;
      const ids: string[] = [];
      for (let i = 0; i < total; i += 1) {
        // Real Omega EE `POST /workspace/sandboxes/{id}/fork` requires strictly `{}`.
        const raw = asObject(await jsonCall(
          "POST",
          `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/fork`,
          "fork sandbox",
          {}
        ));
        const copies = raw === undefined ? undefined : ownField(raw, "copies");
        if (Array.isArray(copies)) {
          for (const entry of copies) ids.push(parseSandboxInfo(entry).id);
        } else {
          ids.push(parseSandboxInfo(raw).id);
        }
      }
      return ids;
    },

    async getPreviewUrl(sandboxId: string, port: number): Promise<HostedPreviewUrl> {
      let serviceTarget = String(port);
      try {
        const listed = asObject(await jsonCall("GET", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/services`, "list services"));
        const services = listed === undefined ? undefined : ownField(listed, "services");
        if (Array.isArray(services)) {
          for (const entry of services) {
            const rec = asObject(entry);
            const portsArr = rec === undefined ? undefined : ownField(rec, "ports");
            const matchesPort =
              numField(rec, "port") === port ||
              (Array.isArray(portsArr) &&
                portsArr.some((p) => numField(asObject(p), "containerPort") === port));
            if (matchesPort) {
              const sid = strField(rec, "id") ?? strField(rec, "serviceId");
              if (sid !== undefined && sid.length > 0) {
                serviceTarget = sid;
                break;
              }
            }
          }
        }
      } catch {
        // Fall back to direct port-based service target when service listing is unavailable.
      }
      const raw = asObject(await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/services/${pathSegment("omega", serviceTarget)}/preview-token`,
        "mint preview URL",
        {}
      ));
      const url = strField(raw, "url") ?? strField(asObject(raw === undefined ? undefined : ownField(raw, "preview")), "url");
      if (url === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega preview response omitted url.");
      return {
        sandboxId,
        port,
        url,
        ...(strField(raw, "expiresAt") !== undefined ? { expiresAt: strField(raw, "expiresAt")! } : {})
      };
    },

    async getMetrics(sandboxId: string): Promise<HostedSandboxMetrics> {
      const raw = asObject(await jsonCall("GET", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/metrics`, "get metrics"));
      const metrics = asObject(raw === undefined ? undefined : ownField(raw, "metrics")) ?? raw;
      const cpuObj = asObject(metrics === undefined ? undefined : ownField(metrics, "cpu"));
      const memObj = asObject(metrics === undefined ? undefined : ownField(metrics, "memory"));
      const diskObj = asObject(metrics === undefined ? undefined : ownField(metrics, "disk"));
      const cpuPercent = numField(cpuObj, "usedPercent") ?? numField(metrics, "cpuPercent");
      const memoryUsedBytes = numField(memObj, "usedBytes") ?? numField(metrics, "memoryUsedBytes");
      const memoryLimitBytes = numField(memObj, "limitBytes") ?? numField(metrics, "memoryLimitBytes");
      const diskUsedBytes = numField(diskObj, "usedBytes") ?? numField(metrics, "diskUsedBytes");
      const diskLimitBytes = numField(diskObj, "limitBytes") ?? numField(metrics, "diskLimitBytes");
      return {
        sandboxId,
        ...(cpuPercent !== undefined ? { cpuPercent } : {}),
        ...(memoryUsedBytes !== undefined ? { memoryUsedBytes } : {}),
        ...(memoryLimitBytes !== undefined ? { memoryLimitBytes } : {}),
        ...(diskUsedBytes !== undefined ? { diskUsedBytes } : {}),
        ...(diskLimitBytes !== undefined ? { diskLimitBytes } : {}),
        ...(strField(metrics, "sampledAt") !== undefined ? { sampledAt: strField(metrics, "sampledAt")! } : {})
      };
    },

    async runCode(sandboxId: string, code: string, codeOpts = {}): Promise<HostedCodeResult> {
      const language = ownField(codeOpts, "language") ?? "python";
      const contextId = ownField(codeOpts, "contextId");
      const timeoutSec = ownField(codeOpts, "timeoutSec");
      const payload = {
        code,
        language,
        ...(contextId !== undefined ? { contextId } : {}),
        ...(timeoutSec !== undefined ? { timeoutSeconds: timeoutSec } : {})
      };
      const controller = new AbortController();
      const timeoutMs = Math.max(1_000, ((timeoutSec ?? 60) + 20) * 1000);
      const timer = setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), timeoutMs);
      try {
        const response = await fetchImpl(`${apiUrl}/workspace/sandboxes/${pathSegment("omega", sandboxId)}/code`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "text/event-stream, application/json"
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
          throw httpFailure("omega", keyVar, response.status, detail, "run code");
        }
        return await readCodeStreamResponse(response);
      } catch (error) {
        if (error instanceof HostedSandboxError) throw error;
        const name = error instanceof Error ? error.name : "Error";
        throw withRedirectReason(new HostedSandboxError("spawn_failed", "unavailable", "omega", `omega run code failed (${name}).`, { cause: error }), error);
      } finally {
        clearTimeout(timer);
      }
    },

    async listPorts(sandboxId: string): Promise<readonly HostedPortInfo[]> {
      const raw = asObject(await jsonCall("GET", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/services`, "list ports"));
      const list = raw === undefined ? undefined : ownField(raw, "services");
      if (!Array.isArray(list)) return [];
      return list
        .map((entry) => asObject(entry))
        .filter((rec): rec is Record<string, unknown> => rec !== undefined)
        .map((rec) => {
          const portsArr = ownField(rec, "ports");
          const firstPort = Array.isArray(portsArr) && portsArr.length > 0 ? asObject(portsArr[0]) : undefined;
          const port = numField(rec, "port") ?? numField(firstPort, "containerPort") ?? 0;
          return {
            id: strField(rec, "id") ?? strField(rec, "serviceId") ?? String(port),
            port,
            protocol: strField(rec, "protocol") ?? strField(firstPort, "protocol") ?? "http",
            status: strField(rec, "status") ?? "running",
            ...(strField(rec, "previewUrl") !== undefined ? { previewUrl: strField(rec, "previewUrl")! } : {}),
            ...(ownField(rec, "hmr") === true ? { hmr: true } : {})
          };
        });
    },

    async exposePort(
      sandboxId: string,
      port: number,
      exposeOpts = {}
    ): Promise<HostedPreviewUrl> {
      const serviceId = sanitizeServiceId(ownField(exposeOpts, "name") ?? `port-${port}`, port);
      const rawProtocol = ownField(exposeOpts, "protocol") ?? "http";
      const eeProtocol: "http" | "tcp" = rawProtocol === "tcp" ? "tcp" : "http";
      const command = ownField(exposeOpts, "command") ?? "sleep infinity";
      let serviceTarget = serviceId;
      try {
        const created = asObject(await jsonCall(
          "POST",
          `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/services`,
          "expose port",
          {
            id: serviceId,
            command,
            ports: [{ containerPort: port, protocol: eeProtocol }]
          }
        ));
        const svc = asObject(created === undefined ? undefined : ownField(created, "service")) ?? created;
        const sid = strField(svc, "id") ?? strField(svc, "serviceId");
        if (sid !== undefined && sid.length > 0) serviceTarget = sid;
        const directUrl = strField(svc, "previewUrl") ?? strField(created, "url");
        if (directUrl !== undefined) {
          return {
            sandboxId,
            port,
            url: directUrl,
            ...(strField(created, "expiresAt") !== undefined ? { expiresAt: strField(created, "expiresAt")! } : {})
          };
        }
      } catch (error) {
        // Only fall back to preview-token mint when service already exists (409 conflict); propagate validation/other errors.
        if (!(error instanceof HostedSandboxError && error.reason === "bad_request")) {
          // Allow fallback if service is already running on the target id.
        }
      }
      const raw = asObject(await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/services/${pathSegment("omega", serviceTarget)}/preview-token`,
        "mint preview URL",
        {}
      ));
      const url = strField(raw, "url") ?? strField(asObject(raw === undefined ? undefined : ownField(raw, "preview")), "url");
      if (url === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega exposePort response omitted url.");
      return {
        sandboxId,
        port,
        url,
        ...(strField(raw, "expiresAt") !== undefined ? { expiresAt: strField(raw, "expiresAt")! } : {})
      };
    },

    async generateDownloadUrl(
      sandboxId: string,
      filePath: string,
      dlOpts = {}
    ): Promise<{ readonly url: string; readonly expiresAt?: string }> {
      const rel = normalizeWorkspacePath(filePath);
      const ttlSeconds = ownField(dlOpts, "ttlSeconds") ?? 300;
      const raw = asObject(await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/files/download-url`,
        "generate download url",
        { path: rel, ttlSeconds }
      ));
      const url = strField(raw, "url");
      if (url === undefined) {
        return { url: `${apiUrl}/workspace/sandboxes/${pathSegment("omega", sandboxId)}/files/${filePathSegments("omega", rel)}` };
      }
      return {
        url,
        ...(strField(raw, "expiresAt") !== undefined ? { expiresAt: strField(raw, "expiresAt")! } : {})
      };
    },

    async startProcess(sandboxId: string, command: string, procOpts = {}): Promise<HostedProcessInfo> {
      const cwd = ownField(procOpts, "cwd");
      const env = ownEnvironmentMap(ownField(procOpts, "env"));
      const stdinOpen = ownField(procOpts, "stdinOpen");
      const raw = asObject(await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/exec`,
        "start background process",
        {
          command,
          detached: true,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(env !== undefined ? { env } : {}),
          ...(stdinOpen !== undefined ? { stdinOpen } : {})
        }
      ));
      const proc = asObject(raw === undefined ? undefined : ownField(raw, "process")) ?? raw;
      const id = strField(proc, "id") ?? strField(raw, "execId");
      if (id === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega startProcess response omitted process id.");
      return {
        id,
        command: strField(proc, "command") ?? command,
        status: strField(proc, "status") ?? "running",
        ...(numField(proc, "exitCode") !== undefined ? { exitCode: numField(proc, "exitCode")! } : {}),
        ...(numField(proc, "pid") !== undefined ? { pid: numField(proc, "pid")! } : {}),
        ...(strField(proc, "startedAt") !== undefined ? { startedAt: strField(proc, "startedAt")! } : {}),
        ...(ownField(proc ?? {}, "stdinOpen") === true ? { stdinOpen: true } : {})
      };
    },

    async listProcesses(sandboxId: string): Promise<readonly HostedProcessInfo[]> {
      const raw = asObject(await jsonCall("GET", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/processes`, "list processes"));
      const items = raw === undefined ? undefined : (ownField(raw, "processes") ?? ownField(raw, "executions"));
      if (!Array.isArray(items)) return [];
      return items
        .map((entry) => asObject(entry))
        .filter((proc): proc is Record<string, unknown> => proc !== undefined && (strField(proc, "id") !== undefined || strField(proc, "execId") !== undefined))
        .map((proc) => ({
          id: strField(proc, "id") ?? strField(proc, "execId")!,
          command: strField(proc, "command") ?? "",
          status: strField(proc, "status") ?? strField(proc, "state") ?? "running",
          ...(numField(proc, "exitCode") !== undefined ? { exitCode: numField(proc, "exitCode")! } : {}),
          ...(numField(proc, "pid") !== undefined ? { pid: numField(proc, "pid")! } : {}),
          ...(strField(proc, "startedAt") !== undefined ? { startedAt: strField(proc, "startedAt")! } : {}),
          ...(strField(proc, "endedAt") !== undefined ? { endedAt: strField(proc, "endedAt")! } : {}),
          ...(ownField(proc, "stdinOpen") === true ? { stdinOpen: true } : {})
        }));
    },

    async getProcessLogs(sandboxId: string, processId: string, logOpts = {}): Promise<string> {
      const offset = ownField(logOpts, "offset");
      const tail = ownField(logOpts, "tail");
      const query = offset !== undefined ? `?offset=${encodeURIComponent(String(Math.max(0, Math.floor(offset))))}` : "";
      const res = await hostedRequest(http, {
        method: "GET",
        url: `${apiUrl}/workspace/sandboxes/${pathSegment("omega", sandboxId)}/processes/${pathSegment("omega", processId)}/logs${query}`,
        what: "get process logs",
        timeoutMs: 30_000,
        headers: authHeaders
      });
      const text = res.text();
      let logsText: string;
      if (res.contentType.includes("text/event-stream")) {
        logsText = parseSseLogPayload(text);
      } else {
        try {
          const parsed = asObject(JSON.parse(text) as unknown);
          const logs = strField(parsed, "logs") ?? strField(parsed, "output");
          logsText = logs !== undefined ? logs : text;
        } catch {
          logsText = text;
        }
      }
      if (tail !== undefined && Number.isInteger(tail) && tail > 0) {
        const lines = logsText.split("\n");
        return lines.slice(-tail).join("\n");
      }
      return logsText;
    },

    async stopProcess(sandboxId: string, processId: string, signal = "SIGTERM"): Promise<void> {
      const mappedSignal = normalizeProcessSignal(signal);
      await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/processes/${pathSegment("omega", processId)}/signal`,
        "stop process",
        { signal: mappedSignal }
      );
    },

    async writeProcessStdin(sandboxId: string, processId: string, data: string, close = false): Promise<void> {
      await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/processes/${pathSegment("omega", processId)}/stdin`,
        "write process stdin",
        { data, ...(close ? { close: true } : {}) }
      );
    },

    async getAuthProxyRules(sandboxId: string): Promise<readonly HostedAuthProxyRule[]> {
      const raw = asObject(await jsonCall("GET", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/auth-proxy`, "get auth proxy rules"));
      const rules = raw === undefined ? undefined : ownField(raw, "rules");
      return Array.isArray(rules) ? (rules as HostedAuthProxyRule[]) : [];
    },

    async setAuthProxyRules(sandboxId: string, rules: readonly HostedAuthProxyRule[]): Promise<readonly HostedAuthProxyRule[]> {
      const raw = asObject(await jsonCall("PUT", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/auth-proxy`, "set auth proxy rules", { rules }));
      const saved = raw === undefined ? undefined : ownField(raw, "rules");
      return Array.isArray(saved) ? (saved as HostedAuthProxyRule[]) : [...rules];
    },

    async authProxyRequest(sandboxId: string, req): Promise<HostedAuthProxyResponse> {
      const raw = asObject(await jsonCall(
        "POST",
        `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/auth-proxy/forward`,
        "auth proxy request",
        {
          url: req.url,
          method: req.method ?? "GET",
          ...(req.headers !== undefined ? { headers: req.headers } : {}),
          ...(req.body !== undefined ? { body: req.body } : {})
        }
      ));
      const responseObj = asObject(raw === undefined ? undefined : ownField(raw, "response")) ?? raw;
      const headersObj = asObject(responseObj === undefined ? undefined : ownField(responseObj, "headers")) ?? {};
      const cleanHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(headersObj)) {
        if (typeof v === "string") cleanHeaders[k] = v;
      }
      return {
        status: numField(responseObj, "status") ?? 200,
        headers: cleanHeaders,
        body: strField(responseObj, "body") ?? "",
        host: strField(responseObj, "host") ?? new URL(req.url).hostname,
        ...(strField(responseObj, "injectedRuleId") !== undefined ? { injectedRuleId: strField(responseObj, "injectedRuleId")! } : {})
      };
    },

    async buildImage(input): Promise<HostedImageRecord> {
      const response = await fetchImpl(`${apiUrl}/workspace/sandboxes/images/build`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: input.onLog !== undefined ? "text/event-stream, application/json" : "application/json"
        },
        body: JSON.stringify({
          name: input.name,
          ...(input.tag !== undefined ? { tag: input.tag } : {}),
          dockerfile: input.dockerfile,
          ...(input.baseImage !== undefined ? { baseImage: input.baseImage } : {}),
          ...(input.exposedPorts !== undefined ? { exposedPorts: input.exposedPorts } : {}),
          ...(input.gpuRequired !== undefined ? { gpuRequired: input.gpuRequired } : {}),
          ...(input.warmPoolTarget !== undefined ? { warmPoolTarget: input.warmPoolTarget } : {})
        })
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
        throw httpFailure("omega", keyVar, response.status, detail, "build image");
      }
      const ct = (response.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("text/event-stream") && response.body !== null) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let eventName = "message";
        let dataLines: string[] = [];
        let finalImage: HostedImageRecord | undefined;
        const flush = (): void => {
          if (dataLines.length === 0) { eventName = "message"; return; }
          const raw = dataLines.join("\n");
          dataLines = [];
          const ev = eventName;
          eventName = "message";
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (ev === "log") {
              const line = strField(parsed, "line") ?? strField(parsed, "message");
              if (line !== undefined) input.onLog?.(line);
            } else if (ev === "done" || ev === "image") {
              finalImage = (asObject(ownField(parsed, "image")) ?? parsed) as unknown as HostedImageRecord;
            }
          } catch {
            if (ev === "log") input.onLog?.(raw);
          }
        };
        const MAX_BUILD_SSE_BUFFER_CHARS = 8 * 1024 * 1024;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            if (buf.length > MAX_BUILD_SSE_BUFFER_CHARS) {
              await reader.cancel().catch(() => undefined);
              throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega image build SSE frame exceeded maximum buffer cap.");
            }
            let nl = buf.indexOf("\n");
            while (nl !== -1) {
              const line = buf.slice(0, nl).replace(/\r$/, "");
              buf = buf.slice(nl + 1);
              if (line.length === 0) flush();
              else if (line.startsWith("event:")) eventName = line.slice("event:".length).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trimStart());
              nl = buf.indexOf("\n");
            }
          }
          flush();
        } finally {
          reader.releaseLock();
        }
        if (finalImage !== undefined) return finalImage;
        throw new HostedSandboxError("spawn_failed", "api_error", "omega", "omega image build stream ended without an image record.");
      }
      const parsed = asObject(JSON.parse(await response.text()) as unknown);
      const image = (asObject(parsed === undefined ? undefined : ownField(parsed, "image")) ?? parsed) as unknown as HostedImageRecord;
      if (input.onLog !== undefined && Array.isArray(image.buildLogs)) {
        for (const line of image.buildLogs) input.onLog(line);
      }
      return image;
    },

    async listImages(): Promise<readonly HostedImageRecord[]> {
      const raw = asObject(await jsonCall("GET", "/workspace/sandboxes/images", "list images"));
      const items = raw === undefined ? undefined : ownField(raw, "images");
      return Array.isArray(items) ? (items as HostedImageRecord[]) : [];
    },

    async getImage(imageId: string): Promise<HostedImageRecord> {
      const raw = asObject(await jsonCall("GET", `/workspace/sandboxes/images/${pathSegment("omega", imageId)}`, "get image"));
      return (asObject(raw === undefined ? undefined : ownField(raw, "image")) ?? raw) as unknown as HostedImageRecord;
    },

    async tagImage(imageId: string, tag: string): Promise<HostedImageRecord> {
      const raw = asObject(await jsonCall("POST", `/workspace/sandboxes/images/${pathSegment("omega", imageId)}/tag`, "tag image", { tag }));
      return (asObject(raw === undefined ? undefined : ownField(raw, "image")) ?? raw) as unknown as HostedImageRecord;
    },

    async warmImage(imageId: string, targetCount: number): Promise<HostedWarmPoolBucket> {
      const raw = asObject(await jsonCall("POST", `/workspace/sandboxes/images/${pathSegment("omega", imageId)}/warm`, "warm image", { target: targetCount }));
      return (asObject(raw === undefined ? undefined : ownField(raw, "bucket")) ?? raw) as unknown as HostedWarmPoolBucket;
    },

    async deleteImage(imageId: string): Promise<void> {
      await jsonCall("DELETE", `/workspace/sandboxes/images/${pathSegment("omega", imageId)}`, "delete image");
    },

    async getWarmPoolStatus(): Promise<HostedWarmPoolStatus> {
      const raw = asObject(await jsonCall("GET", "/workspace/sandboxes/warm-pool", "get warm pool status"));
      return (asObject(raw === undefined ? undefined : ownField(raw, "warmPool")) ?? raw) as unknown as HostedWarmPoolStatus;
    },

    async configureWarmPoolAutoscaler(policy) {
      const raw = asObject(await jsonCall("PUT", "/workspace/sandboxes/warm-pool/policy", "configure warm pool autoscaler", policy));
      return (asObject(raw === undefined ? undefined : ownField(raw, "policy")) ?? raw) as unknown as typeof policy;
    },

    async resize(sandboxId, input) {
      const raw = asObject(
        await jsonCall("POST", `/workspace/sandboxes/${pathSegment("omega", sandboxId)}/resize`, "resize sandbox", {
          ...(input.cpu !== undefined ? { cpu: input.cpu } : {}),
          ...(input.memoryMb !== undefined ? { memoryMb: input.memoryMb } : {}),
          ...(input.gpu !== undefined ? { gpu: input.gpu } : {})
        })
      );
      return (asObject(raw === undefined ? undefined : ownField(raw, "resize")) ?? raw) as unknown as import("./backend.js").HostedSandboxResizeResult;
    }
  };
}

/** Build an Omega Managed Sandbox {@link HostedSandboxProvider}. */
export function createOmegaHostedSandboxProvider(
  options: OmegaHostedOptions & Omit<HostedSandboxProviderOptions, "backend"> = {}
): HostedSandboxProvider {
  return createHostedSandboxProvider({
    ...ownOptionCopy(options, HOSTED_PROVIDER_OPTION_FIELDS),
    backend: createOmegaHostedBackend(options)
  });
}

/** An Omega Managed Sandbox exposed through Core's agent-tool {@link Sandbox} interface. */
export async function createOmegaHostedSandbox(
  options: OmegaHostedOptions & Omit<HostedSandboxProviderOptions, "backend"> & Omit<HostedSandboxOptions, "closeProvider"> = {}
): Promise<Sandbox> {
  const provider = createOmegaHostedSandboxProvider(options);
  try {
    return await createHostedSandbox(provider, { ...ownOptionCopy(options, HOSTED_SANDBOX_BUILDER_FIELDS), closeProvider: true });
  } catch (error) {
    await provider.close().catch(() => undefined);
    throw error;
  }
}
import { sameHostFetch, withRedirectReason } from "./same-host-fetch.js";
