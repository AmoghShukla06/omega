/**
 * @module trajectdb-client
 *
 * Zero-dependency TypeScript client for the real `future-agi/trajectdb` v1.12.0 Rust database.
 *
 * Implements the full `TrajectDB v1.12.0` HTTP/JSON protocol with persistent HTTP/1.1 Keep-Alive,
 * optional custom CA & mTLS certificates, `Authorization: Bearer <apiKey>`, `Idempotency-Key`,
 * and `Retry-After` exponential backoff + jitter on `429/502/503/504`:
 * - Native Spans (`POST /api/v1/spans`, `/api/v1/spans/batch`) & OTLP/JSON (`POST /v1/traces`)
 * - Computer-Use Action Capture (`POST /api/v1/computer-use`)
 * - `TRAJECTORY` SQL / ATQL & `SEARCH_TEXT` & `ANALYZE CACHE` (`POST /api/v1/query`)
 * - Hybrid BM25 + HNSW Search (`POST /api/v1/search/hybrid`)
 * - Bi-Temporal Cognitive Agent Memory (`POST /api/v1/memories`, `/api/v1/memories/recall`)
 * - Mutable Eval Scores Overlay (`POST /api/v1/scores`) & RLVR Signals (`POST /api/v1/rl/signals`)
 * - Real-Time KV-Cache Cliff & Agent-Loop Analytics (`GET /api/v1/analytics/{kv-cache,agent-loops}`)
 * - MCP JSON-RPC (`POST /mcp`) & Admin Flush (`POST /api/v1/admin/flush`)
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { URL } from "node:url";

export interface TrajectClientOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly backoffBaseMs?: number;
  readonly caCertPath?: string;
  readonly clientCertPath?: string;
  readonly clientKeyPath?: string;
  readonly rejectUnauthorized?: boolean;
}

export interface TrajectSpanPayload {
  readonly trace_id: string;
  readonly span_id?: string;
  readonly parent_span_id?: string;
  readonly user_id?: string;
  readonly conversation_id?: string;
  readonly session_id?: string;
  readonly agent_name?: string;
  readonly embodiment_id?: string;
  readonly name: string;
  readonly kind?: string;
  readonly model?: string;
  readonly tool_name?: string;
  readonly start_ns?: number;
  readonly end_ns?: number;
  readonly status?: "OK" | "ERROR" | "UNSET";
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cost_usd?: number;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export interface TrajectQueryResponse {
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly row_count: number;
  readonly elapsed_ms?: number;
  readonly [key: string]: unknown;
}

export interface TrajectHybridSearchHit {
  readonly trace_id: string;
  readonly span_id: string;
  readonly rrf_score: number;
  readonly bm25_rank?: number;
  readonly vector_rank?: number;
  readonly preview: string;
}

export interface TrajectMemoryPayload {
  readonly memory_id?: string;
  readonly tier?: "working" | "episodic" | "semantic" | "procedural";
  readonly agent_name?: string;
  readonly user_id?: string;
  readonly conversation_id?: string;
  readonly content: string;
  readonly confidence?: number;
  readonly salience?: number;
  readonly valid_from_ns?: number;
  readonly valid_until_ns?: number;
  readonly supersedes?: string;
  readonly source_trace_id?: string;
  readonly source_span_id?: string;
  readonly tags?: readonly string[];
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface TrajectMemoryRecallHit {
  readonly relevance: number;
  readonly memory: Record<string, unknown>;
}

export interface TrajectScorePayload {
  readonly trace_id: string;
  readonly span_id?: string;
  readonly name: string;
  readonly value?: number;
  readonly string_value?: string;
  readonly comment?: string;
  readonly annotator?: string;
  readonly experiment_id?: string;
  readonly [key: string]: unknown;
}

export interface TrajectRlSignalPayload {
  readonly trace_id: string;
  readonly span_id?: string;
  readonly signal_id?: string;
  readonly reward?: number;
  readonly advantage?: number;
  readonly outcome?: string;
  readonly [key: string]: unknown;
}

export interface TrajectComputerActionPayload {
  readonly trace_id: string;
  readonly span_id?: string;
  readonly action_type: string;
  readonly target?: string;
  readonly x?: number;
  readonly y?: number;
  readonly text?: string;
  readonly screen_hash?: string;
  readonly [key: string]: unknown;
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/** Generate a 32-char lowercase hex W3C TraceId compatible with `future-agi/trajectdb`. */
export function newTrajectTraceId(): string {
  return crypto.randomBytes(16).toString("hex");
}

/** Generate a 16-char lowercase hex W3C SpanId compatible with `future-agi/trajectdb`. */
export function newTrajectSpanId(): string {
  return crypto.randomBytes(8).toString("hex");
}

/** Deterministically derive a 32-char hex TraceId from an arbitrary Omega trajectoryId or runId. */
export function deriveTrajectTraceId(id: string): string {
  if (/^[0-9a-f]{32}$/i.test(id)) return id.toLowerCase();
  return crypto.createHash("sha256").update(id, "utf8").digest("hex").slice(0, 32);
}

/** Deterministically derive a 16-char hex SpanId from `(trajectoryId, stepIndex)`. */
export function deriveTrajectSpanId(trajectoryId: string, stepIndex: number): string {
  return crypto
    .createHash("sha256")
    .update(`${trajectoryId}:${stepIndex}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

const MAX_QUERY_BYTES = 64 * 1024;
const ALLOWED_READONLY_QUERY_START_RE = /^(?:SELECT|TRAJECTORY)\b/i;
const FORBIDDEN_SQL_MUTATION_RE =
  /\b(?:DELETE|DROP|ALTER|TRUNCATE|INSERT|UPDATE|REPLACE|MERGE|CREATE|GRANT|REVOKE|COPY|VACUUM|ATTACH|DETACH|EXEC|EXECUTE)\b/i;

/** Strip single/double-quoted string literals and SQL comments so keyword checks inspect only SQL syntax. */
function stripSqlStringsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1] : "";
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (sql[i] === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (sql[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        i += 1;
      }
      out += " '' ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Fail-closed read-only SQL/ATQL guard for `TrajectClient.query()`.
 * Allows ONLY single-statement `SELECT` or `TRAJECTORY` queries; rejects NUL bytes,
 * oversized payloads, multi-statement `;`, and all DML/DDL keywords (`DELETE`/`DROP`/`ALTER`/`TRUNCATE`/`INSERT`/`UPDATE`).
 */
export function assertReadOnlyTrajectQuery(sql: string): void {
  if (typeof sql !== "string") {
    throw new TypeError("TrajectClient.query: query must be a string.");
  }
  if (sql.includes("\0")) {
    throw new Error("TrajectClient.query: NUL bytes are forbidden in queries.");
  }
  if (Buffer.byteLength(sql, "utf8") > MAX_QUERY_BYTES) {
    throw new RangeError(`TrajectClient.query: query exceeds maximum size (${MAX_QUERY_BYTES} bytes).`);
  }
  const stripped = stripSqlStringsAndComments(sql).trim();
  if (stripped.length === 0) {
    throw new Error("TrajectClient.query: empty query is forbidden.");
  }
  if (stripped.includes(";")) {
    throw new Error("TrajectClient.query: multi-statement / semicolon queries are forbidden in read-only mode.");
  }
  if (!ALLOWED_READONLY_QUERY_START_RE.test(stripped)) {
    throw new Error("TrajectClient.query: only read-only SELECT and TRAJECTORY statements are permitted.");
  }
  if (FORBIDDEN_SQL_MUTATION_RE.test(stripped)) {
    throw new Error("TrajectClient.query: mutating DDL/DML statements are forbidden in read-only mode.");
  }
}

export class TrajectHttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly path: string;

  constructor(status: number, body: string, path: string) {
    super(`TrajectDB HTTP ${status} on ${path}: ${body}`);
    this.status = status;
    this.body = body;
    this.path = path;
    this.name = "TrajectHttpError";
  }
}

export class TrajectClient {
  readonly baseUrl: string;
  private readonly url: URL;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly httpAgent: http.Agent | undefined;
  private readonly httpsAgent: https.Agent | undefined;
  private closed = false;
  private readonly activeRetryTimers = new Set<{ timer: ReturnType<typeof setTimeout>; cancel: () => void }>();

  constructor(opts: TrajectClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
    this.url = new URL(this.baseUrl);
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.maxRetries = Math.max(0, opts.maxRetries ?? 2);
    this.backoffBaseMs = Math.max(20, opts.backoffBaseMs ?? 150);

    if (this.url.protocol === "https:") {
      this.httpsAgent = new https.Agent({
        keepAlive: true,
        maxSockets: 16,
        ...(opts.caCertPath !== undefined ? { ca: fs.readFileSync(opts.caCertPath) } : {}),
        ...(opts.clientCertPath !== undefined ? { cert: fs.readFileSync(opts.clientCertPath) } : {}),
        ...(opts.clientKeyPath !== undefined ? { key: fs.readFileSync(opts.clientKeyPath) } : {}),
        rejectUnauthorized: opts.rejectUnauthorized ?? true
      });
      this.httpAgent = undefined;
    } else {
      this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
      this.httpsAgent = undefined;
    }
  }

  close(): void {
    this.closed = true;
    for (const pending of this.activeRetryTimers) {
      clearTimeout(pending.timer);
      pending.cancel();
    }
    this.activeRetryTimers.clear();
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
  }

  private sleepRetry(delayMs: number, background: boolean): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("TrajectClient closed"));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        cancel: () => reject(new Error("TrajectClient closed"))
      };
      entry.timer = setTimeout(() => {
        this.activeRetryTimers.delete(entry);
        resolve();
      }, delayMs);
      if (background) entry.timer.unref();
      this.activeRetryTimers.add(entry);
    });
  }

  private async requestRaw(
    method: string,
    path: string,
    body?: Buffer | string | object,
    background = false
  ): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly data: Buffer }> {
    const payload =
      body === undefined
        ? undefined
        : Buffer.isBuffer(body)
          ? body
          : typeof body === "string"
            ? Buffer.from(body, "utf8")
            : Buffer.from(JSON.stringify(body), "utf8");

    const idempotencyKey = method === "POST" ? crypto.randomUUID() : undefined;
    const basePath = this.url.pathname.replace(/\/$/, "");
    const targetPath = `${basePath}${path}`;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this.closed) {
        throw new Error("TrajectClient closed");
      }
      try {
        const res = await new Promise<{
          status: number;
          headers: http.IncomingHttpHeaders;
          data: Buffer;
        }>((resolve, reject) => {
          const headers: Record<string, string | number> = {
            Connection: "keep-alive"
          };
          if (payload !== undefined) {
            headers["Content-Type"] = "application/json";
            headers["Content-Length"] = payload.length;
          }
          if (this.apiKey !== undefined && this.apiKey.length > 0) {
            headers["Authorization"] = `Bearer ${this.apiKey}`;
          }
          if (idempotencyKey !== undefined) {
            headers["Idempotency-Key"] = idempotencyKey;
          }
          const reqOpts: https.RequestOptions = {
            protocol: this.url.protocol,
            hostname: this.url.hostname,
            port: this.url.port || (this.url.protocol === "https:" ? 443 : 80),
            path: targetPath,
            method,
            headers,
            timeout: this.timeoutMs,
            agent: this.url.protocol === "https:" ? this.httpsAgent : this.httpAgent
          };
          const transport = this.url.protocol === "https:" ? https : http;
          let activeSocket: import("node:net").Socket | undefined;
          const req = transport.request(reqOpts, (resp) => {
            const chunks: Buffer[] = [];
            resp.on("data", (c: Buffer) => chunks.push(c));
            resp.on("end", () => {
              // Unref only after the response completes so idle keep-alive sockets never pin process exit,
              // while in-flight awaited requests (such as putScores in one-shot scripts) stay ref-ed.
              activeSocket?.unref();
              resolve({
                status: resp.statusCode ?? 500,
                headers: resp.headers,
                data: Buffer.concat(chunks)
              });
            });
          });
          // Only the TrajectDB background exporter's batches let the process exit under them (the
          // beforeExit deadline flush bounds them); an awaited call keeps its socket ref-ed until it settles.
          req.on("socket", (socket) => {
            activeSocket = socket;
            if (background) socket.unref();
            else socket.ref();
          });
          // Only the TrajectDB background exporter's batches let the process exit under them; an awaited call keeps it alive.
          if (background) req.on("socket", (socket) => socket.unref());
          req.on("timeout", () => req.destroy(new Error("TrajectDB request timeout")));
          req.on("error", (err) => {
            activeSocket?.unref();
            reject(err);
          });
          if (payload !== undefined) req.write(payload);
          req.end();
        });

        if (RETRYABLE_STATUS.has(res.status) && attempt < this.maxRetries) {
          const retryAfter = Number(res.headers["retry-after"]);
          const delayMs =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter * 1000, 10_000)
              : Math.min(10_000, this.backoffBaseMs * 2 ** attempt) * (0.5 + Math.random() * 0.5);
          await this.sleepRetry(delayMs, background);
          continue;
        }
        if (res.status >= 400) {
          throw new TrajectHttpError(res.status, res.data.toString("utf8"), path);
        }
        return res;
      } catch (err) {
        if (this.closed || err instanceof TrajectHttpError || attempt >= this.maxRetries) {
          throw err;
        }
        const delayMs = Math.min(10_000, this.backoffBaseMs * 2 ** attempt) * (0.5 + Math.random() * 0.5);
        await this.sleepRetry(delayMs, background);
      }
    }
    throw new Error("TrajectDB request retries exhausted");
  }

  private parseJson<T>(data: Buffer): T {
    const txt = data.toString("utf8").trim();
    if (txt.length === 0) return {} as T;
    return JSON.parse(txt) as T;
  }

  async health(): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("GET", "/health");
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async stats(): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("GET", "/api/v1/stats");
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async capabilities(): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("GET", "/api/v1/system/capabilities");
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async ingestSpan(span: TrajectSpanPayload): Promise<Record<string, unknown>> {
    const nowNs = Date.now() * 1_000_000;
    const enriched: TrajectSpanPayload = {
      span_id: newTrajectSpanId(),
      start_ns: nowNs,
      end_ns: nowNs,
      status: "OK",
      ...span
    };
    const r = await this.requestRaw("POST", "/api/v1/spans", enriched);
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async ingestSpans(spans: readonly TrajectSpanPayload[]): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("POST", "/api/v1/spans/batch", { spans }, isTrajectBackgroundBatch(spans));
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async ingestOtlpJson(otlp: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("POST", "/v1/traces", otlp);
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async logComputerAction(action: TrajectComputerActionPayload): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("POST", "/api/v1/computer-use", action);
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  /** Execute read-only SQL (`SELECT`) or ATQL (`TRAJECTORY`) against `TrajectDB`. */
  async query(sql: string): Promise<TrajectQueryResponse> {
    assertReadOnlyTrajectQuery(sql);
    const r = await this.requestRaw("POST", "/api/v1/query", { query: sql });
    return this.parseJson<TrajectQueryResponse>(r.data);
  }

  /** Hybrid BM25 + HNSW RRF search across indexed agent spans & traces. */
  async searchHybrid(query: string, limit = 10): Promise<readonly TrajectHybridSearchHit[]> {
    const r = await this.requestRaw("POST", "/api/v1/search/hybrid", { query, limit });
    return this.parseJson<TrajectHybridSearchHit[]>(r.data);
  }

  /** Query real-time LLM KV-cache cliff & prompt-prefix deduplication analytics. */
  async analyticsKvCache(): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("GET", "/api/v1/analytics/kv-cache");
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  /** Query real-time agent loop detection analytics. */
  async analyticsAgentLoops(): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("GET", "/api/v1/analytics/agent-loops");
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  /** Store or supersede a bi-temporal cognitive memory atom in `TrajectDB`. */
  async putMemory(memory: TrajectMemoryPayload): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("POST", "/api/v1/memories", memory);
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  /** Bi-temporal cognitive memory recall (`POST /api/v1/memories/recall`), strictly scoped to a tenant `user_id`. */
  async recallMemories(params: {
    readonly query: string;
    readonly user_id: string;
    readonly as_of_ns?: number;
    readonly limit?: number;
  }): Promise<readonly TrajectMemoryRecallHit[]> {
    if (typeof params.user_id !== "string" || params.user_id.trim().length === 0) {
      throw new Error("TrajectClient.recallMemories requires a non-empty 'user_id' tenant scope (fail-closed).");
    }
    const r = await this.requestRaw("POST", "/api/v1/memories/recall", {
      ...params,
      user_id: params.user_id.trim()
    });
    return this.parseJson<TrajectMemoryRecallHit[]>(r.data);
  }

  /**
   * Explicit GDPR Art. 17 memory erasure & recall verification against `TrajectDB`.
   * Overwrites the target `memory_id` with empty, expired, zero-salience content, flushes,
   * and verifies via tenant-scoped recall that 0 residual hits remain.
   */
  async eraseMemory(params: {
    readonly memoryId: string;
    readonly userId: string;
    readonly verifyQuery?: string;
  }): Promise<{
    readonly erased: boolean;
    readonly verified: boolean;
    readonly residualHits?: number;
    readonly detail?: string;
  }> {
    if (typeof params.memoryId !== "string" || params.memoryId.trim().length === 0) {
      return { erased: false, verified: false, detail: "missing memoryId" };
    }
    if (typeof params.userId !== "string" || params.userId.trim().length === 0) {
      return { erased: false, verified: false, detail: "missing userId tenant scope" };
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
        await this.flush();
      } catch {
        // Non-fatal if admin flush is restricted; recall verification below is authoritative.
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
          if (
            hitId === memoryId ||
            (params.verifyQuery !== undefined && params.verifyQuery.length > 0 && hitContent.includes(params.verifyQuery))
          ) {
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

  /** Write mutable eval / BAR-Mem v4 / causal-lift score overlays (`POST /api/v1/scores`). */
  async putScores(scores: TrajectScorePayload | readonly TrajectScorePayload[]): Promise<{ readonly upserted: number }> {
    const payload = Array.isArray(scores) ? { scores } : scores;
    const r = await this.requestRaw("POST", "/api/v1/scores", payload, isTrajectBackgroundBatch(scores));
    return this.parseJson<{ readonly upserted: number }>(r.data);
  }

  /** Record an RLVR reward/advantage training signal (`POST /api/v1/rl/signals`). */
  async putRlSignal(signal: TrajectRlSignalPayload): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("POST", "/api/v1/rl/signals", signal);
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async mineDpoPairs(minMargin = 0.2): Promise<readonly Record<string, unknown>[]> {
    const r = await this.requestRaw("POST", "/api/v1/rl/mine/dpo", { min_margin: minMargin });
    return this.parseJson<Record<string, unknown>[]>(r.data);
  }

  async mineGrpoGroups(minStd = 0.01): Promise<readonly Record<string, unknown>[]> {
    const r = await this.requestRaw("POST", "/api/v1/rl/mine/grpo", { min_std: minStd });
    return this.parseJson<Record<string, unknown>[]>(r.data);
  }

  async flush(): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("POST", "/api/v1/admin/flush", {});
    return this.parseJson<Record<string, unknown>>(r.data);
  }

  async mcpCall(toolName: string, args: Readonly<Record<string, unknown>> = {}): Promise<Record<string, unknown>> {
    const r = await this.requestRaw("POST", "/mcp", {
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: { name: toolName, arguments: args }
    });
    return this.parseJson<Record<string, unknown>>(r.data);
  }
}

// Marker the TrajectDB background exporter sets (non-enumerable, so JSON never sees it) on the batch arrays it
// hands to `ingestSpans` / `putScores`: only those requests unref their socket and retry timer.
const TRAJECT_BACKGROUND_BATCH = Symbol.for("omega.trajectdb.backgroundBatch");

function isTrajectBackgroundBatch(value: unknown): boolean {
  return Array.isArray(value) && Object.hasOwn(value, TRAJECT_BACKGROUND_BATCH);
}

/** Resolve `OMEGA_TRAJECTDB_URL` / `TRAJECTDB_URL` from environment if configured. */
export function resolveTrajectServerUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env["OMEGA_TRAJECTDB_URL"]?.trim() || env["TRAJECTDB_URL"]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

/** Create a `TrajectClient` when `OMEGA_TRAJECTDB_URL` or `TRAJECTDB_URL` is configured, else `undefined`. */
export function createTrajectClientFromEnv(env: NodeJS.ProcessEnv = process.env): TrajectClient | undefined {
  const baseUrl = resolveTrajectServerUrl(env);
  if (baseUrl === undefined) return undefined;
  const apiKey = env["OMEGA_TRAJECTDB_API_KEY"]?.trim() || env["TRAJECTDB_API_KEY"]?.trim();
  return new TrajectClient({
    baseUrl,
    ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {})
  });
}
