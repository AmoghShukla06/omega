import type { ModelLimits } from "@omega/core";
import { VENDOR_PROFILES } from "./backend.js";
import { OLLAMA_LOCAL_BASE_URL, ollamaHostBaseUrl } from "./ollama-host.js";
import type { ConnectVendor } from "./store.js";

/**
 * Is a local model server answering, and which models does it have? (TUI-B06, audit FR-02 and FR-04.)
 *
 * Ollama and LM Studio need no key (`VendorProfile.keyless`), so the credential check every other vendor goes
 * through says nothing about them: what matters is whether the server is running and what it has installed.
 * This module asks the server, once, with a short timeout:
 *   - Ollama: `GET <OLLAMA_HOST or localhost:11434>/api/tags` (`models[].name`);
 *   - LM Studio: `GET http://localhost:1234/v1/models` (`data[].id`).
 * It sends no credential and no body. The TUI's `/model` switch and `omega setup` use the answer to bind a
 * running server with no key, list the models it really has, or say how to start it.
 *
 * The last answer for each vendor is kept for this process ({@link rememberedLocalServerProbe}), so the model
 * picker's model list (tui/model-catalog.ts) can show the installed models without asking again.
 */

/** The keyless vendors this module can ask. */
export type LocalServerVendor = Extract<ConnectVendor, "ollama" | "lmstudio">;

/** How long one probe waits for the server before it counts as not running. */
export const LOCAL_SERVER_PROBE_TIMEOUT_MS = 1000;

/** What one probe found. */
export interface LocalServerProbeResult {
  readonly vendor: LocalServerVendor;
  /** The server address shown to the user (no `/v1`), e.g. `http://127.0.0.1:11434`. */
  readonly origin: string;
  /** The URL that was asked. */
  readonly url: string;
  /** True when the server answered over HTTP at all. */
  readonly running: boolean;
  /** True when the answer carried a model list this module could read (a 2xx JSON list). */
  readonly listed: boolean;
  /** The model ids the server listed, in its order, deduplicated. Empty unless `listed`. */
  readonly models: readonly string[];
  /** The HTTP status, when the server answered. */
  readonly status?: number;
  /** Context/output limits returned by Ollama `/api/show`, when details were requested. */
  readonly limits?: Readonly<Record<string, ModelLimits>>;
}

/** True for the vendors {@link probeLocalServer} can ask. */
export function isLocalServerVendor(vendor: string): vendor is LocalServerVendor {
  return vendor === "ollama" || vendor === "lmstudio";
}

/** Where a vendor's server is asked for its models, and the origin shown to the user. */
export function localServerProbeUrl(vendor: LocalServerVendor, env: NodeJS.ProcessEnv): { readonly origin: string; readonly url: string } {
  if (vendor === "ollama") {
    // Read the way the chat route reads it (connect/ollama-host.ts), so the probe asks the server chat will call.
    const origin = (ollamaHostBaseUrl(env) ?? OLLAMA_LOCAL_BASE_URL).replace(/\/v1$/, "");
    return { origin, url: `${origin}/api/tags` };
  }
  const base = (VENDOR_PROFILES.lmstudio.baseUrl ?? "http://localhost:1234/v1").replace(/\/+$/, "");
  return { origin: base.replace(/\/v1$/, ""), url: `${base}/models` };
}

/** The model ids in an Ollama `/api/tags` or an OpenAI-style `/v1/models` body; undefined when it is neither. */
export function localServerModelIds(vendor: LocalServerVendor, body: unknown): readonly string[] | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const rows = vendor === "ollama" ? record.models : record.data;
  if (!Array.isArray(rows)) return undefined;
  const ids: string[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const entry = row as Record<string, unknown>;
    const id = vendor === "ollama" ? (entry.name ?? entry.model) : entry.id;
    if (typeof id === "string" && id.trim().length > 0 && !ids.includes(id.trim())) ids.push(id.trim());
  }
  return ids;
}

/** How {@link probeLocalServer} asks: the environment that names the server, the fetch and the timeout. */
export interface ProbeLocalServerOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Ask Ollama `/api/show` for per-model context metadata after `/api/tags`. */
  readonly includeModelDetails?: boolean;
}

const remembered = new Map<LocalServerVendor, LocalServerProbeResult>();

/** Best-effort Ollama `/api/show` lookup. A server may omit these fields; that leaves registry/family fallback intact. */
function localListedModelLimits(body: unknown): Readonly<Record<string, ModelLimits>> {
  if (body === null || typeof body !== "object") return {};
  const rows = (body as Record<string, unknown>).data;
  if (!Array.isArray(rows)) return {};
  const out: Record<string, ModelLimits> = {};
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const id = record.id;
    const context = record.context_length ?? record.contextLength ?? record.max_context_length;
    if (typeof id === "string" && typeof context === "number" && Number.isSafeInteger(context) && context > 0) {
      out[id] = { contextTokens: { value: context, source: "provider" } };
    }
  }
  return out;
}

async function ollamaModelLimits(
  origin: string,
  models: readonly string[],
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Readonly<Record<string, ModelLimits>>> {
  const out: Record<string, ModelLimits> = {};
  for (const model of models.slice(0, 100)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 2000));
    try {
      const response = await fetchImpl(`${origin}/api/show`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ name: model }),
        signal: controller.signal
      });
      if (!response.ok) continue;
      const body = await response.json() as unknown;
      if (body === null || typeof body !== "object") continue;
      const record = body as Record<string, unknown>;
      const modelInfo = record.model_info;
      const info = modelInfo !== null && typeof modelInfo === "object" ? modelInfo as Record<string, unknown> : {};
      const context = Object.entries(info).find(([key, value]) => /(?:context_length|max_position_embeddings|max_seq_len)$/iu.test(key) && typeof value === "number" && Number.isSafeInteger(value) && value > 0)?.[1];
      if (typeof context === "number") {
        out[model] = { contextTokens: { value: context, source: "provider" } };
      }
    } catch {
      // Details are optional; keep the model list even when one show request fails.
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

/**
 * Ask a local server for its models. Never throws: a refused connection, a timeout or a malformed answer is a
 * result (`running: false`, or `listed: false`). The answer is also remembered ({@link rememberedLocalServerProbe}).
 */
export async function probeLocalServer(vendor: LocalServerVendor, options: ProbeLocalServerOptions = {}): Promise<LocalServerProbeResult> {
  const { origin, url } = localServerProbeUrl(vendor, options.env ?? process.env);
  const doFetch = options.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LOCAL_SERVER_PROBE_TIMEOUT_MS);
  let result: LocalServerProbeResult;
  try {
    const response = await doFetch(url, { method: "GET", headers: { accept: "application/json" }, signal: controller.signal });
    let models: readonly string[] | undefined;
    let body: unknown;
    if (response.ok) {
      try {
        body = await response.json();
        models = localServerModelIds(vendor, body);
      } catch {
        models = undefined;
      }
    }
    const listed = models !== undefined;
    const limits = listed && vendor === "ollama" && options.includeModelDetails === true
      ? await ollamaModelLimits(origin, models ?? [], doFetch, options.timeoutMs ?? LOCAL_SERVER_PROBE_TIMEOUT_MS)
      : listed && vendor === "lmstudio"
        ? localListedModelLimits(body)
        : undefined;
    result = {
      vendor, origin, url, running: true, listed, models: models ?? [], status: response.status,
      ...(limits !== undefined && Object.keys(limits).length > 0 ? { limits } : {})
    };
  } catch {
    result = { vendor, origin, url, running: false, listed: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
  remembered.set(vendor, result);
  return result;
}

/** The last probe of `vendor` this process made, or undefined. */
export function rememberedLocalServerProbe(vendor: string): LocalServerProbeResult | undefined {
  return isLocalServerVendor(vendor) ? remembered.get(vendor) : undefined;
}

/** Models that are safety classifiers, embedding models, or rerankers — never ideal as a default chat model. */
const NON_CHAT_LOCAL_MODEL_RE =
  /(?:^|[/:_-])(?:llama-?guard|shieldgemma|granite-?guardian|prompt-?guard|moderation|embed(?:ding)?|bge-|e5-|gte-|mxbai-embed|nomic-embed|snowflake-arctic-embed|all-minilm|rerank(?:er)?)/iu;

/** True when `modelId` looks like a non-chat utility model (safety classifier, embedder, reranker). */
export function isNonChatLocalModel(modelId: string): boolean {
  return NON_CHAT_LOCAL_MODEL_RE.test(modelId.trim());
}

/**
 * Pick the best default chat model from an installed local-server list: prefer `preferred` when installed,
 * otherwise the first chat-capable model (skipping safety classifiers like `llama-guard*` and embedding models),
 * falling back to `models[0]` only when every installed model is non-chat.
 */
export function bestLocalServerDefaultModel(models: readonly string[], preferred?: string): string | undefined {
  if (models.length === 0) return undefined;
  if (preferred !== undefined) {
    const exact = installedModelMatch(models, preferred);
    if (exact !== undefined) return exact;
  }
  return models.find((id) => !isNonChatLocalModel(id)) ?? models[0];
}

/**
 * The installed models the last probe of `vendor` listed, the vendor's default (or first chat-capable) model
 * first when installed; undefined when no probe listed any (the picker then shows its usual rows).
 */
export function rememberedLocalServerModels(vendor: string, preferred?: string): readonly string[] | undefined {
  const probe = rememberedLocalServerProbe(vendor);
  if (probe === undefined || !probe.running || !probe.listed || probe.models.length === 0) return undefined;
  const first = bestLocalServerDefaultModel(probe.models, preferred);
  return first === undefined ? probe.models : [first, ...probe.models.filter((id) => id !== first)];
}

/** Test seam: forget every remembered probe. */
export function forgetLocalServerProbes(): void {
  remembered.clear();
}

/**
 * The installed id `requested` names, or undefined. Ollama reads a name without a tag as `:latest`, so
 * `llama3.3` names an installed `llama3.3:latest`.
 */
export function installedModelMatch(models: readonly string[], requested: string): string | undefined {
  const wanted = requested.trim();
  if (models.includes(wanted)) return wanted;
  if (!wanted.includes(":")) return models.find((id) => id === `${wanted}:latest`);
  return undefined;
}

/** How to start each server. */
const START_HINT: Readonly<Record<LocalServerVendor, string>> = {
  ollama: "start it with `ollama serve`",
  lmstudio: "start it with `lms server start`"
};

/** How to install a model on each server. */
function installHint(vendor: LocalServerVendor, model: string): string {
  return vendor === "ollama" ? `run \`ollama pull ${model}\`` : "download a model in LM Studio";
}

/** The vendor's display label (`Ollama (local)`). */
export function localServerLabel(vendor: LocalServerVendor): string {
  return VENDOR_PROFILES[vendor].label;
}

/** `Ollama (local) is not running at http://localhost:11434: start it with \`ollama serve\``. No final period. */
export function localServerNotRunningText(probe: LocalServerProbeResult): string {
  return `${localServerLabel(probe.vendor)} is not running at ${probe.origin}: ${START_HINT[probe.vendor]}`;
}

/**
 * The probe in a few words, for the `/model` row (`TuiModelOption.serverStatus`): `running · 2 models`,
 * `running · no models installed`, `running` (it answered without a model list), or
 * `not running: start it with \`ollama serve\``.
 */
export function localServerStatusText(probe: LocalServerProbeResult): string {
  if (!probe.running) return `not running: ${START_HINT[probe.vendor]}`;
  if (!probe.listed) return "running";
  if (probe.models.length === 0) return "running · no models installed";
  return `running · ${probe.models.length} model${probe.models.length === 1 ? "" : "s"}`;
}

/** {@link chooseLocalServerModel}'s answer: the model to bind, or why none can be, with what to run. */
export type LocalServerModelChoice =
  | { readonly ok: true; readonly model: string }
  | { readonly ok: false; readonly reason: string };

/**
 * The model to bind on a probed server. A requested model must be installed (when the server listed its
 * models); with none requested, the vendor's default when it is installed, else the first model the server
 * listed. `again` finishes the advice for a server that is down or empty ("pick it again", "run `omega setup`
 * again"), and `instead` the advice for a requested model it does not have ("pick one of those", "set
 * OMEGA_OLLAMA_MODEL to one of those"). A server that answered but did not list models binds the requested or
 * default model as asked: there is nothing to check it against.
 */
export function chooseLocalServerModel(
  probe: LocalServerProbeResult,
  requested: string | undefined,
  again: string,
  instead = "pick one of those"
): LocalServerModelChoice {
  const label = localServerLabel(probe.vendor);
  const fallback = requested?.trim() || VENDOR_PROFILES[probe.vendor].defaultModel;
  if (!probe.running) {
    return { ok: false, reason: `${localServerNotRunningText(probe)}, then ${again}.` };
  }
  if (!probe.listed) {
    return { ok: true, model: fallback };
  }
  if (probe.models.length === 0) {
    return {
      ok: false,
      reason: `${label} is running at ${probe.origin} but has no models installed: ${installHint(probe.vendor, fallback)}, then ${again}.`
    };
  }
  if (requested !== undefined && requested.trim().length > 0) {
    const match = installedModelMatch(probe.models, requested);
    if (match !== undefined) return { ok: true, model: match };
    return {
      ok: false,
      reason: `${requested.trim()} is not installed on ${label} (installed: ${probe.models.join(", ")}): ` +
        `${instead}, or ${installHint(probe.vendor, requested.trim())}.`
    };
  }
  return {
    ok: true,
    model: bestLocalServerDefaultModel(probe.models, VENDOR_PROFILES[probe.vendor].defaultModel) ?? probe.models[0]!
  };
}

/** The parts of a model option {@link withProbedLocalServers} reads and sets. */
interface LocalServerOptionShape {
  readonly vendor: string;
  readonly configured: boolean;
  readonly via?: "env" | "connect" | "local" | "none";
  readonly defaultModel: string;
  readonly serverStatus?: string;
}

/**
 * Model options with what the last probe of each keyless local server found. A probed server's row carries
 * {@link localServerStatusText} as `serverStatus`; one that is running with models installed also counts as
 * configured, defaulting to an installed model. Options with a key or a login, and servers not probed yet,
 * are returned as they are.
 */
export function withProbedLocalServers<T extends LocalServerOptionShape>(options: readonly T[]): readonly T[] {
  return options.map((option) => {
    if (option.configured || option.via !== "local") return option;
    const probe = rememberedLocalServerProbe(option.vendor);
    if (probe === undefined) return option;
    const serverStatus = localServerStatusText(probe);
    const installed = rememberedLocalServerModels(option.vendor, option.defaultModel);
    return installed === undefined
      ? { ...option, serverStatus }
      : { ...option, configured: true, defaultModel: installed[0]!, serverStatus };
  });
}
