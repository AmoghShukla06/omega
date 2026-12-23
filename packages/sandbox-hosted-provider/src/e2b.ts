/**
 * @module e2b
 *
 * E2B backend for the hosted provider, over E2B's REST API and the Connect API of the in-sandbox
 * agent (envd), all with `fetch`; no SDK.
 *
 * Sources, checked against the current published specs and the official SDK (e2b 2.53.1):
 * - Control plane OpenAPI: https://github.com/e2b-dev/E2B/blob/main/spec/openapi.yml (base
 *   `https://api.e2b.app`; `POST /v2/sandboxes`, `DELETE /sandboxes/{id}`; auth header `X-API-Key`).
 * - envd REST spec: https://github.com/e2b-dev/infra/blob/main/packages/envd/spec/envd.yaml
 *   (`GET|POST /files?path=`, auth header `X-Access-Token` with the `envdAccessToken` the create call returns).
 * - envd command RPC: `process.Process/Start`, see `e2b-connect.ts`.
 * - Host layout: envd listens on port 49983, reached at `https://49983-<sandboxId>.<domain>` (domain `e2b.app`).
 * - Docs: https://e2b.dev/docs
 *
 * E2B's `timeout` is the sandbox lifetime in SECONDS and defaults to 15, so it is always set here.
 */
import type { HostedBackend, HostedRunRequest, HostedRunResult, HostedSandboxInfo, HostedStreamingRunRequest } from "./backend.js";
import { decodeEnvelopes, encodeEnvelope, foldStart } from "./e2b-connect.js";
import { assertSafeHostedEgressAllowlist } from "./egress-guard.js";
import { HostedSandboxError, missingApiKeyError } from "./errors.js";
import { assertSafeBaseUrl, hostedRequest, type FetchLike, type HostedHttpConfig } from "./http.js";
import { HOSTED_PROVIDER_OPTION_FIELDS, createHostedSandboxProvider, type HostedSandboxProvider, type HostedSandboxProviderOptions } from "./provider.js";

export const E2B_API_KEY_VARIABLE = "E2B_API_KEY";
/** Metadata stamped on every sandbox this package creates, so leftovers can be found and removed. */
export const E2B_OWNER_METADATA_KEY = "omega.owner";
export const E2B_OWNER_METADATA_VALUE = "omega-sandbox-hosted";
const ENVD_PORT = 49983;

/** Options for {@link createE2BBackend} and {@link createE2BSandboxProvider}. */
export interface E2BOptions {
  /** The API key. Default: the `E2B_API_KEY` environment variable. */
  readonly apiKey?: string;
  /** E2B domain. Default: `E2B_DOMAIN`, else `e2b.app`. */
  readonly domain?: string;
  /** Template id or alias to boot. Default `base`. */
  readonly template?: string;
  /** Environment variables set in the sandbox at creation. Values are sent to E2B and never logged. */
  readonly env?: Readonly<Record<string, string>>;
  /** Extra metadata. The owner key is always added. */
  readonly metadata?: Readonly<Record<string, string>>;
  /** Cut the sandbox off from the internet entirely. */
  readonly allowInternetAccess?: boolean;
  /** Egress destinations to allow (CIDR, IP or domain) when internet access is otherwise denied. */
  readonly allowOut?: readonly string[];
  /** Sandbox lifetime in seconds, enforced by E2B even if this process dies. Default 1800. */
  readonly timeoutSec?: number;
  /** Replaces global `fetch` (tests, proxies). */
  readonly fetch?: FetchLike;
  /** Override the control-plane URL (tests). Default `https://api.<domain>`. */
  readonly apiUrl?: string;
  /** Override the envd URL for a sandbox (tests). Default `https://49983-<id>.<domain>`. */
  readonly envdUrl?: (sandboxId: string) => string;
}

/** Every field of {@link E2BOptions}, read as the caller set it (PPOLL-SANDBOX-b). */
const E2B_OPTION_FIELDS = [
  "apiKey", "domain", "template", "env", "metadata", "allowInternetAccess", "allowOut", "timeoutSec", "fetch", "apiUrl", "envdUrl"
] as const satisfies readonly (keyof E2BOptions)[];
const e2bOptionFieldsComplete: EveryField<E2BOptions, typeof E2B_OPTION_FIELDS> = true;
void e2bOptionFieldsComplete;

/** What E2B answers for `POST /v2/sandboxes`. */
interface Created {
  readonly sandboxID?: string;
  readonly envdAccessToken?: string;
  readonly domain?: string | null;
}

/** Build the E2B {@link HostedBackend}. Throws a `missing_api_key` error naming `E2B_API_KEY` when no key is set. */
export function createE2BBackend(options: E2BOptions = {}): HostedBackend {
  const caller = options; options = ownOptionCopy(options, E2B_OPTION_FIELDS); const apiKey = options.apiKey ?? hostVariable(E2B_API_KEY_VARIABLE); // as the caller and the host set them
  if (apiKey === undefined || apiKey.trim().length === 0) throw missingApiKeyError("e2b", E2B_API_KEY_VARIABLE);
  const domain = options.domain ?? hostVariable("E2B_DOMAIN") ?? "e2b.app";
  const apiUrl = assertSafeBaseUrl("e2b", (options.apiUrl ?? `https://api.${domain}`).trim());
  const http: HostedHttpConfig = {
    service: "e2b",
    keyVariable: E2B_API_KEY_VARIABLE,
    fetchImpl: sameHostFetch<FetchLike>(options.fetch ?? ((input, init) => fetch(input, init)))
  };
  const sandboxes = new Map<string, { token: string | undefined; envd: string }>();
  assertSafeHostedEgressAllowlist("e2b", options.allowOut);
  const blocked = options.allowInternetAccess === false && (options.allowOut ?? []).length === 0;

  const envdHeaders = (id: string): Record<string, string> => {
    const known = sandboxes.get(id);
    if (known === undefined) throw new HostedSandboxError("invalid_workspace", "not_found", "e2b", "e2b sandbox is not known to this provider.");
    return {
      Authorization: `Basic ${Buffer.from("user:").toString("base64")}`,
      ...(known.token === undefined ? {} : { "X-Access-Token": known.token })
    };
  };

  const backend: HostedBackend = {
    service: "e2b",
    networkBlocked: blocked,

    async create() {
      const body = {
        templateID: options.template ?? "base",
        timeout: options.timeoutSec ?? 1800,
        metadata: { ...options.metadata, [E2B_OWNER_METADATA_KEY]: E2B_OWNER_METADATA_VALUE },
        ...(options.env === undefined ? {} : { envVars: options.env }),
        ...(options.allowInternetAccess === undefined ? {} : { allow_internet_access: options.allowInternetAccess }),
        ...(options.allowOut === undefined || options.allowOut.length === 0 ? {} : { network: { allowOut: options.allowOut, denyOut: ["0.0.0.0/0"] } })
      };
      const response = await hostedRequest(http, {
        method: "POST",
        url: `${apiUrl}/v2/sandboxes`,
        what: "create sandbox",
        timeoutMs: 120_000,
        headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      const created = response.json<Created>();
      if (ownField(created, "sandboxID") === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "e2b", "e2b did not return a sandbox id.");
      const id = ownField(created, "sandboxID")!;
      const host = ownField(created, "domain") ?? domain;
      sandboxes.set(id, { token: ownField(created, "envdAccessToken"), envd: ((options.envdUrl === undefined ? undefined : Reflect.apply(options.envdUrl, caller, [id]) as string) ?? `https://${ENVD_PORT}-${id}.${host}`).replace(/\/+$/, "") });
      return id;
    },

    async run(id: string, request: HostedRunRequest): Promise<HostedRunResult> {
      return backend.runStreaming!(id, request);
    },

    async runStreaming(id: string, request: HostedStreamingRunRequest): Promise<HostedRunResult> {
      const known = sandboxes.get(id);
      const onOutput = ownField(request, "onOutput");
      try {
        const response = await hostedRequest(http, {
          method: "POST",
          url: `${known?.envd ?? ""}/process.Process/Start`,
          what: "run command",
          timeoutMs: (request.timeoutSec + 10) * 1000,
          headers: {
            ...envdHeaders(id),
            "Content-Type": "application/connect+json",
            "Connect-Protocol-Version": "1",
            "Connect-Timeout-Ms": String((request.timeoutSec + 5) * 1000)
          },
          body: encodeEnvelope({ process: { cmd: "/bin/sh", args: ["-c", request.script], envs: request.env }, stdin: false }) as BodyInit,
          ...(ownField(request, "signal") === undefined ? {} : { signal: ownField(request, "signal")! })
        });
        const outcome = foldStart(decodeEnvelopes(response.bytes));
        const failure = ownField(outcome, "error"); if (failure?.code === "deadline_exceeded") return { exitCode: 124, output: "", serviceTimedOut: true };
        if (failure !== undefined && outcome.exitCode !== 0) {
          throw new HostedSandboxError("spawn_failed", "api_error", "e2b", `e2b command stream failed (${failure.code}): ${failure.message.slice(0, 200)}`);
        }
        if (onOutput !== undefined) {
          if (outcome.stdout.length > 0) onOutput({ stream: "stdout", data: outcome.stdout });
          if (outcome.stderr.length > 0) onOutput({ stream: "stderr", data: outcome.stderr });
        }
        return { exitCode: outcome.exitCode, output: outcome.stdout + outcome.stderr };
      } catch (error) {
        if (error instanceof HostedSandboxError && error.reason === "timeout") return { exitCode: 124, output: "", serviceTimedOut: true };
        throw error;
      }
    },

    async getInfo(id: string): Promise<HostedSandboxInfo> {
      const response = await hostedRequest(http, {
        method: "GET",
        url: `${apiUrl}/sandboxes/${pathSegment("e2b", id)}`,
        what: "get sandbox",
        timeoutMs: 30_000,
        headers: { "X-API-Key": apiKey }
      });
      const rec = response.json<Record<string, unknown>>();
      const state = ownField(rec, "state");
      const tpl = ownField(rec, "templateID");
      const started = ownField(rec, "startedAt");
      return {
        id,
        service: "e2b",
        state: typeof state === "string" ? state : "running",
        ...(typeof tpl === "string" ? { template: tpl } : {}),
        ...(typeof started === "string" ? { startedAt: started } : {})
      };
    },

    async pause(id: string): Promise<void> {
      await hostedRequest(http, {
        method: "POST",
        url: `${apiUrl}/sandboxes/${pathSegment("e2b", id)}/pause`,
        what: "pause sandbox",
        timeoutMs: 60_000,
        headers: { "X-API-Key": apiKey }
      });
    },

    async resume(id: string): Promise<void> {
      await hostedRequest(http, {
        method: "POST",
        url: `${apiUrl}/sandboxes/${pathSegment("e2b", id)}/resume`,
        what: "resume sandbox",
        timeoutMs: 60_000,
        headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ timeout: options.timeoutSec ?? 1800 })
      });
    },

    async writeFile(id, path, bytes) {
      await hostedRequest(http, {
        method: "POST",
        url: `${sandboxes.get(id)?.envd ?? ""}/files?path=${encodeURIComponent(path)}`,
        what: "upload file",
        timeoutMs: 120_000,
        headers: { ...envdHeaders(id), "Content-Type": "application/octet-stream" },
        body: bytes as BodyInit
      });
    },

    async readFile(id, path) {
      const response = await hostedRequest(http, {
        method: "GET",
        url: `${sandboxes.get(id)?.envd ?? ""}/files?path=${encodeURIComponent(path)}`,
        what: "download file",
        timeoutMs: 120_000,
        headers: envdHeaders(id)
      });
      return response.bytes;
    },

    async remove(id) {
      sandboxes.delete(id);
      try {
        await hostedRequest(http, {
          method: "DELETE",
          url: `${apiUrl}/sandboxes/${pathSegment("e2b", id)}`,
          what: "delete sandbox",
          timeoutMs: 60_000,
          headers: { "X-API-Key": apiKey }
        });
      } catch (error) {
        if (error instanceof HostedSandboxError && error.reason === "not_found") return;
        throw error;
      }
    }
  };
  return backend;
}

/** An E2B-backed {@link SandboxProvider}. Call `close()` to delete the sandbox it created. */
export function createE2BSandboxProvider(
  options: E2BOptions & Omit<HostedSandboxProviderOptions, "backend"> = {}
): HostedSandboxProvider {
  // The provider's own options as the caller set them (own, class or base object; a spread kept own fields only).
  return createHostedSandboxProvider({ ...ownOptionCopy(options, HOSTED_PROVIDER_OPTION_FIELDS), backend: createE2BBackend(options) });
}
// PPOLL-SANDBOX-b: the options, the run request, host variables and E2B's answers as their owners hold them.
import { ownField } from "./own-fields.js";
import { hostVariable, ownOptionCopy, type EveryField } from "./own-request.js";
import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "./same-host-fetch.js";
