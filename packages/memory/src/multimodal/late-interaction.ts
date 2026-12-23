/**
 * Mode B — Late-Interaction Visual Patch Retriever (`LateInteractionVisualIndex` & `ColVisionStage1Adapter`).
 *
 * Implements ColPali / ColQwen / EVIE / ColBERT-style multi-vector late-interaction MaxSim
 * retrieval over patch-level visual document representations, seamlessly plugging into
 * {@link searchMultimodalMemory} alongside lexical BM25 and dense embeddings (RRF Hybrid Stage-1)
 * ahead of Omega's Stage-2 calibrated listwise visual reranker ({@link rerankVisualCandidates}).
 *
 * Guarantees:
 *  - Strictly tenant-partitioned multi-vector storage (vectors NEVER leak across tenants).
 *  - Strictly versioned by `encoderId` (token matrices from different encoders are NEVER compared).
 *  - Supports elastic Prefix-MRL truncation (`prefixDim`) with per-token L2 renormalization.
 *  - Intersects against the store's tenant-admitted, non-superseded record set in Stage-1 so
 *    deleted, quarantined, cross-tenant, or superseded records can NEVER resurface.
 *  - Preserves Mode A (zero-GPU serverless CPU+API) 100% intact when omitted.
 */

import { createHash } from "node:crypto";
import type { MemorySourceModality } from "../ingest/connector-types.js";
import { ownField } from "../internal/own-fields.js";
import type { MultimodalFetch } from "./gateway-adapters.js";
import { MultimodalMediaError } from "./magic-bytes.js";
import { normalizeMediaVaultTenant, type MediaVaultTenant } from "./vault.js";

const DEFAULT_HTTP_TIMEOUT_MS = 120_000;

/**
 * Packed row-major multi-vector token matrix (`rows` tokens × `dims` channels).
 * Row `i` spans `[i * dims, (i + 1) * dims)`.
 */
export interface MultiVectorMatrix {
  readonly rows: number;
  readonly dims: number;
  readonly data: Float32Array;
}

/** Input accepted when constructing or upserting a {@link MultiVectorMatrix}. */
export type MultiVectorInput = MultiVectorMatrix | ReadonlyArray<readonly number[] | Float32Array>;

/** Input passed to {@link LateInteractionVisualEncoder.encodeQuery}. */
export interface LateInteractionEncodeQueryInput {
  readonly query: string;
  readonly queryBytes?: Uint8Array;
  readonly queryMediaType?: string;
}

/** Input passed to {@link LateInteractionVisualEncoder.encodeDocument}. */
export interface LateInteractionEncodeDocumentInput {
  readonly bytes: Uint8Array;
  readonly mediaType?: string;
  readonly textFallback?: string;
}

/** Pluggable multi-vector late-interaction visual encoder (e.g. local MPS/CUDA ColVision or HTTP). */
export interface LateInteractionVisualEncoder {
  readonly id: string;
  readonly embeddingDim: number;
  /** Optional active Prefix-MRL channel width (`<= embeddingDim`). */
  readonly activeDim?: number;
  encodeQuery(input: LateInteractionEncodeQueryInput): Promise<MultiVectorMatrix>;
  encodeDocument(input: LateInteractionEncodeDocumentInput): Promise<MultiVectorMatrix>;
  encodeDocumentBatch?(
    inputs: readonly LateInteractionEncodeDocumentInput[]
  ): Promise<readonly MultiVectorMatrix[]>;
}

/** One stored multi-vector entry inside {@link LateInteractionVisualIndex}. */
export interface LateInteractionVisualEntry {
  readonly recordId: string;
  readonly tenantKey: string;
  readonly encoderId: string;
  readonly matrix: MultiVectorMatrix;
  readonly modality: MemorySourceModality;
}

/** Input to {@link LateInteractionVisualIndex.upsert}. */
export interface LateInteractionUpsertInput {
  readonly recordId: string;
  readonly tenant: MediaVaultTenant;
  readonly encoderId: string;
  readonly vectors: MultiVectorInput;
  readonly modality: MemorySourceModality;
  /** Whether to L2-normalize each token row upon ingest. Default: `true`. */
  readonly normalizeRows?: boolean;
}

/** Search options for {@link LateInteractionVisualIndex.search}. */
export interface LateInteractionSearchOptions {
  readonly tenant: MediaVaultTenant;
  readonly encoderId: string;
  readonly allowedRecordIds?: ReadonlySet<string>;
  readonly modalities?: readonly MemorySourceModality[];
  /** Optional Prefix-MRL channel truncation (`<= matrix.dims`), renormalizing each truncated token. */
  readonly prefixDim?: number;
  /** If `true`, divides MaxSim sum by query token count `|Q|`. Default: `false` (standard ColPali sum). */
  readonly normalizeByQueryLength?: boolean;
  readonly limit?: number;
  readonly minScore?: number;
}

/** One scored hit from {@link LateInteractionVisualIndex.search}. */
export interface LateInteractionSearchHit {
  readonly recordId: string;
  readonly maxSim: number;
  readonly modality: MemorySourceModality;
}

/** Configuration for {@link createHttpLateInteractionEncoder}. */
export interface HttpLateInteractionEncoderOptions {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly embeddingDim: number;
  readonly activeDim?: number;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly fetch?: MultimodalFetch;
}

/** Configuration for {@link ColVisionStage1Adapter}. */
export interface ColVisionStage1AdapterOptions {
  readonly encoder: LateInteractionVisualEncoder;
  readonly index?: LateInteractionVisualIndex;
  readonly prefixDim?: number;
  readonly normalizeByQueryLength?: boolean;
}

function isMultiVectorMatrix(input: MultiVectorInput): input is MultiVectorMatrix {
  if (Array.isArray(input) || typeof input !== "object" || input === null) {
    return false;
  }
  const candidate = input as unknown as Record<string, unknown>;
  return (
    typeof ownField(candidate, "rows") === "number" &&
    typeof ownField(candidate, "dims") === "number" &&
    ownField(candidate, "data") instanceof Float32Array
  );
}

/**
 * Convert nested number arrays or a packed {@link MultiVectorMatrix} into a validated,
 * optionally L2-row-normalized packed {@link MultiVectorMatrix}.
 */
export function packMultiVectorMatrix(
  input: MultiVectorInput,
  options?: { readonly normalizeRows?: boolean; readonly prefixDim?: number }
): MultiVectorMatrix {
  const normalize = options?.normalizeRows ?? true;
  let srcRows: number;
  let srcDims: number;
  let srcData: Float32Array;

  if (isMultiVectorMatrix(input)) {
    srcRows = Math.max(0, Math.floor(input.rows));
    srcDims = Math.max(0, Math.floor(input.dims));
    if (srcRows === 0 || srcDims === 0 || input.data.length < srcRows * srcDims) {
      return { rows: 0, dims: 0, data: new Float32Array(0) };
    }
    srcData = input.data;
  } else {
    srcRows = input.length;
    if (srcRows === 0) {
      return { rows: 0, dims: 0, data: new Float32Array(0) };
    }
    srcDims = input[0]?.length ?? 0;
    if (srcDims === 0) {
      return { rows: 0, dims: 0, data: new Float32Array(0) };
    }
    srcData = new Float32Array(srcRows * srcDims);
    for (let r = 0; r < srcRows; r += 1) {
      const row = input[r]!;
      const len = Math.min(srcDims, row.length);
      const offset = r * srcDims;
      for (let c = 0; c < len; c += 1) {
        const val = row[c]!;
        srcData[offset + c] = Number.isFinite(val) ? val : 0;
      }
    }
  }

  const outDims =
    options?.prefixDim !== undefined && options.prefixDim > 0
      ? Math.min(srcDims, Math.floor(options.prefixDim))
      : srcDims;
  const out = new Float32Array(srcRows * outDims);

  for (let r = 0; r < srcRows; r += 1) {
    const srcOff = r * srcDims;
    const dstOff = r * outDims;
    let sumSq = 0;
    for (let c = 0; c < outDims; c += 1) {
      const v = srcData[srcOff + c]!;
      const clean = Number.isFinite(v) ? v : 0;
      out[dstOff + c] = clean;
      sumSq += clean * clean;
    }
    if (normalize && sumSq > 1e-18) {
      const inv = 1 / Math.sqrt(sumSq);
      for (let c = 0; c < outDims; c += 1) {
        out[dstOff + c] = out[dstOff + c]! * inv;
      }
    }
  }

  return { rows: srcRows, dims: outDims, data: out };
}

/**
 * Exact ColPali / ColQwen / EVIE late-interaction MaxSim operator:
 * `S(Q, D) = sum_{i=1..|Q|} max_{j=1..|D|} <q_i, d_j>`
 *
 * When `prefixDim` is smaller than either matrix's channel dimension, truncates both token
 * matrices to the first `prefixDim` channels with per-token L2 renormalization (Prefix-MRL).
 */
export function computeMaxSim(
  query: MultiVectorMatrix,
  doc: MultiVectorMatrix,
  options?: {
    readonly prefixDim?: number;
    readonly normalizeByQueryLength?: boolean;
  }
): number {
  if (query.rows === 0 || doc.rows === 0 || query.dims === 0 || doc.dims === 0) {
    return 0;
  }
  const requestedPrefix =
    options?.prefixDim !== undefined && options.prefixDim > 0
      ? Math.floor(options.prefixDim)
      : undefined;

  let qMat = query;
  let dMat = doc;
  if (requestedPrefix !== undefined && (requestedPrefix < query.dims || requestedPrefix < doc.dims)) {
    const dim = Math.min(requestedPrefix, query.dims, doc.dims);
    qMat = packMultiVectorMatrix(query, { normalizeRows: true, prefixDim: dim });
    dMat = packMultiVectorMatrix(doc, { normalizeRows: true, prefixDim: dim });
  } else if (query.dims !== doc.dims) {
    return 0;
  }

  const dims = qMat.dims;
  const qRows = qMat.rows;
  const dRows = dMat.rows;
  const qData = qMat.data;
  const dData = dMat.data;

  let total = 0;
  for (let qi = 0; qi < qRows; qi += 1) {
    const qOff = qi * dims;
    let best = Number.NEGATIVE_INFINITY;
    for (let di = 0; di < dRows; di += 1) {
      const dOff = di * dims;
      let dot = 0;
      for (let k = 0; k < dims; k += 1) {
        dot += qData[qOff + k]! * dData[dOff + k]!;
      }
      if (dot > best) {
        best = dot;
      }
    }
    if (Number.isFinite(best)) {
      total += best;
    }
  }

  if (options?.normalizeByQueryLength) {
    return total / qRows;
  }
  return total;
}

/**
 * Tenant-partitioned, encoder-versioned late-interaction multi-vector visual patch index.
 */
export class LateInteractionVisualIndex {
  private readonly entries = new Map<string, LateInteractionVisualEntry>();

  private keyOf(tenantKey: string, encoderId: string, recordId: string): string {
    return `${tenantKey}\u0000${encoderId}\u0000${recordId}`;
  }

  upsert(input: LateInteractionUpsertInput): void {
    const normalized = normalizeMediaVaultTenant(input.tenant);
    const matrix = packMultiVectorMatrix(input.vectors, {
      normalizeRows: input.normalizeRows ?? true
    });
    if (matrix.rows === 0 || matrix.dims === 0) return;
    const key = this.keyOf(normalized.tenantKey, input.encoderId, input.recordId);
    this.entries.set(key, {
      recordId: input.recordId,
      tenantKey: normalized.tenantKey,
      encoderId: input.encoderId,
      matrix,
      modality: input.modality
    });
  }

  remove(recordIds: readonly string[], tenant: MediaVaultTenant): number {
    const normalized = normalizeMediaVaultTenant(tenant);
    const idSet = new Set(recordIds);
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.tenantKey === normalized.tenantKey && idSet.has(entry.recordId)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  search(
    queryVectors: MultiVectorInput,
    options: LateInteractionSearchOptions
  ): LateInteractionSearchHit[] {
    const normalized = normalizeMediaVaultTenant(options.tenant);
    const qMat = packMultiVectorMatrix(queryVectors, {
      normalizeRows: true,
      ...(options.prefixDim !== undefined ? { prefixDim: options.prefixDim } : {})
    });
    if (qMat.rows === 0 || qMat.dims === 0) return [];

    const modalitySet =
      options.modalities !== undefined && options.modalities.length > 0
        ? new Set(options.modalities)
        : undefined;
    const minScore = options.minScore ?? Number.NEGATIVE_INFINITY;
    const hits: LateInteractionSearchHit[] = [];

    for (const entry of this.entries.values()) {
      if (entry.tenantKey !== normalized.tenantKey) continue;
      if (entry.encoderId !== options.encoderId) continue;
      if (options.allowedRecordIds !== undefined && !options.allowedRecordIds.has(entry.recordId)) continue;
      if (modalitySet !== undefined && !modalitySet.has(entry.modality)) continue;

      const score = computeMaxSim(qMat, entry.matrix, {
        ...(options.prefixDim !== undefined ? { prefixDim: options.prefixDim } : {}),
        ...(options.normalizeByQueryLength !== undefined
          ? { normalizeByQueryLength: options.normalizeByQueryLength }
          : {})
      });
      if (Number.isFinite(score) && score > minScore) {
        hits.push({
          recordId: entry.recordId,
          maxSim: score,
          modality: entry.modality
        });
      }
    }

    hits.sort((a, b) => b.maxSim - a.maxSim || a.recordId.localeCompare(b.recordId));
    return options.limit !== undefined ? hits.slice(0, Math.max(1, options.limit)) : hits;
  }

  size(tenant?: MediaVaultTenant): number {
    if (tenant === undefined) return this.entries.size;
    const normalized = normalizeMediaVaultTenant(tenant);
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.tenantKey === normalized.tenantKey) count += 1;
    }
    return count;
  }
}

/**
 * Pluggable Stage-1 adapter bundling a {@link LateInteractionVisualEncoder} and
 * {@link LateInteractionVisualIndex} for Mode B visual patch indexing & retrieval.
 */
export class ColVisionStage1Adapter {
  readonly encoder: LateInteractionVisualEncoder;
  readonly index: LateInteractionVisualIndex;
  readonly prefixDim?: number;
  readonly normalizeByQueryLength: boolean;

  constructor(options: ColVisionStage1AdapterOptions) {
    this.encoder = options.encoder;
    this.index = options.index ?? new LateInteractionVisualIndex();
    if (options.prefixDim !== undefined) {
      this.prefixDim = options.prefixDim;
    } else if (options.encoder.activeDim !== undefined) {
      this.prefixDim = options.encoder.activeDim;
    }
    this.normalizeByQueryLength = options.normalizeByQueryLength ?? false;
  }

  async indexDocument(input: {
    readonly recordId: string;
    readonly tenant: MediaVaultTenant;
    readonly bytes: Uint8Array;
    readonly mediaType?: string;
    readonly textFallback?: string;
    readonly modality?: MemorySourceModality;
  }): Promise<MultiVectorMatrix> {
    const matrix = await this.encoder.encodeDocument({
      bytes: input.bytes,
      ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
      ...(input.textFallback !== undefined ? { textFallback: input.textFallback } : {})
    });
    const packed = packMultiVectorMatrix(matrix, {
      normalizeRows: true,
      ...(this.prefixDim !== undefined ? { prefixDim: this.prefixDim } : {})
    });
    this.index.upsert({
      recordId: input.recordId,
      tenant: input.tenant,
      encoderId: this.encoder.id,
      vectors: packed,
      modality: input.modality ?? "image",
      normalizeRows: false
    });
    return packed;
  }

  async retrieve(
    input: LateInteractionEncodeQueryInput,
    options: {
      readonly tenant: MediaVaultTenant;
      readonly allowedRecordIds?: ReadonlySet<string>;
      readonly modalities?: readonly MemorySourceModality[];
      readonly limit?: number;
      readonly minScore?: number;
      readonly precomputedQueryMatrix?: MultiVectorMatrix;
    }
  ): Promise<LateInteractionSearchHit[]> {
    const qMat = options.precomputedQueryMatrix ?? (await this.encoder.encodeQuery(input));
    return this.index.search(qMat, {
      tenant: options.tenant,
      encoderId: this.encoder.id,
      ...(options.allowedRecordIds !== undefined ? { allowedRecordIds: options.allowedRecordIds } : {}),
      ...(options.modalities !== undefined ? { modalities: options.modalities } : {}),
      ...(this.prefixDim !== undefined ? { prefixDim: this.prefixDim } : {}),
      normalizeByQueryLength: this.normalizeByQueryLength,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.minScore !== undefined ? { minScore: options.minScore } : {})
    });
  }
}

export function createColVisionStage1Adapter(
  options: ColVisionStage1AdapterOptions
): ColVisionStage1Adapter {
  return new ColVisionStage1Adapter(options);
}

function parseMatrixPayload(payload: unknown, label: string): MultiVectorMatrix {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new MultimodalMediaError(
      "MM_TRANSCODER_FAILED",
      `Late-interaction encoder ${label} returned invalid JSON payload.`,
      { httpStatus: 502 }
    );
  }
  const rec = payload as Record<string, unknown>;
  const rawVectors = ownField(rec, "vectors") ?? ownField(rec, "embeddings");
  if (!Array.isArray(rawVectors)) {
    throw new MultimodalMediaError(
      "MM_TRANSCODER_FAILED",
      `Late-interaction encoder ${label} response missing "vectors" array.`,
      { httpStatus: 502 }
    );
  }
  const rows: number[][] = [];
  for (const r of rawVectors) {
    if (!Array.isArray(r)) continue;
    rows.push(r.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0)));
  }
  return packMultiVectorMatrix(rows, { normalizeRows: true });
}

/**
 * Create an HTTP late-interaction encoder adapter connecting to any ColVision / ColQwen / EVIE
 * inference service exposing `POST /v1/encode/query` and `POST /v1/encode/document`.
 */
export function createHttpLateInteractionEncoder(
  options: HttpLateInteractionEncoderOptions
): LateInteractionVisualEncoder {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  if (baseUrl.length === 0) {
    throw new MultimodalMediaError(
      "MM_TRANSCODER_FAILED",
      "HTTP late-interaction encoder requires a non-empty baseUrl.",
      { httpStatus: 400 }
    );
  }
  const modelId = options.modelId.trim();
  const embeddingDim = Math.max(1, Math.floor(options.embeddingDim));
  const activeDim =
    options.activeDim !== undefined
      ? Math.max(1, Math.min(embeddingDim, Math.floor(options.activeDim)))
      : undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const fetchImpl: MultimodalFetch = sameHostFetch<MultimodalFetch>(options.fetch ?? sendsAsIs<MultimodalFetch>((input, init) => globalThis.fetch(input, init), globalThis.fetch));

  async function postJson(endpoint: string, body: Record<string, unknown>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.apiKey !== undefined && options.apiKey.trim().length > 0) {
      headers.Authorization = `Bearer ${options.apiKey.trim()}`;
    }
    try {
      const response = await fetchImpl(`${baseUrl}${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new MultimodalMediaError(
          "MM_TRANSCODER_FAILED",
          `Late-interaction encoder HTTP ${response.status}: ${text.slice(0, 300)}`,
          { httpStatus: response.status }
        );
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    id: `colvision-http:${modelId}`,
    embeddingDim,
    ...(activeDim !== undefined ? { activeDim } : {}),
    async encodeQuery(input: LateInteractionEncodeQueryInput): Promise<MultiVectorMatrix> {
      const payload = await postJson("/v1/encode/query", {
        model: modelId,
        query: input.query,
        ...(activeDim !== undefined ? { prefix_dim: activeDim } : {}),
        ...(input.queryBytes !== undefined && input.queryBytes.byteLength > 0
          ? {
              image_base64: Buffer.from(
                input.queryBytes.buffer,
                input.queryBytes.byteOffset,
                input.queryBytes.byteLength
              ).toString("base64"),
              media_type: input.queryMediaType ?? "image/jpeg"
            }
          : {})
      });
      const mat = parseMatrixPayload(payload, "encodeQuery");
      return activeDim !== undefined ? packMultiVectorMatrix(mat, { normalizeRows: true, prefixDim: activeDim }) : mat;
    },
    async encodeDocument(input: LateInteractionEncodeDocumentInput): Promise<MultiVectorMatrix> {
      const payload = await postJson("/v1/encode/document", {
        model: modelId,
        image_base64: Buffer.from(
          input.bytes.buffer,
          input.bytes.byteOffset,
          input.bytes.byteLength
        ).toString("base64"),
        media_type: input.mediaType ?? "image/jpeg",
        ...(activeDim !== undefined ? { prefix_dim: activeDim } : {})
      });
      const mat = parseMatrixPayload(payload, "encodeDocument");
      return activeDim !== undefined ? packMultiVectorMatrix(mat, { normalizeRows: true, prefixDim: activeDim }) : mat;
    }
  };
}

/**
 * Deterministic, zero-network late-interaction multi-vector encoder for reproducible unit tests
 * and offline verification. Emits one L2-normalized token vector per token / visual patch cue.
 */
export function createDeterministicLateInteractionEncoder(options?: {
  readonly id?: string;
  readonly dimensions?: number;
  readonly activeDim?: number;
}): LateInteractionVisualEncoder {
  const dims = Math.max(16, Math.min(512, Math.floor(options?.dimensions ?? 64)));
  const activeDim =
    options?.activeDim !== undefined
      ? Math.max(8, Math.min(dims, Math.floor(options.activeDim)))
      : undefined;
  const id = options?.id ?? `deterministic-colvision-v1:d${dims}`;

  function tokenToVector(token: string): Float32Array {
    const vec = new Float32Array(dims);
    const digest = createHash("sha256").update(`li-tok:${token}`, "utf8").digest();
    for (let i = 0; i < 6; i += 1) {
      const off = (i * 5) % (digest.length - 4);
      const bucket = digest.readUInt32LE(off) % dims;
      const sign = (digest[(off + 4) % digest.length]! & 1) === 0 ? 1 : -1;
      vec[bucket] = (vec[bucket] ?? 0) + sign * (1.0 - i * 0.1);
    }
    return vec;
  }

  function tokenize(text: string): string[] {
    const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const filtered = tokens.filter((t) => t.length >= 2);
    return filtered.length > 0 ? filtered.slice(0, 64) : ["empty"];
  }

  return {
    id,
    embeddingDim: dims,
    ...(activeDim !== undefined ? { activeDim } : {}),
    async encodeQuery(input: LateInteractionEncodeQueryInput): Promise<MultiVectorMatrix> {
      const toks = tokenize(input.query);
      const rows = toks.map((t) => tokenToVector(t));
      return packMultiVectorMatrix(rows, {
        normalizeRows: true,
        ...(activeDim !== undefined ? { prefixDim: activeDim } : {})
      });
    },
    async encodeDocument(input: LateInteractionEncodeDocumentInput): Promise<MultiVectorMatrix> {
      const asciiScan = Buffer.from(
        input.bytes.subarray(0, Math.min(input.bytes.byteLength, 32_768))
      ).toString("latin1");
      const combined = `${input.textFallback ?? ""} ${asciiScan}`;
      const toks = tokenize(combined);
      const rows = toks.map((t) => tokenToVector(t));
      return packMultiVectorMatrix(rows, {
        normalizeRows: true,
        ...(activeDim !== undefined ? { prefixDim: activeDim } : {})
      });
    }
  };
}
import { sameHostFetch, sendsAsIs } from "../same-host-fetch.js";
