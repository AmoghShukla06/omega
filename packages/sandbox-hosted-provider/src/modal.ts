/**
 * @module modal
 *
 * Modal Sandboxes backend for the hosted provider over Modal's HTTPS sandbox control plane
 * (`MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET`), supporting create, exec (with NDJSON/JSON streaming),
 * file read/write, filesystem snapshots, encrypted port tunnels, info/listing, and termination.
 */
import type { Sandbox, SandboxPolicy } from "@omega/core";
import type {
  HostedBackend,
  HostedPreviewUrl,
  HostedRunRequest,
  HostedRunResult,
  HostedSandboxInfo,
  HostedSnapshotInfo,
  HostedStreamingRunRequest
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
import { pathSegment } from "./path-segment.js";

export const MODAL_TOKEN_ID_VARIABLE = "MODAL_TOKEN_ID";
export const MODAL_TOKEN_SECRET_VARIABLE = "MODAL_TOKEN_SECRET";
export const MODAL_OWNER_LABEL = "omega.owner";
export const MODAL_OWNER_VALUE = "omega-sandbox-hosted";
const DEFAULT_MODAL_API_URL = "https://api.modal.com";

/** Options for {@link createModalBackend} and {@link createModalSandboxProvider}. */
export interface ModalOptions {
  /** Modal token ID (`MODAL_TOKEN_ID`). */
  readonly tokenId?: string;
  /** Modal token secret (`MODAL_TOKEN_SECRET`). */
  readonly tokenSecret?: string;
  /** Control-plane URL override (default `MODAL_API_URL`, else `https://api.modal.com`). */
  readonly apiUrl?: string;
  /** Modal app name owning created sandboxes (default `"omega-sandbox"`). */
  readonly appName?: string;
  /** Container image tag or Modal image ID (default `"debian:bookworm-slim"`). */
  readonly image?: string;
  /** Allocated CPU cores (e.g. `1`, `2`). */
  readonly cpu?: number;
  /** Allocated memory in MiB (e.g. `1024`, `4096`). */
  readonly memoryMiB?: number;
  /** Maximum lifetime in seconds (default `1800`). */
  readonly timeoutSec?: number;
  /** Idle shutdown timeout in seconds. */
  readonly idleTimeoutSec?: number;
  /** Block all outbound network traffic when `true`. */
  readonly blockNetwork?: boolean;
  /** Outbound CIDR allowlist when network is restricted. */
  readonly cidrAllowlist?: readonly string[];
  /** Ports exposed as encrypted HTTPS tunnels. */
  readonly encryptedPorts?: readonly number[];
  /** Environment variables injected at sandbox creation. */
  readonly env?: Readonly<Record<string, string>>;
  /** Extra labels merged with the Omega ownership label. */
  readonly labels?: Readonly<Record<string, string>>;
  /** Named Modal Volumes to mount (`{ "/mnt/data": "my-vol" }`). */
  readonly volumes?: Readonly<Record<string, string>>;
  /** Replaces global `fetch` (tests, proxies). */
  readonly fetch?: FetchLike;
}

const MODAL_OPTION_FIELDS = [
  "tokenId", "tokenSecret", "apiUrl", "appName", "image", "cpu", "memoryMiB", "timeoutSec",
  "idleTimeoutSec", "blockNetwork", "cidrAllowlist", "encryptedPorts", "env", "labels", "volumes", "fetch"
] as const satisfies readonly (keyof ModalOptions)[];
const modalOptionFieldsComplete: EveryField<ModalOptions, typeof MODAL_OPTION_FIELDS> = true;
void modalOptionFieldsComplete;

const HOSTED_SANDBOX_BUILDER_FIELDS = ["files", "label"] as const satisfies readonly (keyof HostedSandboxOptions)[];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function strOf(rec: Record<string, unknown> | undefined, key: string): string | undefined {
  if (rec === undefined) return undefined;
  const v = ownField(rec, key);
  return typeof v === "string" ? v : undefined;
}

function numOf(rec: Record<string, unknown> | undefined, key: string): number | undefined {
  if (rec === undefined) return undefined;
  const v = ownField(rec, key);
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Map an Omega {@link SandboxPolicy} to {@link ModalOptions}. */
export function modalOptionsFromPolicy(policy: SandboxPolicy): ModalOptions {
  for (const forbidden of ["inheritEnv", "secretEnv", "root"] as const) {
    if (Object.hasOwn(policy, forbidden) && (policy as unknown as Record<string, unknown>)[forbidden] !== undefined) {
      throw new Error(`Remote sandbox policy sets ${forbidden}, which applies only to mode 'local' or 'docker'. Remove ${forbidden} from the remote policy.`);
    }
  }
  const network = ownField(policy, "network");
  const allow = (ownField(policy, "egressAllowlist") ?? []).map((h) => h.trim()).filter((h) => h.length > 0);
  if (network === "egress" && allow.length === 0) {
    throw new Error("Remote sandbox network 'egress' needs a non-empty egressAllowlist; 'egress' never means unrestricted network.");
  }
  assertSafeHostedEgressAllowlist("modal", allow);
  return {
    ...(ownField(policy, "image") === undefined ? {} : { image: ownField(policy, "image")! }),
    ...(ownField(policy, "env") === undefined ? {} : { env: ownEnvironmentMap(ownField(policy, "env"))! }),
    ...(network === "none" ? { blockNetwork: true } : {}),
    ...(network === "egress" ? { blockNetwork: false, cidrAllowlist: allow } : {})
  };
}

/** Build the Modal Sandboxes {@link HostedBackend}. */
export function createModalBackend(options: ModalOptions = {}): HostedBackend {
  options = ownOptionCopy(options, MODAL_OPTION_FIELDS);
  const tokenId = options.tokenId ?? hostVariable(MODAL_TOKEN_ID_VARIABLE);
  const tokenSecret = options.tokenSecret ?? hostVariable(MODAL_TOKEN_SECRET_VARIABLE);
  if (tokenId === undefined || tokenId.trim().length === 0 || tokenSecret === undefined || tokenSecret.trim().length === 0) {
    throw missingApiKeyError("modal", `${MODAL_TOKEN_ID_VARIABLE} and ${MODAL_TOKEN_SECRET_VARIABLE}`);
  }
  const apiUrl = assertSafeBaseUrl("modal", (options.apiUrl ?? hostVariable("MODAL_API_URL") ?? DEFAULT_MODAL_API_URL).trim());
  assertSafeHostedEgressAllowlist("modal", options.cidrAllowlist);
  const fetchImpl: FetchLike = sameHostFetch<FetchLike>(options.fetch ?? ((input, init) => fetch(input, init)));
  const http: HostedHttpConfig = {
    service: "modal",
    keyVariable: MODAL_TOKEN_ID_VARIABLE,
    fetchImpl
  };
  const headers: Record<string, string> = {
    "X-Modal-Token-Id": tokenId.trim(),
    "X-Modal-Token-Secret": tokenSecret.trim()
  };

  const jsonCall = async (
    method: "GET" | "POST" | "DELETE",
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
      headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal })
    });
    const text = res.text();
    return text.length === 0 ? {} : (JSON.parse(text) as unknown);
  };

  const parseInfo = (raw: unknown): HostedSandboxInfo => {
    const rec = asRecord(raw);
    const id = strOf(rec, "sandbox_id") ?? strOf(rec, "id");
    if (id === undefined || id.length === 0) {
      throw new HostedSandboxError("spawn_failed", "api_error", "modal", "modal did not return a sandbox id.");
    }
    return {
      id,
      service: "modal",
      state: strOf(rec, "state") ?? strOf(rec, "status") ?? "running",
      ...(strOf(rec, "image") !== undefined ? { template: strOf(rec, "image")! } : {}),
      ...(strOf(rec, "created_at") !== undefined ? { startedAt: strOf(rec, "created_at")! } : {})
    };
  };

  const runStreamingImpl = async (sandboxId: string, request: HostedStreamingRunRequest): Promise<HostedRunResult> => {
    const signal = ownField(request, "signal");
    const onOutput = ownField(request, "onOutput");
    const controller = new AbortController();
    const timeoutMs = Math.max(1_000, (request.timeoutSec + 20) * 1000);
    const timer = setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal?.aborted === true) controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetchImpl(`${apiUrl}/v1/sandboxes/${pathSegment("modal", sandboxId)}/exec`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: onOutput !== undefined ? "application/x-ndjson, application/json" : "application/json"
        },
        body: JSON.stringify({
          command: ["sh", "-c", request.script],
          env: ownEnvironmentMap(request.env),
          timeout: request.timeoutSec,
          stream: onOutput !== undefined
        }),
        signal: controller.signal
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
        throw httpFailure("modal", MODAL_TOKEN_ID_VARIABLE, response.status, detail, "run command");
      }
      const ct = (response.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("ndjson") && response.body !== null) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let output = "";
        let exitCode = 0;
        let timedOut = false;
        const processLine = (line: string): void => {
          const trimmed = line.trim();
          if (trimmed.length === 0) return;
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(trimmed) as unknown;
          } catch {
            return; // Ignore keepalive/comment frames without crashing the exec stream
          }
          const rec = asRecord(parsedJson);
          const stream = strOf(rec, "stream");
          const data = strOf(rec, "data");
          if ((stream === "stdout" || stream === "stderr") && data !== undefined) {
            output += data;
            onOutput?.({ stream, data });
          }
          const code = numOf(rec, "exit_code") ?? numOf(rec, "exitCode");
          if (code !== undefined) exitCode = code;
          if (rec !== undefined && ownField(rec, "timed_out") === true) timedOut = true;
        };
        const MAX_NDJSON_BUFFER_CHARS = 8 * 1024 * 1024;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            if (buf.length > MAX_NDJSON_BUFFER_CHARS) {
              await reader.cancel().catch(() => undefined);
              throw new HostedSandboxError("spawn_failed", "api_error", "modal", "modal exec NDJSON frame exceeded maximum buffer cap.");
            }
            let nl = buf.indexOf("\n");
            while (nl !== -1) {
              processLine(buf.slice(0, nl));
              buf = buf.slice(nl + 1);
              nl = buf.indexOf("\n");
            }
          }
          buf += decoder.decode();
          if (buf.length > MAX_NDJSON_BUFFER_CHARS) {
            throw new HostedSandboxError("spawn_failed", "api_error", "modal", "modal exec NDJSON frame exceeded maximum buffer cap.");
          }
          if (buf.trim().length > 0) processLine(buf);
        } finally {
          reader.releaseLock();
        }
        return { exitCode, output, ...(timedOut ? { serviceTimedOut: true } : {}) };
      }
      const rec = asRecord(JSON.parse(await response.text()) as unknown);
      const stdout = strOf(rec, "stdout") ?? "";
      const stderr = strOf(rec, "stderr") ?? "";
      const combined = strOf(rec, "output") ?? (stdout + stderr);
      if (onOutput !== undefined) {
        if (stdout.length > 0) onOutput({ stream: "stdout", data: stdout });
        if (stderr.length > 0) onOutput({ stream: "stderr", data: stderr });
      }
      return {
        exitCode: numOf(rec, "exit_code") ?? numOf(rec, "exitCode") ?? 0,
        output: combined,
        ...(rec !== undefined && ownField(rec, "timed_out") === true ? { serviceTimedOut: true } : {})
      };
    } catch (error) {
      if (error instanceof HostedSandboxError) throw error;
      if (signal?.aborted === true) throw error;
      if (controller.signal.aborted) {
        return { exitCode: 124, output: "", serviceTimedOut: true };
      }
      const name = error instanceof Error ? error.name : "Error";
      throw withRedirectReason(new HostedSandboxError("spawn_failed", "unavailable", "modal", `modal run command failed (${name}).`, { cause: error }), error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    service: "modal",
    networkBlocked: options.blockNetwork === true && (options.cidrAllowlist ?? []).length === 0,

    async create(): Promise<string> {
      const body = {
        app_name: options.appName ?? "omega-sandbox",
        image: options.image ?? "debian:bookworm-slim",
        timeout: options.timeoutSec ?? 1800,
        ...(options.idleTimeoutSec !== undefined ? { idle_timeout: options.idleTimeoutSec } : {}),
        ...(options.cpu !== undefined ? { cpu: options.cpu } : {}),
        ...(options.memoryMiB !== undefined ? { memory: options.memoryMiB } : {}),
        ...(options.blockNetwork !== undefined ? { block_network: options.blockNetwork } : {}),
        ...(options.cidrAllowlist !== undefined && options.cidrAllowlist.length > 0 ? { cidr_allowlist: [...options.cidrAllowlist] } : {}),
        ...(options.encryptedPorts !== undefined && options.encryptedPorts.length > 0 ? { encrypted_ports: [...options.encryptedPorts] } : {}),
        ...(options.env !== undefined ? { env: ownEnvironmentMap(options.env) } : {}),
        ...(options.volumes !== undefined ? { volumes: ownEnvironmentMap(options.volumes) } : {}),
        labels: { ...ownEnvironmentMap(options.labels), [MODAL_OWNER_LABEL]: MODAL_OWNER_VALUE }
      };
      const created = await jsonCall("POST", "/v1/sandboxes", "create sandbox", body, 120_000);
      return parseInfo(created).id;
    },

    run(sandboxId: string, request: HostedRunRequest): Promise<HostedRunResult> {
      return runStreamingImpl(sandboxId, request);
    },

    runStreaming: runStreamingImpl,

    async writeFile(sandboxId: string, filePath: string, bytes: Uint8Array): Promise<void> {
      await hostedRequest(http, {
        method: "PUT",
        url: `${apiUrl}/v1/sandboxes/${pathSegment("modal", sandboxId)}/files?path=${encodeURIComponent(filePath)}`,
        what: "write file",
        timeoutMs: 60_000,
        headers: { ...headers, "Content-Type": "application/octet-stream" },
        body: new Uint8Array(bytes)
      });
    },

    async readFile(sandboxId: string, filePath: string): Promise<Uint8Array> {
      const res = await hostedRequest(http, {
        method: "GET",
        url: `${apiUrl}/v1/sandboxes/${pathSegment("modal", sandboxId)}/files?path=${encodeURIComponent(filePath)}`,
        what: "read file",
        timeoutMs: 60_000,
        headers
      });
      return res.bytes;
    },

    async remove(sandboxId: string): Promise<void> {
      try {
        await jsonCall("DELETE", `/v1/sandboxes/${pathSegment("modal", sandboxId)}`, "terminate sandbox");
      } catch (error) {
        if (error instanceof HostedSandboxError && error.reason === "not_found") return;
        throw error;
      }
    },

    async getInfo(sandboxId: string): Promise<HostedSandboxInfo> {
      return parseInfo(await jsonCall("GET", `/v1/sandboxes/${pathSegment("modal", sandboxId)}`, "get sandbox"));
    },

    async listSandboxes(): Promise<readonly HostedSandboxInfo[]> {
      const raw = await jsonCall("GET", `/v1/sandboxes?label=${encodeURIComponent(`${MODAL_OWNER_LABEL}=${MODAL_OWNER_VALUE}`)}`, "list sandboxes");
      const list = Array.isArray(raw) ? raw : ownField(asRecord(raw) ?? {}, "sandboxes");
      if (!Array.isArray(list)) return [];
      return list.map((item) => parseInfo(item));
    },

    async snapshot(sandboxId: string, snapOpts = {}): Promise<HostedSnapshotInfo> {
      const name = ownField(snapOpts, "name");
      const raw = asRecord(await jsonCall(
        "POST",
        `/v1/sandboxes/${pathSegment("modal", sandboxId)}/snapshot`,
        "snapshot filesystem",
        name !== undefined ? { name } : {}
      ));
      const id = strOf(raw, "image_id") ?? strOf(raw, "snapshot_id") ?? strOf(raw, "id");
      if (id === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "modal", "modal snapshot response omitted image id.");
      return {
        id,
        sandboxId,
        ...(strOf(raw, "name") !== undefined ? { name: strOf(raw, "name")! } : {}),
        ...(strOf(raw, "created_at") !== undefined ? { createdAt: strOf(raw, "created_at")! } : {})
      };
    },

    async getPreviewUrl(sandboxId: string, port: number): Promise<HostedPreviewUrl> {
      const raw = asRecord(await jsonCall(
        "GET",
        `/v1/sandboxes/${pathSegment("modal", sandboxId)}/tunnels/${pathSegment("modal", String(port))}`,
        "get tunnel URL"
      ));
      const url = strOf(raw, "url");
      if (url === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "modal", "modal tunnel response omitted url.");
      return {
        sandboxId,
        port,
        url,
        ...(strOf(raw, "expires_at") !== undefined ? { expiresAt: strOf(raw, "expires_at")! } : {})
      };
    }
  };
}

/** Build a Modal Sandboxes {@link HostedSandboxProvider}. */
export function createModalSandboxProvider(
  options: ModalOptions & Omit<HostedSandboxProviderOptions, "backend"> = {}
): HostedSandboxProvider {
  return createHostedSandboxProvider({
    ...ownOptionCopy(options, HOSTED_PROVIDER_OPTION_FIELDS),
    backend: createModalBackend(options)
  });
}

/** A Modal Sandbox exposed through Core's agent-tool {@link Sandbox} interface. */
export async function createModalSandbox(
  options: ModalOptions & Omit<HostedSandboxProviderOptions, "backend"> & Omit<HostedSandboxOptions, "closeProvider"> = {}
): Promise<Sandbox> {
  const provider = createModalSandboxProvider(options);
  try {
    return await createHostedSandbox(provider, { ...ownOptionCopy(options, HOSTED_SANDBOX_BUILDER_FIELDS), closeProvider: true });
  } catch (error) {
    await provider.close().catch(() => undefined);
    throw error;
  }
}
import { sameHostFetch, withRedirectReason } from "./same-host-fetch.js";
