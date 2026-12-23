/**
 * Remote / distributed memory backend (`omega-remote-memory/v0`).
 *
 * The missing piece for a genuinely SHARED distributed consciousness across a fleet. Every existing
 * `OmegaMemoryBackend` is process-local in-memory — so N nodes each get their OWN isolated plane, which is
 * not a shared mind. This bridges the gap with two halves that conform to the SAME `OmegaMemoryBackend`
 * contract, so `SharedMemoryPlane` / `LayeredMemory` work over it unchanged:
 *
 *   - `OmegaRemoteMemoryBackend` — a CLIENT that implements `OmegaMemoryBackend` by calling a central
 *     memory server over HTTP (store/retrieve/reinforce/forget/decay/stats). Point every fleet worker at
 *     one server → one shared plane → real cross-node consciousness.
 *   - `createMemoryBackendHttpHandler(backend, { token })` — the SERVER half: wraps any real backend
 *     (Bm25/Vector) and answers the client's requests. Mount it on the coordination node (or the laptop
 *     source-of-truth). It refuses to start without a caller check; a tenant named by `tenantTokens` or by
 *     `authorize` reaches only its own backend.
 *
 * Transport-agnostic (inject `fetch`), so it's testable in-process (client.fetch → handler → real backend)
 * with zero network. Fail-soft: network/parse errors degrade to empty results, never throw into the agent.
 */

import { timingSafeEqual } from "node:crypto";
import type {
  MemoryBackendHit,
  MemoryBackendItem,
  MemoryBackendStats,
  OmegaMemoryBackend
} from "./memory-backend.js";
import { checkedToken, digest, readMemoryHandlerOptions, readOption, tenantDigests, unreadableProblem } from "./remote-memory-handler-options.js";
import { MemoryReadLogEraseError } from "./stores/memory-read-log.js";
import { MemoryIdentityRequiredError } from "./stores/memory-tenant-refusals.js";
import type { MemoryRecord } from "./types.js";

/** Version identifier for the remote-memory request/response protocol. */
export const OMEGA_REMOTE_MEMORY_PROTOCOL = "omega-remote-memory/v0" as const;

type FetchLike = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** Remote client endpoint, fetch override, optional bearer token, and reported backend id. */
export interface RemoteMemoryBackendOptions {
  /** Base URL of the memory server, for example `http://coordinator:7070`. Required. */
  readonly baseUrl: string;
  /** The `fetch` implementation for every request, such as a proxy-aware fetch. Defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
  /**
   * A bearer token, sent as `Authorization: Bearer <token>` when set. A handler created with `token` or
   * `tenantTokens` answers `401` unless it matches one of them; a tenant's token reaches only that tenant's backend.
   */
  readonly token?: string;
  /**
   * Backend id reported by `stats().backend`.
   *
   * @default "remote"
   */
  readonly backendId?: string;
}

const ROUTES = {
  store: "/memory/store",
  retrieve: "/memory/retrieve",
  reinforce: "/memory/reinforce",
  forget: "/memory/forget",
  decay: "/memory/decay",
  stats: "/memory/stats"
} as const;

/** CLIENT: an OmegaMemoryBackend whose state lives on a remote memory server. */
export class OmegaRemoteMemoryBackend implements OmegaMemoryBackend {
  readonly backend: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly headers: Record<string, string>;

  constructor(options: RemoteMemoryBackendOptions) {
    this.baseUrl = (readOption(options, "baseUrl") as string).replace(/\/$/, ""); // each option as the handler reads its own (P-POLL B2)
    this.fetchImpl = sameHostFetch((readOption(options, "fetch") as FetchLike | undefined) ?? (globalThis.fetch as unknown as FetchLike));
    this.backend = (readOption(options, "backendId") as string | undefined) ?? "remote";
    this.headers = { "content-type": "application/json" }; // so a token only Object.prototype holds is never sent, nor a URL it names
    if (readOption(options, "token")) this.headers["authorization"] = `Bearer ${readOption(options, "token") as string}`;
  }

  private async call<T>(route: string, payload: unknown, fallback: T): Promise<T> {
    try {
      const res = await this.fetchImpl(this.baseUrl + route, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(payload ?? {})
      });
      if (!res.ok) return fallback;
      return (await res.json()) as T;
    } catch {
      return fallback; // fail-soft: a network blip must not crash the agent loop
    }
  }

  store(item: MemoryBackendItem): Promise<MemoryRecord> {
    return this.call<MemoryRecord>(ROUTES.store, { item }, {
      id: "",
      content: item?.content ?? "",
      createdAt: ""
    } as unknown as MemoryRecord);
  }

  retrieve(query: string, k: number): Promise<MemoryBackendHit[]> {
    return this.call<MemoryBackendHit[]>(ROUTES.retrieve, { query, k }, []);
  }

  reinforce(id: string): Promise<boolean> {
    return this.call<boolean>(ROUTES.reinforce, { id }, false);
  }

  forget(id: string): Promise<boolean> {
    return this.call<boolean>(ROUTES.forget, { id }, false);
  }

  decay(elapsedMs?: number): Promise<string[]> {
    return this.call<string[]>(ROUTES.decay, { elapsedMs }, []);
  }

  async stats(): Promise<MemoryBackendStats> {
    return this.call<MemoryBackendStats>(ROUTES.stats, {}, {
      backend: this.backend,
      size: 0,
      writes: 0,
      reinforcements: 0,
      pruned: 0
    } as unknown as MemoryBackendStats);
  }
}

/** Transport-neutral memory request carrying method, route path, optional decoded body, and headers. */
export interface MemoryHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  /** Request headers, any case. Needed for `token` and `tenantTokens`, and usually for `authorize`. */
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

/**
 * Opens the backend that holds one tenant's memory, for {@link createMemoryBackendHttpHandler}. `tenant` is the
 * caller's tenant: the `tenantTokens` key its token matched, or the `tenant` that `authorize` returned. Called once
 * per tenant, on its first admitted request; the handler keeps the result (a throw or rejection is not kept, so the
 * next request tries again). Return a different backend for each tenant: one already serving another is refused.
 */
export type MemoryBackendForTenant = (tenant: string) => OmegaMemoryBackend | Promise<OmegaMemoryBackend>;

/** Caller checks for {@link createMemoryBackendHttpHandler}. It refuses to start without one of them. */
export interface MemoryBackendHttpHandlerOptions {
  /**
   * One bearer token for every caller: require `Authorization: Bearer <token>`, compared in constant time. A
   * mismatch answers 401. With `token` alone, every caller holding it shares the one backend. Must not be empty, must
   * not start or end with whitespace, and must hold only characters an HTTP header can carry.
   */
  readonly token?: string;
  /**
   * One bearer token per tenant, as `{ [tenant]: token }`, each compared in constant time. A caller's token names
   * its tenant, and every route then runs on that tenant's backend only; any other token answers 401. With more
   * than one tenant, pass `(tenant) => backend` as the backend, so that each tenant has its own. No token may be
   * empty, start or end with whitespace, or hold a character an HTTP header cannot carry.
   */
  readonly tenantTokens?: Readonly<Record<string, string>>;
  /**
   * Decide per request, for example from a header your gateway sets. Return `true` to admit the caller, or
   * `{ tenant }` to admit it as that tenant, so that `(tenant) => backend` serves it from that tenant's backend;
   * anything else, or a throw, answers 401. Runs after the `token` or `tenantTokens` check when one is given; with
   * `tenantTokens`, a tenant other than the token's answers 401.
   */
  readonly authorize?: (req: MemoryHttpRequest) => boolean | { readonly tenant: string } | Promise<boolean | { readonly tenant: string }>;
  /**
   * Called once, on the server only, with the original error when a request fails with a `500`. The caller never sees
   * it: the answer is a fixed code from a closed map (`memory_read_log_erase_failed`, `memory_identity_required`, and
   * `internal_error` for every other error), so a host path, SQL text or record id in an error message stays here. A
   * throw from this function is ignored. Without it the error is not logged.
   */
  readonly onError?: (error: unknown) => void;
  /**
   * Answer every caller with no check at all, for local development on a machine only you can reach. Only `true`
   * opts in; it cannot be combined with `token`, `tenantTokens` or `authorize`.
   *
   * @default false
   */
  readonly dangerouslyAllowUnauthenticated?: boolean;
}

/** Transport-neutral memory response containing an HTTP status code and an unserialized body. */
export interface MemoryHttpResponse {
  readonly status: number;
  readonly body: unknown;
}

const NAME = "createMemoryBackendHttpHandler";
const NO_CHECK =
  `${NAME}: refusing to start without a caller check. Pass \`token\` (one bearer token for every caller), ` +
  "`tenantTokens` (one bearer token per tenant, with a backend per tenant) or `authorize` (your own check). " +
  "To serve without any check on a machine only you can reach, for local development, pass " +
  "`dangerouslyAllowUnauthenticated: true`.";
const KNOWN_ROUTES: ReadonlySet<string> = new Set(Object.values(ROUTES));
const unauthorized = (): MemoryHttpResponse => ({ status: 401, body: { error: "unauthorized" } });
const unknownRoute = (path: string): MemoryHttpResponse => ({ status: 404, body: { error: `unknown memory route ${path}` } });

/** `undefined`: refused. Otherwise the caller's tenant (`tenant` is absent for a caller without one). */
type CallerCheck = (req: MemoryHttpRequest) => Promise<{ readonly tenant?: string } | undefined>;
/** An admitted caller without a tenant. It has no prototype, so a `tenant` set on `Object.prototype` never names one. */
const NO_TENANT: { readonly tenant?: string } = Object.freeze(Object.create(null) as { readonly tenant?: string });

function isMemoryBackend(value: unknown): value is OmegaMemoryBackend {
  if (typeof value !== "object" || value === null) return false;
  const methods = ["store", "retrieve", "reinforce", "forget", "decay", "stats"] as const;
  return methods.every((method) => typeof (value as Record<string, unknown>)[method] === "function");
}

/** The bearer token in the request's first string `Authorization` header (any case), without surrounding whitespace. */
function bearerToken(req: MemoryHttpRequest): string | undefined {
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    if (key.toLowerCase() !== "authorization" || typeof value !== "string") continue;
    return /^Bearer\s+(.+)$/i.exec(value.trim())?.[1];
  }
  return undefined;
}

/** What `authorize` admits: no tenant for `true`, `{ tenant }` for a non-empty tenant. Anything else, or a throw, refuses. */
async function authorized(authorize: NonNullable<MemoryBackendHttpHandlerOptions["authorize"]>, req: MemoryHttpRequest): ReturnType<CallerCheck> {
  try {
    const verdict: unknown = await authorize(req);
    if (verdict === true) return NO_TENANT;
    // Never from Object.prototype; a verdict that is a Proxy, with a `tenant` there too, throws and so refuses.
    const tenant = typeof verdict === "object" && verdict !== null ? readOption(verdict, "tenant") : undefined;
    return typeof tenant === "string" && tenant.length > 0 ? { tenant } : undefined;
  } catch {
    return undefined; // a check that fails refuses the caller, and its error never reaches the caller
  }
}

/** An error whose message is written for the caller (it names only the caller's own tenant), so the 500 shows it as it is. */
class HandlerRefusal extends Error {
  /** The tenant the backend already serves ("" for callers without one). Server-side only: `onError` reads it, the reply never does. */
  readonly serving: string | undefined;
  constructor(message: string, serving?: string) {
    super(message);
    this.serving = serving;
  }
}

/**
 * The 500 body for a failed request, from a CLOSED map of known error classes to fixed codes. Any other error, a
 * driver, filesystem or `MemoryStore` error whose message may name a host path, SQL text or a record id, is
 * `internal_error`: its message never goes into the reply.
 */
function failureBody(error: unknown): { readonly error: string; readonly idCount?: number } {
  if (error instanceof HandlerRefusal) return { error: error.message };
  if (error instanceof MemoryReadLogEraseError) return { error: "memory_read_log_erase_failed", idCount: error.idCount };
  if (error instanceof MemoryIdentityRequiredError) return { error: "memory_identity_required" };
  return { error: "internal_error" };
}

/**
 * Read and check the options once, at startup (a bad combination throws), and return the per-request caller check.
 * An option that exists only on `Object.prototype` is absent, one a Proxy may answer from there refuses the start,
 * and `authorize` is called on the options object.
 */
function callerCheck(backend: OmegaMemoryBackend | MemoryBackendForTenant, options: MemoryBackendHttpHandlerOptions): { readonly admit: CallerCheck; readonly onError: MemoryBackendHttpHandlerOptions["onError"] | undefined } {
  const settings = readMemoryHandlerOptions(options);
  if (settings.unreadable !== undefined) throw new Error(`${NAME}: ${unreadableProblem(settings.unreadable)}`);
  const { tenantTokens } = settings;
  const onError = settings.onError as MemoryBackendHttpHandlerOptions["onError"] | undefined;
  const authorize = settings.authorize as MemoryBackendHttpHandlerOptions["authorize"] | undefined;
  const perTenant = typeof backend === "function";
  if (!perTenant && !isMemoryBackend(backend)) {
    throw new Error(`${NAME}: the backend must be an OmegaMemoryBackend or a function (tenant) => OmegaMemoryBackend.`);
  }
  const checked = settings.token !== undefined || tenantTokens !== undefined || authorize !== undefined;
  if (settings.dangerouslyAllowUnauthenticated === true) {
    if (checked) throw new Error(`${NAME}: dangerouslyAllowUnauthenticated cannot be combined with token, tenantTokens or authorize.`);
    if (perTenant) throw new Error(`${NAME}: an unauthenticated caller has no tenant; pass one backend, not a function.`);
    return { admit: async () => NO_TENANT, onError };
  }
  if (!checked) throw new Error(NO_CHECK);
  if (authorize !== undefined && typeof authorize !== "function") throw new Error(`${NAME}: authorize must be a function.`);
  const token = checkedToken(settings.token, NAME);
  if (token !== undefined && tenantTokens !== undefined) {
    throw new Error(`${NAME}: pass token or tenantTokens, not both: both are read from the Authorization header.`);
  }
  const tenants = tenantTokens === undefined ? undefined : tenantDigests(tenantTokens, NAME);
  if (perTenant && tenants === undefined && authorize === undefined) {
    throw new Error(`${NAME}: a backend per tenant needs tenantTokens, or an authorize that returns { tenant }, so that each caller has a tenant.`);
  }
  if (!perTenant && tenants !== undefined && tenants.length > 1) {
    throw new Error(
      `${NAME}: tenantTokens names ${tenants.length} tenants, but one backend was given, so they would share it. ` +
        "Pass (tenant) => backend to give each tenant its own."
    );
  }
  const expected = token === undefined ? undefined : digest(token);
  const admit: CallerCheck = async (req) => {
    const presented = bearerToken(req);
    const given = presented === undefined ? undefined : digest(presented);
    if (expected !== undefined && (given === undefined || !timingSafeEqual(given, expected))) return undefined;
    let tenant: string | undefined;
    if (tenants !== undefined) {
      if (given === undefined) return undefined;
      // Compare with every tenant's token, without stopping at a match, so the time taken names no tenant.
      for (const [name, secret] of tenants) if (timingSafeEqual(given, secret) && tenant === undefined) tenant = name;
      if (tenant === undefined) return undefined;
    }
    if (authorize !== undefined) {
      const verdict = await authorized(authorize, req);
      // With tenantTokens the token names the tenant; an authorize that names another refuses the caller.
      if (verdict === undefined || (tenant !== undefined && ownField(verdict, "tenant") !== undefined && ownField(verdict, "tenant") !== tenant)) return undefined;
      tenant ??= ownField(verdict, "tenant");
    }
    if (perTenant && tenant === undefined) return undefined; // a backend per tenant serves no caller without one
    return tenant === undefined ? NO_TENANT : { tenant };
  };
  return { admit, onError };
}

/** The backend for a caller: the one backend, or its tenant's own (opened once, kept). It serves that caller's tenant only. */
function backendResolver(backend: OmegaMemoryBackend | MemoryBackendForTenant): (tenant: string | undefined) => Promise<OmegaMemoryBackend> {
  // Each backend's first caller claims it: a tenant, or "" for callers without one (no tenant id is empty). A backend
  // already serving someone else is refused, and a refused per-tenant backend is not kept.
  const owners = new WeakMap<OmegaMemoryBackend, string>();
  const claim = (key: string, target: OmegaMemoryBackend): OmegaMemoryBackend => {
    const owner = owners.get(target) ?? key;
    if (owner !== key) {
      // Name only the caller's own tenant: this message is the answer the caller gets.
      const caller = key === "" ? "callers without a tenant" : `tenant "${key}"`;
      // The tenant being served goes to onError on the error's `serving`, never into this message.
      throw new HandlerRefusal(`${NAME}: the backend for ${caller} already serves a different tenant. Give each tenant its own backend.`, owner);
    }
    owners.set(target, key);
    return target;
  };
  if (typeof backend !== "function") return async (tenant) => claim(tenant ?? "", backend);
  const opened = new Map<string, Promise<OmegaMemoryBackend>>();
  return (tenant) => {
    const key = tenant ?? ""; // a per-tenant handler's callers always have one: the caller check refuses the rest
    let pending = opened.get(key);
    if (pending === undefined) {
      const opening = Promise.resolve()
        .then(() => backend(key))
        .then((resolved) => {
          if (!isMemoryBackend(resolved)) throw new HandlerRefusal(`${NAME}: the backend for a tenant is not an OmegaMemoryBackend.`);
          return claim(key, resolved);
        });
      opened.set(key, opening);
      opening.catch(() => {
        if (opened.get(key) === opening) opened.delete(key);
      });
      pending = opening;
    }
    return pending;
  };
}

/**
 * SERVER: turn an `OmegaMemoryBackend`, or one backend per tenant, into an HTTP handler that answers the remote
 * client. Mount the returned function in your HTTP server (or call it directly in tests) and pass the request's
 * headers in `req.headers`. Routes mirror {@link ROUTES}.
 *
 * It refuses to start (throws) without `token`, `tenantTokens` or `authorize`, unless
 * `dangerouslyAllowUnauthenticated: true` is passed for local development. A refused caller gets 401 before any
 * backend is touched. A caller's tenant comes only from its `tenantTokens` token or from what `authorize` returns, and
 * every route runs on that tenant's backend only; the handler never serves two tenants from one backend.
 */
export function createMemoryBackendHttpHandler(
  backend: OmegaMemoryBackend | MemoryBackendForTenant,
  options: MemoryBackendHttpHandlerOptions = {}
): (req: MemoryHttpRequest) => Promise<MemoryHttpResponse> {
  const { admit, onError } = callerCheck(backend, options);
  const backendFor = backendResolver(backend);
  return async (req: MemoryHttpRequest): Promise<MemoryHttpResponse> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const caller = await admit(req);
      if (caller === undefined) return unauthorized();
      if (!KNOWN_ROUTES.has(req.path)) return unknownRoute(req.path);
      const target = await backendFor(ownField(caller, "tenant"));
      switch (req.path) {
        case ROUTES.store:
          return { status: 200, body: await target.store(body["item"] as MemoryBackendItem) };
        case ROUTES.retrieve:
          return {
            status: 200,
            body: await target.retrieve(String(body["query"] ?? ""), Number(body["k"] ?? 5))
          };
        case ROUTES.reinforce:
          return { status: 200, body: await target.reinforce(String(body["id"] ?? "")) };
        case ROUTES.forget:
          return { status: 200, body: await target.forget(String(body["id"] ?? "")) };
        case ROUTES.decay: {
          const e = body["elapsedMs"];
          return { status: 200, body: await target.decay(typeof e === "number" ? e : undefined) };
        }
        case ROUTES.stats:
          return { status: 200, body: await target.stats() };
        default:
          return unknownRoute(req.path);
      }
    } catch (err) {
      if (typeof onError === "function") {
        try { onError(err); } catch { /* a log sink that fails never changes the reply */ }
      }
      return { status: 500, body: failureBody(err) };
    }
  };
}

/** Adapt an in-process handler to a `fetch`-shaped function — used by tests AND by an in-VPC same-process mount. */
export function memoryHandlerToFetch(
  handler: (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>,
  baseUrl = "http://memory.local"
): FetchLike {
  const base = baseUrl.replace(/\/$/, "");
  return async (url, init) => {
    const path = url.startsWith(base) ? url.slice(base.length) : url;
    let parsed: unknown = {};
    try {
      parsed = init?.body ? JSON.parse(init.body) : {};
    } catch {
      parsed = {};
    }
    const res = await handler({
      method: init?.method ?? "POST",
      path,
      body: parsed,
      ...(init?.headers !== undefined ? { headers: init.headers } : {})
    });
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => res.body,
      text: async () => JSON.stringify(res.body)
    };
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./internal/own-fields.js";
import { sameHostFetch } from "./same-host-fetch.js";
