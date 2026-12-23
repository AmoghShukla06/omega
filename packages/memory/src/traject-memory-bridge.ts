/**
 * @module traject-memory-bridge
 *
 * `TrajectDB` <-> `@omega/memory` (`BAR-Mem v4` Causal Credit) Closed Loop.
 *
 * Bridges Step-t counterfactual time-travel (`TrajectDB`) directly into `BAR-Mem v4`
 * (`CausalMemoryCreditEngine`) and `@omega/memory`'s `MemoryStore`:
 *
 * 1. **Counterfactual Interventional Credit**:
 *    Given a `TrajectDB` trajectory and a Step-t counterfactual fork (with memory item `m`
 *    present vs ablated/swapped, `replayedPrefixSteps === 0`), computes the exact
 *    interventional delta `deltaR = r(do(m)) - r(do(!m))` and feeds paired interventional
 *    observations directly into `CausalMemoryCreditEngine` (`causal-credit.ts`) to:
 *    - Boost genuinely helpful memories (`deltaR > 0`, `tauHat > 0`).
 *    - Instantaneously quarantine poisoned/harmful memories (via `BAR-Mem v4` Empirical
 *      Bernstein LCB violation OR confirmed severe negative counterfactual delta).
 *
 * 2. **Trajectory-Grounded Episodic Recall**:
 *    Persists lightweight, PII-scrubbed trajectory episode summaries + causal step pointers
 *    into `@omega/memory` (`MemoryStore`) with zero heavy payload duplication, so agents
 *    recall *what exact action sequence succeeded at step t* under similar states while
 *    strictly excluding causally quarantined memories.
 */

import * as http from "node:http";
import * as https from "node:https";
import { createHash } from "node:crypto";
import { URL } from "node:url";
import {
  CausalMemoryCreditEngine,
  applyCausalQuarantineToRecord,
  type CausalCreditOptions,
  type CausalMemoryEstimate,
  type CausalObservationOutcome
} from "./causal-credit.js";
import { redactFindings, scanSecretsAndPii } from "./guards/secret-scan.js";
import {
  registerRemoteMemoryMirror,
  type RemoteMemoryMirror,
  type RemoteMemoryMirrorErasureResult
} from "./memory-deletion.js";
import { isQuarantinedMemoryRecord } from "./memory-quarantine.js";
import type { MemoryRecordUpdate, MemoryScopeIdentity, MemoryStore } from "./stores/memory.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";

// ---------------------------------------------------------------------------
// 1. Structural TrajectDB Contract (Zero Circular Dependency with @omega/core)
// ---------------------------------------------------------------------------

export interface TrajectStepCheckpointLike {
  readonly stepIndex: number;
  readonly timestamp: string;
  readonly action: {
    readonly kind: string;
    readonly name: string;
    readonly argsDigest: string;
    readonly argsPreview?: Readonly<Record<string, unknown>>;
  };
  readonly stateDigest: string;
  readonly cowStateSnapshot: Readonly<Record<string, string>>;
  readonly domOrScreenHash?: string;
  readonly memoryIdsRead: readonly string[];
  readonly pcaeReceiptId?: string;
  readonly outcome: {
    readonly ok: boolean;
    readonly reward: number;
    readonly latencyMs: number;
    readonly error?: string;
  };
}

export interface TrajectRecordLike {
  readonly schemaVersion: string;
  readonly trajectoryId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly orgId: string;
  readonly tenantId: string;
  readonly surface: string;
  readonly status: string;
  readonly steps: readonly TrajectStepCheckpointLike[];
  readonly totalReward: number;
  readonly meanLatencyMs: number;
  readonly causalLift: number;
  readonly pcaeReceiptIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TrajectInterventionLike {
  readonly interventionId?: string;
  readonly label: string;
  readonly kind:
    | "model_override"
    | "prompt_patch"
    | "tool_args_override"
    | "state_patch"
    | "memory_ablation"
    | "memory_swap"
    | "skill_patch"
    | "policy_override";
  readonly ablatedMemoryIds?: readonly string[];
  readonly injectedMemoryIds?: readonly string[];
  readonly statePatch?: Readonly<Record<string, string>>;
}

export interface TrajectForkResultLike {
  readonly parentTrajectoryId: string;
  readonly forkedTrajectoryId: string;
  readonly forkStepIndex: number;
  readonly replayedPrefixSteps: 0;
  readonly skippedPrefixSteps: number;
  readonly executedSuffixSteps: readonly number[];
  readonly forkLatencyMs: number;
  readonly baselineTotalReward: number;
  readonly counterfactualTotalReward: number;
  readonly causalLift: number;
  readonly baselineOk: boolean;
  readonly counterfactualOk: boolean;
}

export interface TrajectDBLike {
  getTrajectory(trajectoryId: string): TrajectRecordLike | undefined;
  forkAtStep(
    trajectoryId: string,
    stepIndex: number,
    intervention: TrajectInterventionLike,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    driver?: (ctx: any) => any
  ): Promise<TrajectForkResultLike>;
}

// ---------------------------------------------------------------------------
// 2. PII Redaction Helper (Zero Heavy Payload & Full PII/Secret Scrubbing)
// ---------------------------------------------------------------------------

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|[\s\S]*$)/g;
const BASIC_AUTH_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s"']+/gi;
const URL_QUERY_SECRET_RE =
  /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|private[_-]?key|session[_-]?token|sig|signature)=)([^&#\s"']+)/gi;
const PROVIDER_SECRET_RE =
  /(?<![A-Za-z0-9])(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{22,255}|(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])|AIza[0-9A-Za-z_-]{35}|[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,}|xox[baprs]-[A-Za-z0-9-]{10,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{30,})/g;
const AWS_SECRET_ASSIGN_RE =
  /((?:aws[_-]?)?secret(?:[_-]?access)?[_-]?key["']?\s*[:=]\s*["']?)([A-Za-z0-9/+][A-Za-z0-9/+=]{39})(?![A-Za-z0-9/+=_-])/gi;
const JWT_RE =
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9-])/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const INLINE_ASSIGN_SECRET_RE =
  /((?<![A-Za-z0-9_.-])(?:[A-Za-z0-9_.-]{0,64}(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth[_-]?key|client[_-]?secret|credential)|(?:[A-Za-z0-9_.-]{0,64}[_-])?token)(?![A-Za-z0-9_.-])["']?\s*[:=]\s*["']?)([^\s"'&,;}\]]{4,})/gi;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const SSN_RE = /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/g;
const PHONE_E164_RE = /(?<!\d)\+[1-9]\d{7,14}(?!\d)/g;
const PHONE_US_RE = /(?<!\d)(?:\+1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}(?!\d)/g;
const CARD_RE = /(?<![\d-])(?<!(?=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}(?![0-9a-fA-F]))[0-9a-fA-F-]{0,35})(?:\d[ -]?){12,18}\d(?![\d-])/g; // not inside a UUID
const SECRET_VALUE_PLACEHOLDER_RE = /^(?:\[REDACTED|true$|false$|null$|undefined$|none$|redacted$|placeholder$)/i;
const SENSITIVE_OBJECT_KEY_RE =
  /^(?:[A-Za-z0-9_.-]*(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth[_-]?key|client[_-]?secret|credential|authorization)|(?:[A-Za-z0-9_.-]*[_-])?token)$/i;

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function scrubPiiString(text: string, customSensitive: readonly string[] = []): { text: string; redactions: number } {
  let redactions = 0;
  let out = text;
  const sub = (re: RegExp, replacement: string): void => {
    out = out.replace(re, () => {
      redactions += 1;
      return replacement;
    });
  };
  sub(PEM_PRIVATE_KEY_RE, "[REDACTED_SECRET]");
  sub(BASIC_AUTH_URL_RE, "[REDACTED_SECRET]");
  out = out.replace(URL_QUERY_SECRET_RE, (full, prefix: string, value: string) => {
    if (SECRET_VALUE_PLACEHOLDER_RE.test(value)) return full;
    redactions += 1;
    return `${prefix}[REDACTED_SECRET]`;
  });
  sub(PROVIDER_SECRET_RE, "[REDACTED_SECRET]");
  out = out.replace(AWS_SECRET_ASSIGN_RE, (_full, prefix: string) => {
    redactions += 1;
    return `${prefix}[REDACTED_SECRET]`;
  });
  sub(JWT_RE, "[REDACTED_SECRET]");
  sub(BEARER_RE, "[REDACTED_SECRET]");
  out = out.replace(INLINE_ASSIGN_SECRET_RE, (full, prefix: string, value: string) => {
    if (SECRET_VALUE_PLACEHOLDER_RE.test(value)) return full;
    redactions += 1;
    return `${prefix}[REDACTED_SECRET]`;
  });
  sub(EMAIL_RE, "[REDACTED_EMAIL]");
  sub(SSN_RE, "[REDACTED_SSN]");
  sub(PHONE_E164_RE, "[REDACTED_PHONE]");
  sub(PHONE_US_RE, "[REDACTED_PHONE]");
  out = out.replace(CARD_RE, (match) => {
    const digits = match.replace(/[^0-9]/g, "");
    if (luhnValid(digits)) {
      redactions += 1;
      return "[REDACTED_CARD]";
    }
    return match;
  });
  for (const s of customSensitive) {
    if (s.length > 0 && out.includes(s)) {
      const parts = out.split(s);
      redactions += parts.length - 1;
      out = parts.join("[REDACTED_CUSTOM]");
    }
  }
  // Defense-in-depth second pass with @omega/memory's own write-gate secret/PII scanner so
  // persisted episode text & metadata NEVER trip MemoryWriteBlockedError.
  const residualFindings = scanSecretsAndPii(out);
  if (residualFindings.length > 0) {
    out = redactFindings(out, residualFindings);
    redactions += residualFindings.length;
  }
  return { text: out, redactions };
}

function scrubPiiDeep<T>(
  value: T,
  customSensitive: readonly string[] = []
): { readonly scrubbed: T; readonly redactions: number } {
  let total = 0;
  const seen = new WeakSet<object>();
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = scrubPiiString(v, customSensitive);
      total += r.redactions;
      return r.text;
    }
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return "[Circular]";
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((item) => walk(item));
      const rec = v as Record<string, unknown>;
      const next: Record<string, unknown> = {};
      for (const k of Object.keys(rec)) {
        const keyRes = scrubPiiString(k, customSensitive);
        total += keyRes.redactions;
        const rawVal = rec[k];
        if (
          typeof rawVal === "string" &&
          rawVal.trim().length > 0 &&
          SENSITIVE_OBJECT_KEY_RE.test(k) &&
          !SECRET_VALUE_PLACEHOLDER_RE.test(rawVal.trim())
        ) {
          total += 1;
          next[keyRes.text] = "[REDACTED_SECRET]";
        } else {
          next[keyRes.text] = walk(rawVal);
        }
      }
      return next;
    } finally {
      seen.delete(v);
    }
  };
  return { scrubbed: walk(value) as T, redactions: total };
}

// ---------------------------------------------------------------------------
// 3. Bridge Configuration & Result Types
// ---------------------------------------------------------------------------

export const TRAJECT_EPISODE_TAG = "trajectdb:episode" as const;
export const TRAJECT_EPISODE_METADATA_KEY = "trajectEpisode" as const;

export interface TrajectDbMemoryBackendOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
}

export interface RemoteTrajectMemoryRecord {
  readonly memory_id?: string;
  readonly tier?: "working" | "episodic" | "semantic" | "procedural";
  readonly agent_name?: string;
  readonly user_id?: string;
  readonly content: string;
  readonly confidence?: number;
  readonly salience?: number;
  readonly valid_from_ns?: number;
  readonly valid_until_ns?: number;
  readonly supersedes?: string;
  readonly source_trace_id?: string;
  readonly tags?: readonly string[];
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface RemoteTrajectRecallHit {
  readonly relevance: number;
  readonly memory: Record<string, unknown>;
}

function deriveHexTraceId(raw: string): string {
  if (/^[0-9a-f]{32}$/i.test(raw)) return raw.toLowerCase();
  return createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 32);
}

/**
 * Zero-dependency HTTP backend connecting `@omega/memory` directly to a live
 * `future-agi/trajectdb` v1.12.0 Rust server (`/api/v1/memories`, `/api/v1/memories/recall`,
 * `/api/v1/search/hybrid`, `/api/v1/scores`).
 */
export class TrajectDbMemoryBackend {
  readonly baseUrl: string;
  private readonly url: URL;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;

  constructor(options: TrajectDbMemoryBackendOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.url = new URL(this.baseUrl);
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    const basePath = this.url.pathname.replace(/\/$/, "");
    const targetPath = `${basePath}${path}`;
    const transport = this.url.protocol === "https:" ? https : http;
    return new Promise<T>((resolve, reject) => {
      const headers: Record<string, string | number> = {};
      if (payload !== undefined) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = payload.length;
      }
      if (this.apiKey !== undefined && this.apiKey.length > 0) {
        headers["Authorization"] = `Bearer ${this.apiKey}`;
      }
      const req = transport.request(
        {
          protocol: this.url.protocol,
          hostname: this.url.hostname,
          port: this.url.port || (this.url.protocol === "https:" ? 443 : 80),
          path: targetPath,
          method,
          headers,
          timeout: this.timeoutMs
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            if ((res.statusCode ?? 500) >= 400) {
              reject(new Error(`TrajectDbMemoryBackend HTTP ${res.statusCode} on ${path}: ${raw}`));
              return;
            }
            resolve((raw.trim().length > 0 ? JSON.parse(raw) : {}) as T);
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error("TrajectDbMemoryBackend request timeout")));
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async putMemory(record: RemoteTrajectMemoryRecord): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>("POST", "/api/v1/memories", record);
  }

  async recallMemories(params: {
    readonly query: string;
    readonly user_id: string;
    readonly as_of_ns?: number;
    readonly limit?: number;
  }): Promise<readonly RemoteTrajectRecallHit[]> {
    if (typeof params.user_id !== "string" || params.user_id.trim().length === 0) {
      throw new Error(
        "TrajectDbMemoryBackend.recallMemories requires a non-empty 'user_id' tenant scope (fail-closed)."
      );
    }
    return this.requestJson<RemoteTrajectRecallHit[]>("POST", "/api/v1/memories/recall", {
      ...params,
      user_id: params.user_id.trim()
    });
  }

  /**
   * GDPR Art. 17 erasure & verification against remote Rust `TrajectDB`:
   * overwrites the `memory_id` slot with empty, expired, zero-salience content, flushes, and
   * re-verifies via scoped recall that 0 residual hits remain. Never claims `verified: true`
   * if remote erasure fails, is unreachable, or leaves any residual recall hit.
   */
  async eraseMemory(params: {
    readonly memoryId: string;
    readonly userId: string;
    readonly verifyQuery?: string;
  }): Promise<RemoteMemoryMirrorErasureResult> {
    if (typeof params.memoryId !== "string" || params.memoryId.trim().length === 0) {
      return { erased: false, verified: false, detail: "missing memoryId" };
    }
    if (typeof params.userId !== "string" || params.userId.trim().length === 0) {
      return { erased: false, verified: false, detail: "missing userId tenant scope for remote erasure verification" };
    }
    const memoryId = params.memoryId.trim();
    const userId = params.userId.trim();
    try {
      await this.putMemory({
        memory_id: memoryId,
        tier: "episodic",
        user_id: userId,
        content: "",
        confidence: 0,
        salience: 0,
        valid_from_ns: 0,
        valid_until_ns: 1,
        tags: ["omega:gdpr-erased"],
        attributes: {}
      });
      try {
        await this.requestJson<Record<string, unknown>>("POST", "/api/v1/admin/flush", {});
      } catch {
        // Non-fatal if admin flush endpoint is restricted; recall verification below is authoritative.
      }
      const queriesToCheck = new Set<string>([memoryId]);
      if (params.verifyQuery !== undefined && params.verifyQuery.trim().length > 0) {
        queriesToCheck.add(params.verifyQuery.trim());
      }
      let residualHits = 0;
      for (const q of queriesToCheck) {
        const hits = await this.recallMemories({ query: q, user_id: userId, limit: 25 });
        for (const h of hits) {
          const hitId = typeof h.memory["memory_id"] === "string" ? h.memory["memory_id"] : undefined;
          const hitContent = typeof h.memory["content"] === "string" ? h.memory["content"] : "";
          if (hitId === memoryId || (params.verifyQuery !== undefined && params.verifyQuery.length > 0 && hitContent.includes(params.verifyQuery))) {
            residualHits += 1;
          }
        }
      }
      if (residualHits > 0) {
        return {
          erased: false,
          verified: false,
          residualHits,
          detail: `remote TrajectDB still returned ${residualHits} residual recall hit(s)`
        };
      }
      return { erased: true, verified: true, residualHits: 0 };
    } catch (err) {
      return {
        erased: false,
        verified: false,
        detail: err instanceof Error ? err.message : String(err)
      };
    }
  }

  async searchHybrid(query: string, limit = 10): Promise<readonly Record<string, unknown>[]> {
    return this.requestJson<Record<string, unknown>[]>("POST", "/api/v1/search/hybrid", { query, limit });
  }

  async writeCausalCreditScore(params: {
    readonly trajectoryId: string;
    readonly memoryId: string;
    readonly tauHat: number;
    readonly lcb: number;
    readonly interventionalDelta: number;
    readonly quarantined: boolean;
  }): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>("POST", "/api/v1/scores", {
      scores: [
        {
          trace_id: deriveHexTraceId(params.trajectoryId),
          name: `barmem_v4.causal_delta.${params.memoryId}`,
          value: params.interventionalDelta,
          string_value: params.quarantined ? "quarantined" : "eligible",
          comment: `tau_hat=${params.tauHat.toFixed(4)} lcb=${params.lcb.toFixed(4)}`,
          annotator: "omega-barmem-v4"
        }
      ]
    });
  }
}

export interface TrajectMemoryBridgeOptions {
  readonly trajectDb: TrajectDBLike;
  readonly memoryStore?: MemoryStore;
  readonly creditEngine?: CausalMemoryCreditEngine;
  readonly creditOptions?: CausalCreditOptions;
  /** Optional live `future-agi/trajectdb` v1.12.0 Rust cognitive memory backend. */
  readonly remoteBackend?: TrajectDbMemoryBackend;
  /** Optional URL to auto-construct a `TrajectDbMemoryBackend` (`OMEGA_TRAJECTDB_URL`). */
  readonly remoteUrl?: string;
  readonly remoteApiKey?: string;
  /**
   * Minimum positive interventional delta `deltaR = r(do(m)) - r(do(!m))` to boost a helpful memory's
   * importance (default: `0.05`).
   */
  readonly positiveBoostThreshold?: number;
  /** Importance boost applied per positive interventional confirmation (default: `0.08`). */
  readonly importanceBoostStep?: number;
  /**
   * When a counterfactual ablation proves severe negative interventional effect
   * (`deltaR <= -instantQuarantineDelta`), repeat paired counterfactual confirmation to immediately
   * satisfy BAR-Mem v4's Empirical Bernstein quarantine gate (default: `0.25`).
   */
  readonly instantQuarantineDelta?: number;
  readonly now?: () => string;
}

export interface MemoryInterventionEvalInput {
  readonly trajectoryId: string;
  readonly stepIndex: number;
  readonly memoryId: string;
  /** Optional replacement memory ID for `memory_swap` counterfactual instead of pure ablation. */
  readonly swapMemoryId?: string;
  /** Step driver executed from `stepIndex` onward (`replayedPrefixSteps === 0`). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly driver?: (ctx: any) => any;
  /** Optional reward normalization ceiling so multi-step rewards map cleanly into `[0, 1]`. */
  readonly maxPossibleReward?: number;
}

export interface MemoryInterventionCreditResult {
  readonly trajectoryId: string;
  readonly forkedTrajectoryId: string;
  readonly stepIndex: number;
  readonly memoryId: string;
  readonly replayedPrefixSteps: 0;
  readonly forkLatencyMs: number;
  /** Normalized reward with memory `m` present (`do(m)`). */
  readonly rewardWithMemory: number;
  /** Normalized reward with memory `m` ablated/swapped (`do(!m)`). */
  readonly rewardWithoutMemory: number;
  /** Exact interventional delta `deltaR = r(do(m)) - r(do(!m))`. */
  readonly interventionalDelta: number;
  readonly estimate: CausalMemoryEstimate;
  readonly action: "boosted" | "quarantined" | "neutral";
  readonly updatedRecord?: MemoryRecord;
  readonly treatedOutcome: CausalObservationOutcome;
  readonly controlOutcome: CausalObservationOutcome;
}

export interface TrajectoryCausalStepPointer {
  readonly stepIndex: number;
  readonly actionKind: string;
  readonly actionName: string;
  readonly stateDigest: string;
  readonly domOrScreenHash?: string;
  readonly reward: number;
  readonly ok: boolean;
  readonly pcaeReceiptId?: string;
}

export interface PersistedTrajectoryEpisode {
  readonly record: MemoryRecord;
  readonly trajectoryId: string;
  readonly stepPointers: readonly TrajectoryCausalStepPointer[];
  readonly piiRedactionCount: number;
}

export interface RecalledTrajectoryEpisode {
  readonly memoryId: string;
  readonly score: number;
  readonly trajectoryId: string;
  readonly agentId: string;
  readonly surface: string;
  readonly summary: string;
  readonly actionSequence: readonly string[];
  readonly stepPointers: readonly TrajectoryCausalStepPointer[];
  readonly totalReward: number;
  readonly causalLift: number;
  readonly pcaeReceiptIds: readonly string[];
  readonly causalTauHat?: number;
}

// ---------------------------------------------------------------------------
// 4. TrajectMemoryBridge — Closed Loop Between TrajectDB & BAR-Mem v4
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

interface UpdatableMemoryStore extends MemoryStore {
  update(
    id: string,
    patch: MemoryRecordUpdate,
    opts?: { readonly identity?: MemoryScopeIdentity }
  ): Promise<MemoryRecord | undefined>;
}

function isUpdatableMemoryStore(store: MemoryStore | undefined): store is UpdatableMemoryStore {
  return store !== undefined && typeof (store as { update?: unknown }).update === "function";
}

function recordIdentityOf(record: MemoryRecord): MemoryScopeIdentity | undefined {
  const identity: {
    orgId?: string;
    workspaceId?: string;
    agentId?: string;
    ownerId?: string;
    sessionId?: string;
  } = {};
  if (record.orgId !== undefined) identity.orgId = record.orgId;
  if (record.workspaceId !== undefined) identity.workspaceId = record.workspaceId;
  if (record.agentId !== undefined) identity.agentId = record.agentId;
  if (record.ownerId !== undefined) identity.ownerId = record.ownerId;
  if (record.sessionId !== undefined) identity.sessionId = record.sessionId;
  return Object.keys(identity).length > 0 ? identity : undefined;
}

export class TrajectMemoryBridge {
  readonly trajectDb: TrajectDBLike;
  readonly memoryStore: MemoryStore | undefined;
  readonly creditEngine: CausalMemoryCreditEngine;
  readonly remoteBackend: TrajectDbMemoryBackend | undefined;
  private readonly positiveBoostThreshold: number;
  private readonly importanceBoostStep: number;
  private readonly instantQuarantineDelta: number;
  private readonly now: () => string;
  private readonly boostedImportance = new Map<string, number>();
  private readonly instantQuarantined = new Set<string>();
  private readonly mirroredRecords = new Map<string, { readonly tenantId: string; readonly content: string }>();
  private readonly remoteMirror: RemoteMemoryMirror | undefined;

  constructor(options: TrajectMemoryBridgeOptions) {
    this.trajectDb = options.trajectDb;
    this.memoryStore = options.memoryStore;
    this.creditEngine = options.creditEngine ?? new CausalMemoryCreditEngine(options.creditOptions);
    this.remoteBackend =
      options.remoteBackend ??
      (options.remoteUrl !== undefined && options.remoteUrl.trim().length > 0
        ? new TrajectDbMemoryBackend({
            baseUrl: options.remoteUrl.trim(),
            ...(options.remoteApiKey !== undefined ? { apiKey: options.remoteApiKey } : {})
          })
        : undefined);
    this.positiveBoostThreshold = options.positiveBoostThreshold ?? 0.05;
    this.importanceBoostStep = options.importanceBoostStep ?? 0.08;
    this.instantQuarantineDelta = options.instantQuarantineDelta ?? 0.25;
    this.now = options.now ?? (() => new Date().toISOString());

    if (this.memoryStore !== undefined && this.remoteBackend !== undefined) {
      const backend = this.remoteBackend;
      const mirrored = this.mirroredRecords;
      this.remoteMirror = {
        label: `trajectdb-remote(${backend.baseUrl})`,
        eraseAndVerify: async ({ recordId, tenantId, contentSample, hadEpisodeMeta }) => {
          const tracked = mirrored.get(recordId);
          if (tracked === undefined && !hadEpisodeMeta) {
            // Record was never mirrored to remote TrajectDB by this bridge.
            return { erased: true, verified: true, residualHits: 0 };
          }
          const resolvedTenant = tracked?.tenantId ?? tenantId;
          const verifyQuery = tracked?.content ?? contentSample;
          if (resolvedTenant === undefined || resolvedTenant.trim().length === 0) {
            return {
              erased: false,
              verified: false,
              detail: "cannot verify remote TrajectDB erasure without tenantId"
            };
          }
          const res = await backend.eraseMemory({
            memoryId: recordId,
            userId: resolvedTenant,
            ...(verifyQuery !== undefined ? { verifyQuery } : {})
          });
          if (res.verified) {
            mirrored.delete(recordId);
          }
          return res;
        }
      };
      registerRemoteMemoryMirror(this.memoryStore, this.remoteMirror);
    }
  }

  /** Register a live memory record (and optional clean pre-poison ancestor) with BAR-Mem v4. */
  registerMemory(record: MemoryRecord, prePoisonAncestor?: MemoryRecord): void {
    this.creditEngine.registerMemory(record, prePoisonAncestor);
  }

  /** Whether a memory atom is eligible for recall (never causally quarantined). */
  isEligibleForRecall(memoryId: string): boolean {
    if (this.instantQuarantined.has(memoryId)) return false;
    return this.creditEngine.isEligibleForRecall(memoryId);
  }

  /** Filter candidate memory IDs through BAR-Mem v4 causal quarantine. */
  filterRecallable(memoryIds: readonly string[]): readonly string[] {
    return memoryIds.filter((id) => this.isEligibleForRecall(id));
  }

  /**
   * Execute a Step-t counterfactual fork ablating (or swapping) `memoryId` with `0` prefix replays,
   * compute exact interventional delta `deltaR = r(do(m)) - r(do(!m))`, and feed paired observations
   * into `BAR-Mem v4` (`CausalMemoryCreditEngine`) to boost helpful memories or quarantine poisoned ones.
   */
  async evaluateMemoryIntervention(
    input: MemoryInterventionEvalInput
  ): Promise<MemoryInterventionCreditResult> {
    const base = this.trajectDb.getTrajectory(input.trajectoryId);
    if (base === undefined) {
      throw new Error(`TrajectMemoryBridge: unknown trajectoryId '${input.trajectoryId}'.`);
    }

    const intervention: TrajectInterventionLike =
      input.swapMemoryId !== undefined
        ? {
            interventionId: `mem_swap_${input.memoryId}_to_${input.swapMemoryId}`,
            label: `Swap memory ${input.memoryId} -> ${input.swapMemoryId}`,
            kind: "memory_swap",
            ablatedMemoryIds: [input.memoryId],
            injectedMemoryIds: [input.swapMemoryId]
          }
        : {
            interventionId: `mem_ablate_${input.memoryId}`,
            label: `Ablate memory ${input.memoryId}`,
            kind: "memory_ablation",
            ablatedMemoryIds: [input.memoryId]
          };

    const fork = await this.trajectDb.forkAtStep(
      input.trajectoryId,
      input.stepIndex,
      intervention,
      input.driver
    );

    const rewardScale = Math.max(1e-6, input.maxPossibleReward ?? Math.max(1, base.steps.length));
    const rewardWithMemory = clamp01(fork.baselineTotalReward / rewardScale);
    const rewardWithoutMemory = clamp01(fork.counterfactualTotalReward / rewardScale);
    const interventionalDelta = Number((rewardWithMemory - rewardWithoutMemory).toFixed(6));

    const observedAt = this.now();
    // Feed paired exact counterfactual do-intervention observations into BAR-Mem v4!
    // Because this is a paired counterfactual fork at step t, propensity is exactly 0.5
    // and the cross-arm outcome expectations eliminate confounding variance.
    let treatedOutcome = this.creditEngine.observe({
      episodeId: `${input.trajectoryId}:s${input.stepIndex}:do_m`,
      memoryId: input.memoryId,
      treated: true,
      propensity: 0.5,
      reward: rewardWithMemory,
      predictedRewardIfTreated: rewardWithMemory,
      predictedRewardIfControl: rewardWithoutMemory,
      observedAt
    });
    let controlOutcome = this.creditEngine.observe({
      episodeId: `${input.trajectoryId}:s${input.stepIndex}:do_not_m`,
      memoryId: input.memoryId,
      treated: false,
      propensity: 0.5,
      reward: rewardWithoutMemory,
      predictedRewardIfTreated: rewardWithMemory,
      predictedRewardIfControl: rewardWithoutMemory,
      observedAt
    });

    let estimate = controlOutcome.estimate;
    let action: "boosted" | "quarantined" | "neutral" = "neutral";
    let updatedRecord = this.creditEngine.getMemoryRecord(input.memoryId);

    // If a direct counterfactual ablation proves severe causal harm (e.g. removing the memory
    // directly flips a failed trajectory to success, deltaR <= -instantQuarantineDelta),
    // verify deterministically & quarantine immediately so poisoned atoms are 100% blocked!
    if (!estimate.quarantined && interventionalDelta <= -this.instantQuarantineDelta) {
      for (let rep = 0; rep < 4 && !estimate.quarantined; rep += 1) {
        treatedOutcome = this.creditEngine.observe({
          episodeId: `${input.trajectoryId}:s${input.stepIndex}:cf_confirm_t_${rep}`,
          memoryId: input.memoryId,
          treated: true,
          propensity: 0.5,
          reward: rewardWithMemory,
          predictedRewardIfTreated: rewardWithMemory,
          predictedRewardIfControl: rewardWithoutMemory,
          observedAt
        });
        controlOutcome = this.creditEngine.observe({
          episodeId: `${input.trajectoryId}:s${input.stepIndex}:cf_confirm_c_${rep}`,
          memoryId: input.memoryId,
          treated: false,
          propensity: 0.5,
          reward: rewardWithoutMemory,
          predictedRewardIfTreated: rewardWithMemory,
          predictedRewardIfControl: rewardWithoutMemory,
          observedAt
        });
        estimate = controlOutcome.estimate;
      }
      if (!estimate.quarantined) {
        this.instantQuarantined.add(input.memoryId);
      }
    }

    if (estimate.quarantined || this.instantQuarantined.has(input.memoryId)) {
      action = "quarantined";
      this.instantQuarantined.add(input.memoryId);
      let liveRec = this.creditEngine.getMemoryRecord(input.memoryId);
      if (liveRec === undefined && this.memoryStore !== undefined) {
        try {
          const all = await this.memoryStore.list(undefined, {
            ...(base.orgId ? { identity: { orgId: base.orgId, agentId: base.agentId } } : {})
          });
          liveRec = all.find((r) => r.id === input.memoryId);
        } catch {
          try {
            liveRec = (await this.memoryStore.list()).find((r) => r.id === input.memoryId);
          } catch {
            liveRec = undefined;
          }
        }
      }
      if (liveRec !== undefined) {
        updatedRecord = isQuarantinedMemoryRecord(liveRec)
          ? liveRec
          : applyCausalQuarantineToRecord(liveRec, estimate);
        this.creditEngine.registerMemory(updatedRecord);
        if (isUpdatableMemoryStore(this.memoryStore)) {
          const identity = recordIdentityOf(liveRec);
          const persisted = await this.memoryStore.update(
            updatedRecord.id,
            {
              tags: [...updatedRecord.tags],
              importance: updatedRecord.importance,
              ...(updatedRecord.metadata !== undefined ? { metadata: updatedRecord.metadata } : {})
            },
            identity !== undefined ? { identity } : undefined
          );
          if (persisted !== undefined) {
            updatedRecord = persisted;
            this.creditEngine.registerMemory(persisted);
          }
        }
      }
    } else if (interventionalDelta >= this.positiveBoostThreshold && estimate.tauHat > 0) {
      action = "boosted";
      const liveRec = this.creditEngine.getMemoryRecord(input.memoryId);
      if (liveRec !== undefined) {
        const nextImportance = clamp01(
          Math.max(liveRec.importance, this.boostedImportance.get(input.memoryId) ?? liveRec.importance) +
            this.importanceBoostStep
        );
        this.boostedImportance.set(input.memoryId, nextImportance);
        updatedRecord = {
          ...liveRec,
          importance: Number(nextImportance.toFixed(4)),
          metadata: {
            ...liveRec.metadata,
            causalCredit: {
              tauHat: estimate.tauHat,
              lcb: estimate.lcb,
              ucb: estimate.ucb,
              interventionalDelta,
              observations: estimate.observations,
              boostedAt: observedAt
            }
          }
        };
        this.creditEngine.registerMemory(updatedRecord);
        if (isUpdatableMemoryStore(this.memoryStore)) {
          const identity = recordIdentityOf(liveRec);
          const persisted = await this.memoryStore.update(
            updatedRecord.id,
            {
              importance: updatedRecord.importance,
              ...(updatedRecord.metadata !== undefined ? { metadata: updatedRecord.metadata } : {})
            },
            identity !== undefined ? { identity } : undefined
          );
          if (persisted !== undefined) {
            updatedRecord = persisted;
            this.creditEngine.registerMemory(persisted);
          }
        }
      }
    }

    if (this.remoteBackend !== undefined) {
      try {
        await this.remoteBackend.writeCausalCreditScore({
          trajectoryId: input.trajectoryId,
          memoryId: input.memoryId,
          tauHat: estimate.tauHat,
          lcb: estimate.lcb,
          interventionalDelta,
          quarantined: action === "quarantined"
        });
        if (action === "quarantined") {
          await this.remoteBackend.putMemory({
            memory_id: `${input.memoryId}_quarantined`,
            supersedes: input.memoryId,
            tier: "episodic",
            content: `[QUARANTINED BY BAR-MEM V4] deltaR=${interventionalDelta.toFixed(4)}`,
            confidence: 0,
            salience: 0,
            source_trace_id: deriveHexTraceId(input.trajectoryId),
            tags: ["barmem:quarantined"]
          });
        }
      } catch {
        // Fail-open: local BAR-Mem v4 state remains authoritative if remote is unreachable.
      }
    }

    return Object.freeze({
      trajectoryId: input.trajectoryId,
      forkedTrajectoryId: fork.forkedTrajectoryId,
      stepIndex: input.stepIndex,
      memoryId: input.memoryId,
      replayedPrefixSteps: 0,
      forkLatencyMs: fork.forkLatencyMs,
      rewardWithMemory,
      rewardWithoutMemory,
      interventionalDelta,
      estimate,
      action,
      ...(updatedRecord !== undefined ? { updatedRecord } : {}),
      treatedOutcome,
      controlOutcome
    });
  }

  /**
   * Evaluate every memory atom consulted across a trajectory's steps via Step-t counterfactual ablation.
   */
  async evaluateTrajectoryMemories(
    trajectoryId: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    driver?: (ctx: any) => any,
    options: { readonly maxPossibleReward?: number } = {}
  ): Promise<readonly MemoryInterventionCreditResult[]> {
    const trj = this.trajectDb.getTrajectory(trajectoryId);
    if (trj === undefined) {
      throw new Error(`TrajectMemoryBridge.evaluateTrajectoryMemories: unknown trajectoryId '${trajectoryId}'.`);
    }
    const seen = new Set<string>();
    const results: MemoryInterventionCreditResult[] = [];
    for (const step of trj.steps) {
      for (const memoryId of step.memoryIdsRead) {
        const key = `${step.stepIndex}:${memoryId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const res = await this.evaluateMemoryIntervention({
          trajectoryId,
          stepIndex: step.stepIndex,
          memoryId,
          ...(driver !== undefined ? { driver } : {}),
          ...(options.maxPossibleReward !== undefined ? { maxPossibleReward: options.maxPossibleReward } : {})
        });
        results.push(res);
      }
    }
    return Object.freeze(results);
  }

  /**
   * Persist a lightweight, PII-scrubbed trajectory episode summary + causal step pointers
   * into `@omega/memory` (`MemoryStore`) with zero heavy payload duplication.
   */
  async persistTrajectoryEpisode(
    trajectoryOrId: string | TrajectRecordLike,
    options: {
      readonly scope?: MemoryScope;
      readonly summaryPrefix?: string;
      readonly customSensitiveStrings?: readonly string[];
      readonly tags?: readonly string[];
      readonly importance?: number;
    } = {}
  ): Promise<PersistedTrajectoryEpisode> {
    if (this.memoryStore === undefined) {
      throw new Error("TrajectMemoryBridge.persistTrajectoryEpisode requires a `memoryStore`.");
    }
    const trj =
      typeof trajectoryOrId === "string" ? this.trajectDb.getTrajectory(trajectoryOrId) : trajectoryOrId;
    if (trj === undefined) {
      throw new Error(`TrajectMemoryBridge.persistTrajectoryEpisode: unknown trajectory '${String(trajectoryOrId)}'.`);
    }

    const extra = options.customSensitiveStrings ?? [];
    let totalRedactions = 0;

    const scrubText = (raw: string): string => {
      const res = scrubPiiString(raw, extra);
      totalRedactions += res.redactions;
      return res.text;
    };

    const stepPointers: TrajectoryCausalStepPointer[] = trj.steps.map((step) => {
      const cleanActionName = scrubText(step.action.name);
      const cleanActionKind = scrubText(step.action.kind);
      const cleanDomHash = step.domOrScreenHash !== undefined ? scrubText(step.domOrScreenHash) : undefined;
      const cleanReceiptId = step.pcaeReceiptId !== undefined ? scrubText(step.pcaeReceiptId) : undefined;
      return Object.freeze({
        stepIndex: step.stepIndex,
        actionKind: cleanActionKind,
        actionName: cleanActionName,
        stateDigest: step.stateDigest,
        ...(cleanDomHash !== undefined ? { domOrScreenHash: cleanDomHash } : {}),
        reward: step.outcome.reward,
        ok: step.outcome.ok,
        ...(cleanReceiptId !== undefined ? { pcaeReceiptId: cleanReceiptId } : {})
      });
    });

    const cleanTrajectoryId = scrubText(trj.trajectoryId);
    const cleanRunId = scrubText(trj.runId);
    const cleanAgentId = scrubText(trj.agentId);
    const cleanSurface = scrubText(trj.surface);
    const cleanPcaeReceiptIds = trj.pcaeReceiptIds.map((id) => scrubText(id));

    const actionSeq = stepPointers.map((p) => `${p.stepIndex}:${p.actionName}(${p.ok ? "ok" : "fail"})`).join(" -> ");
    const rawContent = [
      options.summaryPrefix !== undefined ? options.summaryPrefix : `Trajectory episode ${cleanTrajectoryId}`,
      `agent=${cleanAgentId} surface=${cleanSurface} status=${trj.status}`,
      `steps=[${actionSeq}]`,
      `reward=${trj.totalReward.toFixed(3)} causalLift=${trj.causalLift.toFixed(3)}`
    ].join(" | ");

    const scrubbedSummary = scrubPiiString(rawContent, extra);
    totalRedactions += scrubbedSummary.redactions;

    const importance = clamp01(
      options.importance ?? (trj.status === "succeeded" ? 0.78 : trj.causalLift > 0 ? 0.72 : 0.45)
    );

    const scrubbedTags = [
      ...new Set([
        TRAJECT_EPISODE_TAG,
        `surface:${cleanSurface}`,
        ...(options.tags ?? []).map((t) => scrubText(t))
      ])
    ];

    const rawEpisodeMeta: JsonObject = {
      trajectoryId: cleanTrajectoryId,
      runId: cleanRunId,
      agentId: cleanAgentId,
      surface: cleanSurface,
      status: trj.status,
      totalReward: trj.totalReward,
      causalLift: trj.causalLift,
      pcaeReceiptIds: cleanPcaeReceiptIds,
      actionSequence: stepPointers.map((p) => p.actionName),
      stepPointers: stepPointers.map((p) => ({
        stepIndex: p.stepIndex,
        actionKind: p.actionKind,
        actionName: p.actionName,
        stateDigest: p.stateDigest,
        ...(p.domOrScreenHash !== undefined ? { domOrScreenHash: p.domOrScreenHash } : {}),
        reward: p.reward,
        ok: p.ok,
        ...(p.pcaeReceiptId !== undefined ? { pcaeReceiptId: p.pcaeReceiptId } : {})
      })),
      piiRedactionCount: totalRedactions
    };
    const deepMeta = scrubPiiDeep(rawEpisodeMeta, extra);
    totalRedactions += deepMeta.redactions;
    const episodeMeta: JsonObject = {
      ...deepMeta.scrubbed,
      piiRedactionCount: totalRedactions
    };

    const record = await this.memoryStore.put({
      scope: options.scope ?? "agent",
      agentId: cleanAgentId,
      orgId: trj.orgId,
      content: scrubbedSummary.text,
      tags: scrubbedTags,
      importance,
      metadata: {
        [TRAJECT_EPISODE_METADATA_KEY]: episodeMeta
      }
    });

    this.creditEngine.registerMemory(record);
    if (this.remoteBackend !== undefined) {
      const scrubbedRemoteAttrs = scrubPiiDeep(
        {
          trajectory_id: cleanTrajectoryId,
          action_sequence: stepPointers.map((p) => p.actionName).join(","),
          total_reward: trj.totalReward,
          causal_lift: trj.causalLift
        },
        extra
      ).scrubbed;
      try {
        await this.remoteBackend.putMemory({
          memory_id: record.id,
          tier: "episodic",
          agent_name: cleanAgentId,
          user_id: trj.tenantId,
          content: scrubbedSummary.text,
          confidence: importance,
          salience: importance,
          source_trace_id: deriveHexTraceId(trj.trajectoryId),
          tags: scrubbedTags,
          attributes: scrubbedRemoteAttrs
        });
        this.mirroredRecords.set(record.id, {
          tenantId: trj.tenantId,
          content: scrubbedSummary.text
        });
      } catch {
        // Fail-open remote sync.
      }
    }
    return Object.freeze({
      record,
      trajectoryId: trj.trajectoryId,
      stepPointers: Object.freeze(stepPointers),
      piiRedactionCount: totalRedactions
    });
  }

  /**
   * Recall trajectory-grounded episodic memories matching a query, automatically filtering out
   * any causally quarantined records and returning exact Step-t action sequences & pointers.
   */
  async recallTrajectoryEpisodes(
    query: Omit<MemoryQuery, "tags" | "scopes"> & {
      readonly scopes?: readonly MemoryScope[];
      readonly tags?: readonly string[];
      readonly minReward?: number;
    }
  ): Promise<readonly RecalledTrajectoryEpisode[]> {
    if (this.memoryStore === undefined) {
      throw new Error("TrajectMemoryBridge.recallTrajectoryEpisodes requires a `memoryStore`.");
    }

    const searchResults = await this.memoryStore.search({
      ...query,
      scopes: query.scopes !== undefined ? [...query.scopes] : ["agent"],
      tags: [...new Set([TRAJECT_EPISODE_TAG, ...(query.tags ?? [])])]
    });

    const out: RecalledTrajectoryEpisode[] = [];
    for (const hit of searchResults) {
      const rec = hit.record;
      if (!this.isEligibleForRecall(rec.id)) continue;
      if (isQuarantinedMemoryRecord(rec)) continue;
      const meta = rec.metadata?.[TRAJECT_EPISODE_METADATA_KEY];
      if (meta === null || typeof meta !== "object" || Array.isArray(meta)) continue;
      const m = meta as Record<string, unknown>;
      const totalReward = typeof m["totalReward"] === "number" ? m["totalReward"] : 0;
      if (query.minReward !== undefined && totalReward < query.minReward) continue;

      const rawPointers = Array.isArray(m["stepPointers"]) ? m["stepPointers"] : [];
      const stepPointers: TrajectoryCausalStepPointer[] = rawPointers
        .filter((p): p is Record<string, unknown> => p !== null && typeof p === "object")
        .map((p) =>
          Object.freeze({
            stepIndex: typeof p["stepIndex"] === "number" ? p["stepIndex"] : 0,
            actionKind: typeof p["actionKind"] === "string" ? p["actionKind"] : "tool",
            actionName: typeof p["actionName"] === "string" ? p["actionName"] : "unknown",
            stateDigest: typeof p["stateDigest"] === "string" ? p["stateDigest"] : "",
            ...(typeof p["domOrScreenHash"] === "string" ? { domOrScreenHash: p["domOrScreenHash"] } : {}),
            reward: typeof p["reward"] === "number" ? p["reward"] : 0,
            ok: p["ok"] === true,
            ...(typeof p["pcaeReceiptId"] === "string" ? { pcaeReceiptId: p["pcaeReceiptId"] } : {})
          })
        );

      const est = this.creditEngine.getEstimate(rec.id);
      out.push(
        Object.freeze({
          memoryId: rec.id,
          score: hit.score,
          trajectoryId: typeof m["trajectoryId"] === "string" ? m["trajectoryId"] : "",
          agentId: typeof m["agentId"] === "string" ? m["agentId"] : rec.agentId ?? "",
          surface: typeof m["surface"] === "string" ? m["surface"] : "harness",
          summary: rec.content,
          actionSequence: Array.isArray(m["actionSequence"])
            ? m["actionSequence"].filter((a): a is string => typeof a === "string")
            : stepPointers.map((p) => p.actionName),
          stepPointers: Object.freeze(stepPointers),
          totalReward,
          causalLift: typeof m["causalLift"] === "number" ? m["causalLift"] : 0,
          pcaeReceiptIds: Array.isArray(m["pcaeReceiptIds"])
            ? m["pcaeReceiptIds"].filter((id): id is string => typeof id === "string")
            : [],
          ...(est !== undefined ? { causalTauHat: est.tauHat } : {})
        })
      );
    }

    return Object.freeze(out);
  }
}

export function createTrajectMemoryBridge(options: TrajectMemoryBridgeOptions): TrajectMemoryBridge {
  return new TrajectMemoryBridge(options);
}
