import { localServerProbeUrl, type LocalServerVendor } from "./local-server-probe.js";

/** The minimum context at which an unverified local GPU fit deserves a startup warning. */
export const LOCAL_MEMORY_WARNING_CONTEXT_TOKENS = 32_768;

export interface LocalModelMemoryPreflightOptions {
  readonly vendor: LocalServerVendor;
  readonly model: string;
  readonly contextTokens: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface LocalModelMemoryPreflight {
  readonly vendor: LocalServerVendor;
  readonly model: string;
  readonly contextTokens: number;
  readonly modelContextTokens?: number;
  readonly modelBytes?: number;
  readonly kvCacheBytes?: number;
  readonly estimatedBytes?: number;
  readonly availableGpuBytes?: number;
  readonly suggestedContextTokens?: number;
  readonly warning?: string;
}

interface JsonRecord {
  readonly [key: string]: unknown;
}

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function positiveNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.replace(/,/gu, "").trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function bytes(value: unknown): number | undefined {
  const numeric = positiveNumber(value);
  if (numeric !== undefined) return numeric;
  if (typeof value !== "string") return undefined;
  const match = /^([\d.]+)\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)$/iu.exec(value.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = match[2]!.toLowerCase();
  const power =
    unit === "b"
      ? 0
      : unit === "kb" || unit === "kib"
        ? 1
        : unit === "mb" || unit === "mib"
          ? 2
          : unit === "gb" || unit === "gib"
            ? 3
            : 4;
  return amount * 1024 ** power;
}

function numberWithSuffix(
  record: JsonRecord | undefined,
  suffixes: readonly string[],
): number | undefined {
  if (record === undefined) return undefined;
  for (const [key, value] of Object.entries(record)) {
    if (suffixes.some((suffix) => key === suffix || key.endsWith(`.${suffix}`))) {
      const found = positiveNumber(value);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function byteWithKeys(record: JsonRecord | undefined, keys: readonly string[]): number | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const found = bytes(record[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findBytes(value: unknown, keys: ReadonlySet<string>, depth = 0): number | undefined {
  if (depth > 4 || !isRecord(value)) return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (keys.has(key.toLowerCase())) {
      const found = bytes(child);
      if (found !== undefined) return found;
    }
    const nested = findBytes(child, keys, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function quantizationBytesPerParameter(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const quantization = value.toUpperCase();
  if (/F(?:16|32)|BF16/u.test(quantization)) return quantization.includes("32") ? 4 : 2;
  if (/Q8|INT8/u.test(quantization)) return 1;
  if (/Q6/u.test(quantization)) return 0.75;
  if (/Q5/u.test(quantization)) return 0.625;
  if (/Q4|INT4/u.test(quantization)) return 0.55;
  if (/Q3/u.test(quantization)) return 0.45;
  if (/Q2/u.test(quantization)) return 0.35;
  return undefined;
}

function roundContext(tokens: number): number {
  return Math.max(1_024, Math.floor(tokens / 1_024) * 1_024);
}

function formatBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "an unknown amount";
  const gib = value / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(gib >= 10 ? 0 : 1)} GiB`;
  return `${(value / 1024 ** 2).toFixed(0)} MiB`;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value >= 1_024 && value % 1_024 === 0) return `${value / 1_024}k`;
  return String(value);
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  init?: RequestInit,
): Promise<unknown | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      headers: { accept: "application/json", ...(init?.headers ?? {}) },
    });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function processRows(body: unknown): readonly JsonRecord[] {
  if (!isRecord(body) || !Array.isArray(body.models)) return [];
  return body.models.filter(isRecord);
}

function modelProcess(rows: readonly JsonRecord[], model: string): JsonRecord | undefined {
  const wanted = model.trim().toLowerCase();
  return rows.find((row) => {
    const id = [row.name, row.model, row.identifier].find((value) => typeof value === "string") as
      | string
      | undefined;
    return id?.trim().toLowerCase() === wanted || id?.trim().toLowerCase().startsWith(`${wanted}:`);
  });
}

function modelRows(body: unknown, vendor: LocalServerVendor): readonly JsonRecord[] {
  if (!isRecord(body)) return [];
  const rows = vendor === "ollama" ? body.models : body.data;
  return Array.isArray(rows) ? rows.filter(isRecord) : [];
}

function modelId(row: JsonRecord): string | undefined {
  const id = [row.name, row.model, row.id, row.identifier].find(
    (value) => typeof value === "string",
  ) as string | undefined;
  return id?.trim() || undefined;
}

function modelMetadata(
  body: unknown,
  vendor: LocalServerVendor,
  model: string,
): JsonRecord | undefined {
  const rows = modelRows(body, vendor);
  const wanted = model.trim().toLowerCase();
  return (
    rows.find(
      (row) =>
        modelId(row)?.toLowerCase() === wanted ||
        modelId(row)?.toLowerCase().startsWith(`${wanted}:`),
    ) ?? rows[0]
  );
}

function deriveEstimate(
  vendor: LocalServerVendor,
  metadata: JsonRecord | undefined,
  process: JsonRecord | undefined,
): {
  readonly modelContextTokens?: number;
  readonly modelBytes?: number;
  readonly kvBytesPerToken?: number;
  readonly kvCacheBytes?: number;
  readonly estimatedBytes?: number;
  readonly availableGpuBytes?: number;
  readonly spilledToCpu: boolean;
} {
  const info = isRecord(metadata?.model_info) ? metadata.model_info : undefined;
  const details = isRecord(metadata?.details) ? metadata.details : undefined;
  const modelContextTokens =
    numberWithSuffix(info, ["context_length", "max_context_length"]) ??
    positiveNumber(metadata?.max_context_length) ??
    positiveNumber(metadata?.context_length);
  const parameterCount =
    numberWithSuffix(info, ["parameter_count", "parameters"]) ??
    positiveNumber(metadata?.parameter_count);
  const quantization =
    details?.quantization_level ?? metadata?.quantization ?? metadata?.quantization_level;
  const explicitModelBytes =
    byteWithKeys(metadata, ["size_bytes", "model_size_bytes", "weight_bytes"]) ??
    byteWithKeys(process, ["size", "size_bytes", "model_size_bytes"]);
  const inferredModelBytes =
    parameterCount !== undefined && quantizationBytesPerParameter(quantization) !== undefined
      ? parameterCount * quantizationBytesPerParameter(quantization)!
      : undefined;
  const modelBytes = explicitModelBytes ?? inferredModelBytes;

  const layers = numberWithSuffix(info, ["block_count", "layer_count", "num_layers"]);
  const embeddingLength = numberWithSuffix(info, ["embedding_length", "hidden_size", "n_embd"]);
  const attentionHeads = numberWithSuffix(info, [
    "attention.head_count",
    "head_count",
    "num_attention_heads",
  ]);
  const kvHeads =
    numberWithSuffix(info, ["attention.head_count_kv", "head_count_kv", "num_key_value_heads"]) ??
    attentionHeads;
  const headLength =
    numberWithSuffix(info, ["attention.key_length", "key_length", "head_dim"]) ??
    (embeddingLength !== undefined && attentionHeads !== undefined
      ? embeddingLength / attentionHeads
      : undefined);
  const kvBytesPerToken =
    layers !== undefined && kvHeads !== undefined && headLength !== undefined
      ? layers * kvHeads * headLength * 2 * 2
      : undefined;
  const kvCacheBytes =
    kvBytesPerToken !== undefined ? kvBytesPerToken * (modelContextTokens ?? 0) : undefined;
  const estimatedBytes =
    modelBytes !== undefined && kvCacheBytes !== undefined
      ? (modelBytes + kvCacheBytes) * 1.2
      : undefined;

  const availableGpuBytes =
    findBytes(
      metadata,
      new Set([
        "available_gpu_memory",
        "available_gpu_memory_bytes",
        "free_gpu_memory",
        "free_gpu_memory_bytes",
        "gpu_memory_free",
        "gpu_memory_free_bytes",
        "vram_free",
        "vram_free_bytes",
        "free_vram",
        "free_vram_bytes",
      ]),
    ) ??
    findBytes(
      process,
      new Set([
        "available_gpu_memory",
        "available_gpu_memory_bytes",
        "free_gpu_memory",
        "free_gpu_memory_bytes",
        "gpu_memory_free",
        "gpu_memory_free_bytes",
        "gpu_memory_free_bytes",
        "vram_free",
        "vram_free_bytes",
      ]),
    );
  const processSize = bytes(process?.size);
  const processVram = bytes(process?.size_vram) ?? bytes(process?.vram_size);
  const spilledToCpu =
    vendor === "ollama" &&
    processSize !== undefined &&
    processVram !== undefined &&
    processVram < processSize * 0.95;
  return {
    ...(modelContextTokens !== undefined ? { modelContextTokens } : {}),
    ...(modelBytes !== undefined ? { modelBytes } : {}),
    ...(kvBytesPerToken !== undefined ? { kvBytesPerToken } : {}),
    ...(kvCacheBytes !== undefined ? { kvCacheBytes } : {}),
    ...(estimatedBytes !== undefined ? { estimatedBytes } : {}),
    ...(availableGpuBytes !== undefined ? { availableGpuBytes } : {}),
    spilledToCpu,
  };
}

function suggestedContext(
  contextTokens: number,
  modelContextTokens: number | undefined,
  modelBytes: number | undefined,
  kvBytesPerToken: number | undefined,
  availableGpuBytes: number | undefined,
): number | undefined {
  let suggested =
    modelContextTokens !== undefined
      ? Math.min(contextTokens, modelContextTokens)
      : Math.min(contextTokens, LOCAL_MEMORY_WARNING_CONTEXT_TOKENS);
  if (
    availableGpuBytes !== undefined &&
    modelBytes !== undefined &&
    kvBytesPerToken !== undefined
  ) {
    const budget = Math.max(0, availableGpuBytes / 1.2 - modelBytes);
    suggested = Math.min(suggested, budget / kvBytesPerToken);
  }
  const rounded = roundContext(suggested);
  return rounded < contextTokens ? rounded : undefined;
}

function warningText(
  result: LocalModelMemoryPreflight,
  reason: "context" | "memory" | "spill" | "unknown",
): string {
  const estimate =
    result.estimatedBytes === undefined
      ? "the model's GPU requirement is not available"
      : `about ${formatBytes(result.estimatedBytes)} for weights and KV cache`;
  const available =
    result.availableGpuBytes === undefined
      ? "free VRAM was not reported"
      : `only ${formatBytes(result.availableGpuBytes)} of free VRAM was reported`;
  const suggested =
    result.suggestedContextTokens === undefined
      ? undefined
      : `Try ${formatTokens(result.suggestedContextTokens)} tokens`;
  const detail =
    reason === "spill"
      ? "Ollama is already spilling this model to CPU"
      : reason === "memory"
        ? `${estimate}; ${available}`
        : reason === "context"
          ? `the server advertises only ${formatTokens(result.modelContextTokens!)} tokens`
          : `${estimate}; ${available}`;
  return `⚠ local model memory: ${result.model} with a ${formatTokens(result.contextTokens)}-token context may not fit in GPU memory — ${detail}. CPU spill or a load failure is possible${suggested === undefined ? "." : `; ${suggested} to leave headroom.`}`;
}

/**
 * Read the local server's model facts before the first turn. This is deliberately best-effort: a server
 * that does not expose memory telemetry must not prevent a chat from starting, but large contexts still
 * get an honest estimate and a smaller-context suggestion when the model metadata makes one possible.
 */
export async function probeLocalModelMemory(
  options: LocalModelMemoryPreflightOptions,
): Promise<LocalModelMemoryPreflight> {
  const result: LocalModelMemoryPreflight = {
    vendor: options.vendor,
    model: options.model,
    contextTokens: Math.max(1, Math.floor(options.contextTokens)),
  };
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 1_000;
  const origin = localServerProbeUrl(
    options.vendor,
    options.env ?? globalThis.process?.env ?? {},
  ).origin;
  let metadata: unknown | undefined;
  let processBody: unknown | undefined;
  if (options.vendor === "ollama") {
    metadata = await fetchJson(`${origin}/api/show`, fetchImpl, timeoutMs, {
      method: "POST",
      body: JSON.stringify({ model: options.model }),
      headers: { "content-type": "application/json" },
    });
    processBody = await fetchJson(`${origin}/api/ps`, fetchImpl, timeoutMs);
  } else {
    metadata = await fetchJson(`${origin}/api/v0/models`, fetchImpl, timeoutMs);
    if (metadata === undefined)
      metadata = await fetchJson(`${origin}/v1/models`, fetchImpl, timeoutMs);
  }
  const model =
    options.vendor === "ollama"
      ? isRecord(metadata)
        ? metadata
        : undefined
      : modelMetadata(metadata, options.vendor, options.model);
  const process = modelProcess(processRows(processBody), options.model);
  const facts = deriveEstimate(options.vendor, model, process);
  const resultWithFacts: LocalModelMemoryPreflight = {
    ...result,
    ...(facts.modelContextTokens !== undefined
      ? { modelContextTokens: facts.modelContextTokens }
      : {}),
    ...(facts.modelBytes !== undefined ? { modelBytes: facts.modelBytes } : {}),
    ...(facts.kvCacheBytes !== undefined ? { kvCacheBytes: facts.kvCacheBytes } : {}),
    ...(facts.estimatedBytes !== undefined ? { estimatedBytes: facts.estimatedBytes } : {}),
    ...(facts.availableGpuBytes !== undefined
      ? { availableGpuBytes: facts.availableGpuBytes }
      : {}),
  };
  const suggested = suggestedContext(
    result.contextTokens,
    facts.modelContextTokens,
    facts.modelBytes,
    facts.kvBytesPerToken,
    facts.availableGpuBytes,
  );
  const memoryExceeded =
    facts.estimatedBytes !== undefined &&
    facts.availableGpuBytes !== undefined &&
    facts.estimatedBytes > facts.availableGpuBytes;
  const contextExceeded =
    facts.modelContextTokens !== undefined && result.contextTokens > facts.modelContextTokens;
  const largeAndUnknown =
    facts.estimatedBytes !== undefined &&
    result.contextTokens >= LOCAL_MEMORY_WARNING_CONTEXT_TOKENS &&
    facts.availableGpuBytes === undefined;
  const shouldWarn = facts.spilledToCpu || memoryExceeded || contextExceeded || largeAndUnknown;
  if (!shouldWarn) return resultWithFacts;
  const reason = facts.spilledToCpu
    ? "spill"
    : memoryExceeded
      ? "memory"
      : contextExceeded
        ? "context"
        : "unknown";
  const warned: LocalModelMemoryPreflight = {
    ...resultWithFacts,
    ...(suggested !== undefined ? { suggestedContextTokens: suggested } : {}),
  };
  return { ...warned, warning: warningText(warned, reason) };
}
