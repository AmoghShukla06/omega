/**
 * Remote / distributed model pool (`omega-remote-model-pool/v0`).
 *
 * Third component made distributed-and-shared (after memory + capabilities). `EvolutionaryModelPool` is
 * per-process — so each fleet node would evolve its own model fitness in isolation. This shares ONE pool:
 * every node's `recordOutcome` updates the central fitness, and every `select`/`rankings` reads the
 * COLLECTIVE evolution — the whole fleet learns which models win, together. Same remote-X recipe:
 * `OmegaRemoteModelPool` (client) + `createModelPoolHttpHandler(pool, { token })` (server wrapping a real pool).
 *
 * Fail-soft (a blip falls back to a random/empty answer, never throws), transport-agnostic (inject fetch).
 */

import type { EvolutionaryModelPool, ModelFitness } from "./model-evolution.js";
import { handlerCaller } from "./remote-handler-caller.js";
import type { PerTenant } from "./remote-capability-auth.js";
import { tenantRefusalBody, tenantResolver } from "./remote-handler-tenant.js";
import { assertHandlerSettings, readHandlerOptions } from "./remote-handler-options.js";
import type { RemoteHttpHandlerOptions, RemoteHttpHeaders } from "./remote-http-auth.js";

export const OMEGA_REMOTE_MODEL_POOL_PROTOCOL = "omega-remote-model-pool/v0" as const;

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const ROUTES = { select: "/model/select", record: "/model/record", rankings: "/model/rankings", models: "/model/list" } as const;

export interface ModelPoolClientLike {
  select(): Promise<string | undefined>;
  recordOutcome(id: string, score: number): Promise<void>;
  rankings(): Promise<ModelFitness[]>;
  /** The full model roster (ids) currently in the shared pool — so you can SEE every model. */
  models(): Promise<string[]>;
}

export interface RemoteModelPoolOptions {
  readonly baseUrl: string;
  readonly fetch?: FetchLike;
  readonly token?: string;
}

export class OmegaRemoteModelPool implements ModelPoolClientLike {
  readonly protocol = OMEGA_REMOTE_MODEL_POOL_PROTOCOL;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly headers: Record<string, string>;

  constructor(options: RemoteModelPoolOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetchImpl = sameHostFetch(options.fetch ?? (globalThis.fetch as unknown as FetchLike));
    this.headers = { "content-type": "application/json" };
    if (options.token) this.headers["authorization"] = `Bearer ${options.token}`;
  }

  private async call<T>(route: string, payload: unknown, fallback: T): Promise<T> {
    try {
      const res = await this.fetchImpl(this.baseUrl + route, {
        method: "POST", headers: this.headers, body: JSON.stringify(payload ?? {})
      });
      if (!res.ok) return fallback;
      return (await res.json()) as T;
    } catch {
      return fallback;
    }
  }

  async select(): Promise<string | undefined> {
    const r = await this.call<{ id: string | null }>(ROUTES.select, {}, { id: null });
    return r.id ?? undefined;
  }

  async recordOutcome(id: string, score: number): Promise<void> {
    await this.call<unknown>(ROUTES.record, { id, score }, null);
  }

  rankings(): Promise<ModelFitness[]> {
    return this.call<ModelFitness[]>(ROUTES.rankings, {}, []);
  }

  /** See every model in the shared pool (derived from rankings). */
  async models(): Promise<string[]> {
    const r = await this.call<string[]>(ROUTES.models, {}, []);
    return r;
  }
}

export interface ModelPoolHttpRequest { readonly method: string; readonly path: string; readonly body?: unknown; readonly headers?: RemoteHttpHeaders; }
export interface ModelPoolHttpResponse { readonly status: number; readonly body: unknown; }

/**
 * SERVER: wrap a real EvolutionaryModelPool so the fleet shares one evolving pool per tenant. It refuses to
 * start without `authorize`, which returns `{ tenantId }` for the caller (a `token` may be added; a `token` alone
 * names no tenant), unless `dangerouslyAllowUnauthenticated: true` is passed for local development. Pass the pool
 * with `tenantId` (the one tenant it serves), or `(tenantId) => pool` to give each tenant its own; a caller without a
 * tenant gets 401 and another tenant's caller gets 403, and the pool is not touched.
 */
export function createModelPoolHttpHandler(
  poolOrForTenant: PerTenant<Pick<EvolutionaryModelPool, "select" | "recordOutcome" | "rankings">>,
  options: RemoteHttpHandlerOptions = {}
): (req: ModelPoolHttpRequest) => Promise<ModelPoolHttpResponse> {
  const settings = readHandlerOptions(options); // read once: a later change to `options` changes nothing
  assertHandlerSettings(settings, "createModelPoolHttpHandler");
  const resolve = tenantResolver(poolOrForTenant, settings, "createModelPoolHttpHandler");
  return async (req: ModelPoolHttpRequest): Promise<ModelPoolHttpResponse> => {
    const caller = await handlerCaller(req, settings);
    if (caller === undefined) {
      return { status: 401, body: { error: "unauthorized: missing or invalid bearer token" } };
    }
    const resolved = await resolve(caller);
    if ("refused" in resolved) return { status: resolved.refused, body: tenantRefusalBody(resolved.refused) };
    const pool = resolved.target;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      switch (req.path) {
        case ROUTES.select:
          return { status: 200, body: { id: pool.select() ?? null } };
        case ROUTES.record:
          pool.recordOutcome(String(body["id"] ?? ""), Number(body["score"] ?? 0));
          return { status: 200, body: { ok: true } };
        case ROUTES.rankings:
          return { status: 200, body: pool.rankings() };
        case ROUTES.models:
          return { status: 200, body: pool.rankings().map((r) => r.id) };
        default:
          return { status: 404, body: { error: `unknown model-pool route ${req.path}` } };
      }
    } catch (err) {
      return { status: 500, body: { error: err instanceof Error ? err.message : "model-pool error" } };
    }
  };
}

export function modelPoolHandlerToFetch(
  handler: (req: ModelPoolHttpRequest) => Promise<ModelPoolHttpResponse>,
  baseUrl = "http://models.local"
): FetchLike {
  const base = baseUrl.replace(/\/$/, "");
  return async (url, init) => {
    const path = url.startsWith(base) ? url.slice(base.length) : url;
    let parsed: unknown = {};
    try { parsed = init?.body ? JSON.parse(init.body) : {}; } catch { parsed = {}; }
    const res = await handler({ method: init?.method ?? "POST", path, body: parsed, ...(init?.headers ? { headers: init.headers } : {}) });
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
  };
}
import { sameHostFetch } from "./same-host-fetch.js";
