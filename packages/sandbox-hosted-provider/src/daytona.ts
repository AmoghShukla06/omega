/**
 * @module daytona
 *
 * Daytona backend for the hosted provider, over Daytona's public REST API with `fetch` (no SDK).
 *
 * Sources, checked against the current published OpenAPI specs (Daytona docs v0.223):
 * - Control plane spec: https://www.daytona.io/docs/openapi.json (base `https://app.daytona.io/api`;
 *   `POST /sandbox`, `GET /sandbox/{id}`, `DELETE /sandbox/{id}`, `GET /sandbox/{id}/toolbox-proxy-url`).
 * - Toolbox spec: https://www.daytona.io/docs/toolbox-openapi.json (`POST /process/execute`,
 *   `GET /files/download`, `POST /files/upload-v2`), served at `{toolboxProxyUrl}/{sandboxId}/...`
 *   (the layout the official SDK uses, @daytonaio/sdk 0.223.0).
 * - API reference page: https://www.daytona.io/docs/en/tools/api/
 * - Auth: `Authorization: Bearer <DAYTONA_API_KEY>` on both planes; optional `X-Daytona-Organization-ID`.
 *
 * Daytona's execute call returns ONE merged output string and takes no stdin: the provider's script
 * wrapper (`shell.ts`) restores separate stdout/stderr and stdin, so nothing here depends on that.
 */
import type { HostedBackend, HostedRunRequest, HostedRunResult, HostedSandboxInfo, HostedStreamingRunRequest } from "./backend.js";
import { assertSafeHostedEgressAllowlist } from "./egress-guard.js";
import { HostedSandboxError, missingApiKeyError } from "./errors.js";
import { assertSafeBaseUrl, hostedRequest, type FetchLike, type HostedHttpConfig } from "./http.js";
import { HOSTED_PROVIDER_OPTION_FIELDS, createHostedSandboxProvider, type HostedSandboxProvider, type HostedSandboxProviderOptions } from "./provider.js";

export const DAYTONA_API_KEY_VARIABLE = "DAYTONA_API_KEY";
const DEFAULT_API_URL = "https://app.daytona.io/api";
/** Label stamped on every sandbox this package creates, so leftovers can be found and removed. */
export const DAYTONA_OWNER_LABEL = "omega.owner";
export const DAYTONA_OWNER_VALUE = "omega-sandbox-hosted";

/** Options for {@link createDaytonaBackend} and {@link createDaytonaSandboxProvider}. */
export interface DaytonaOptions {
  /** The API key. Default: the `DAYTONA_API_KEY` environment variable. */
  readonly apiKey?: string;
  /** Control-plane URL. Default: `DAYTONA_API_URL`, else `https://app.daytona.io/api`. */
  readonly apiUrl?: string;
  /** Sent as `X-Daytona-Organization-ID` when set; needed only for a JWT, not an API key. */
  readonly organizationId?: string;
  /** Snapshot (image) to boot, by name or id. Default: Daytona's default snapshot. */
  readonly snapshot?: string;
  /** Build the sandbox from this Dockerfile text instead of a snapshot. */
  readonly dockerfile?: string;
  /** Region, such as `us` or `eu`. */
  readonly target?: string;
  /** vCPUs, memory in GiB and disk in GiB. */
  readonly resources?: { readonly cpu?: number; readonly memoryGiB?: number; readonly diskGiB?: number };
  /** Environment variables set in the sandbox at creation. Values are sent to Daytona and never logged. */
  readonly env?: Readonly<Record<string, string>>;
  /** Extra labels. The owner label is always added. */
  readonly labels?: Readonly<Record<string, string>>;
  /** Cut the sandbox off from the network entirely. */
  readonly networkBlockAll?: boolean;
  /** Allow only these CIDR blocks (comma-separated string or list). */
  readonly networkAllowList?: string | readonly string[];
  /** Allow only these domains (comma-separated string or list). */
  readonly domainAllowList?: string | readonly string[];
  /** Wall-clock lifetime ceiling in minutes, enforced by Daytona even if this process dies. Default 60. */
  readonly ttlMinutes?: number;
  /** How long to wait for the sandbox to reach `started`, in milliseconds. Default 120000. */
  readonly startTimeoutMs?: number;
  /** Replaces global `fetch` (tests, proxies). */
  readonly fetch?: FetchLike;
}

/** Every field of {@link DaytonaOptions}, read as the caller set it (PPOLL-SANDBOX-b). */
const DAYTONA_OPTION_FIELDS = [
  "apiKey", "apiUrl", "organizationId", "snapshot", "dockerfile", "target", "resources", "env", "labels", "networkBlockAll",
  "networkAllowList", "domainAllowList", "ttlMinutes", "startTimeoutMs", "fetch"
] as const satisfies readonly (keyof DaytonaOptions)[];
const daytonaOptionFieldsComplete: EveryField<DaytonaOptions, typeof DAYTONA_OPTION_FIELDS> = true;
void daytonaOptionFieldsComplete;

/** What Daytona answers for a sandbox (create, poll). */
interface SandboxDto {
  readonly id?: string;
  readonly state?: string;
  readonly errorReason?: string;
  readonly toolboxProxyUrl?: string;
}

/** What Daytona answers for `GET /sandbox/{id}/toolbox-proxy-url`. */
interface ToolboxUrlDto {
  readonly url?: string;
}

/** What the toolbox answers for `POST /process/execute`. */
interface ExecuteDto {
  readonly exitCode?: number;
  readonly result?: string;
}

const list = (value: string | readonly string[] | undefined): string | undefined =>
  value === undefined ? undefined : typeof value === "string" ? value : value.join(",");

/** Build the Daytona {@link HostedBackend}. Throws a `missing_api_key` error naming `DAYTONA_API_KEY` when no key is set. */
export function createDaytonaBackend(options: DaytonaOptions = {}): HostedBackend {
  options = ownOptionCopy(options, DAYTONA_OPTION_FIELDS); const apiKey = options.apiKey ?? hostVariable(DAYTONA_API_KEY_VARIABLE); // as the caller and the host set them
  if (apiKey === undefined || apiKey.trim().length === 0) throw missingApiKeyError("daytona", DAYTONA_API_KEY_VARIABLE);
  const apiUrl = assertSafeBaseUrl("daytona", (options.apiUrl ?? hostVariable("DAYTONA_API_URL") ?? DEFAULT_API_URL).trim());
  const http: HostedHttpConfig = {
    service: "daytona",
    keyVariable: DAYTONA_API_KEY_VARIABLE,
    fetchImpl: sameHostFetch<FetchLike>(options.fetch ?? ((input, init) => fetch(input, init)))
  };
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    ...(options.organizationId === undefined ? {} : { "X-Daytona-Organization-ID": options.organizationId })
  };
  const proxies = new Map<string, string>();
  const toEntries = (val: string | readonly string[] | undefined): readonly string[] | undefined =>
    val === undefined ? undefined : typeof val === "string" ? val.split(",").map((s) => s.trim()) : val;
  assertSafeHostedEgressAllowlist("daytona", toEntries(options.networkAllowList));
  assertSafeHostedEgressAllowlist("daytona", toEntries(options.domainAllowList));

  const json = async (method: "GET" | "POST" | "DELETE", url: string, what: string, body?: unknown): Promise<SandboxDto> => {
    const response = await hostedRequest(http, {
      method,
      url,
      what,
      timeoutMs: 60_000,
      headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = response.text();
    return text.length === 0 ? {} : (JSON.parse(text) as SandboxDto);
  };

  const toolbox = async (id: string): Promise<string> => {
    const cached = proxies.get(id);
    if (cached !== undefined) return cached;
    const dto = await json("GET", `${apiUrl}/sandbox/${pathSegment("daytona", id)}/toolbox-proxy-url`, "look up toolbox URL");
    const url = ownField(dto as ToolboxUrlDto, "url");
    if (url === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "daytona", "daytona did not return a toolbox URL for the sandbox.");
    proxies.set(id, url.replace(/\/+$/, ""));
    return proxies.get(id)!;
  };

  const backend: HostedBackend = {
    service: "daytona",
    networkBlocked: options.networkBlockAll === true,

    async create() {
      const body = {
        labels: { ...options.labels, [DAYTONA_OWNER_LABEL]: DAYTONA_OWNER_VALUE },
        ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
        ...(options.dockerfile === undefined ? {} : { buildInfo: { dockerfileContent: options.dockerfile } }),
        ...(options.target === undefined ? {} : { target: options.target }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(ownFieldOf(options.resources, "cpu") === undefined ? {} : { cpu: ownFieldOf(options.resources, "cpu")! }),
        ...(ownFieldOf(options.resources, "memoryGiB") === undefined ? {} : { memory: ownFieldOf(options.resources, "memoryGiB")! }),
        ...(ownFieldOf(options.resources, "diskGiB") === undefined ? {} : { disk: ownFieldOf(options.resources, "diskGiB")! }),
        ...(options.networkBlockAll === true ? { networkBlockAll: true } : {}),
        ...(options.networkAllowList === undefined ? {} : { networkAllowList: list(options.networkAllowList) }),
        ...(options.domainAllowList === undefined ? {} : { domainAllowList: list(options.domainAllowList) }),
        // Backstops if this process dies before close(): wall-clock TTL, then stop on idle and delete on stop.
        ttlMinutes: options.ttlMinutes ?? 60,
        autoStopInterval: 30,
        autoDeleteInterval: 0
      };
      const created = await json("POST", `${apiUrl}/sandbox`, "create sandbox", body);
      const id = ownField(created, "id");
      if (id === undefined) throw new HostedSandboxError("spawn_failed", "api_error", "daytona", "daytona did not return a sandbox id.");
      if (ownField(created, "toolboxProxyUrl") !== undefined) proxies.set(id, ownField(created, "toolboxProxyUrl")!.replace(/\/+$/, ""));
      try {
        const deadline = Date.now() + (options.startTimeoutMs ?? 120_000);
        let state = ownField(created, "state");
        let reason = ownField(created, "errorReason");
        while (state !== "started") {
          if (state === "error" || state === "build_failed" || state === "destroyed" || state === "destroying") {
            throw new HostedSandboxError("spawn_failed", "api_error", "daytona", `daytona sandbox ended in state ${state}${reason === undefined ? "" : `: ${reason.slice(0, 200)}`}.`);
          }
          if (Date.now() > deadline) throw new HostedSandboxError("spawn_failed", "timeout", "daytona", `daytona sandbox was still ${state ?? "unknown"} after ${options.startTimeoutMs ?? 120_000}ms.`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          const current = await json("GET", `${apiUrl}/sandbox/${pathSegment("daytona", id)}`, "poll sandbox");
          state = ownField(current, "state");
          reason = ownField(current, "errorReason");
        }
        await toolbox(id);
        return id;
      } catch (error) {
        await backend.remove(id).catch(() => undefined); // never leave a half-started sandbox billing
        throw error;
      }
    },

    async run(id: string, request: HostedRunRequest): Promise<HostedRunResult> {
      return backend.runStreaming!(id, request);
    },

    async runStreaming(id: string, request: HostedStreamingRunRequest): Promise<HostedRunResult> {
      const base = await toolbox(id);
      const onOutput = ownField(request, "onOutput");
      try {
        const response = await hostedRequest(http, {
          method: "POST",
          url: `${base}/${pathSegment("daytona", id)}/process/execute`,
          what: "run command",
          timeoutMs: (request.timeoutSec + 10) * 1000,
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ command: request.script, envs: request.env, timeout: request.timeoutSec }),
          ...(ownField(request, "signal") === undefined ? {} : { signal: ownField(request, "signal")! })
        });
        const data = response.json<ExecuteDto>();
        const output = ownField(data, "result") ?? "";
        if (onOutput !== undefined && output.length > 0) {
          onOutput({ stream: "stdout", data: output });
        }
        return { exitCode: ownField(data, "exitCode") ?? 0, output };
      } catch (error) {
        if (error instanceof HostedSandboxError && error.reason === "timeout") return { exitCode: 124, output: "", serviceTimedOut: true };
        throw error;
      }
    },

    async getInfo(id: string): Promise<HostedSandboxInfo> {
      const dto = await json("GET", `${apiUrl}/sandbox/${pathSegment("daytona", id)}`, "get sandbox");
      return {
        id,
        service: "daytona",
        state: ownField(dto, "state") ?? "unknown"
      };
    },

    async pause(id: string): Promise<void> {
      await json("POST", `${apiUrl}/sandbox/${pathSegment("daytona", id)}/stop`, "stop sandbox", {});
    },

    async resume(id: string): Promise<void> {
      await json("POST", `${apiUrl}/sandbox/${pathSegment("daytona", id)}/start`, "start sandbox", {});
    },

    async writeFile(id, path, bytes) {
      const form = new FormData();
      form.append("file", new Blob([bytes as BlobPart]), "upload");
      await hostedRequest(http, {
        method: "POST",
        url: `${await toolbox(id)}/${pathSegment("daytona", id)}/files/upload-v2?path=${encodeURIComponent(path)}`,
        what: "upload file",
        timeoutMs: 120_000,
        headers,
        body: form
      });
    },

    async readFile(id, path) {
      const response = await hostedRequest(http, {
        method: "GET",
        url: `${await toolbox(id)}/${pathSegment("daytona", id)}/files/download?path=${encodeURIComponent(path)}`,
        what: "download file",
        timeoutMs: 120_000,
        headers
      });
      return response.bytes;
    },

    async remove(id) {
      proxies.delete(id);
      try {
        await json("DELETE", `${apiUrl}/sandbox/${pathSegment("daytona", id)}`, "delete sandbox");
      } catch (error) {
        if (error instanceof HostedSandboxError && error.reason === "not_found") return;
        throw error;
      }
    }
  };
  return backend;
}

/** A Daytona-backed {@link SandboxProvider}. Call `close()` to delete the sandbox it created. */
export function createDaytonaSandboxProvider(
  options: DaytonaOptions & Omit<HostedSandboxProviderOptions, "backend"> = {}
): HostedSandboxProvider {
  // The provider's own options as the caller set them (own, class or base object; a spread kept own fields only).
  return createHostedSandboxProvider({ ...ownOptionCopy(options, HOSTED_PROVIDER_OPTION_FIELDS), backend: createDaytonaBackend(options) });
}
// PPOLL-SANDBOX-b: the options, the run request, host variables and Daytona's answers as their owners hold them.
import { ownField } from "./own-fields.js";
import { hostVariable, ownFieldOf, ownOptionCopy, type EveryField } from "./own-request.js";
import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "./same-host-fetch.js";
