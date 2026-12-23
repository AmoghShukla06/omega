/**
 * Remote / distributed capability registry (`omega-remote-capability/v0`).
 *
 * The second component (after memory) to go distributed-and-shared: when a node FORGES a tool, CREATES a
 * capability via RSI, or learns a SKILL, it should be instantly available to the whole fleet — a shared
 * tool/skill/forge library, not a private one per node. `SocietyCapabilityPlane` + `SkillLibrary` already do
 * forge→publish→adopt IN-PROCESS; this applies the `remote-memory-backend` recipe to make it cross-node:
 *
 *   - `OmegaRemoteCapabilityRegistry` (CLIENT) — publish / list / get / recordAdoption over HTTP.
 *   - `createCapabilityRegistryHttpHandler(store, { token })` (SERVER) — wraps an in-process registry.
 *   - point every fleet worker at one server → one shared capability library → a tool forged on island A is
 *     adopted on island B (with inherited mastery via the fitness/adoptions counters).
 *
 * Transport-agnostic (inject `fetch`), fail-soft (a blip degrades to empty, never throws into the agent), except that a
 * publish rejects when its server is a relay that answers 502 because its upstream did not take the publish.
 * This is the reusable pattern for distributing ANY in-process component: interface → remote client + server.
 */

import { capabilityRoutePath, type CapabilityHandlerOptions, type PerTenant } from "./remote-capability-auth.js";
import { isRelayFailure, notAPublishAnswer, postCapability, RemoteCapabilityError, relayFailureAnswer } from "./remote-capability-relay.js";
import { bindToPrincipal, callerPrincipal, handlerCaller, principalPrefixRefusal } from "./remote-handler-caller.js";
import { tenantRefusalBody, tenantResolver } from "./remote-handler-tenant.js";
import { assertHandlerSettings, readHandlerOptions, readOption } from "./remote-handler-options.js";

export const OMEGA_REMOTE_CAPABILITY_PROTOCOL = "omega-remote-capability/v0" as const;

export type CapabilityKind = "tool" | "skill" | "forged" | "memory-tool";

/** One shared capability — a forged tool, a module built through self-improvement, or a learned skill. */
export interface SharedCapability {
  readonly id: string;
  readonly name: string;
  readonly kind: CapabilityKind;
  /** The artifact: tool/module source, skill manifest JSON, etc. */
  readonly payload: string;
  /** Quality/mastery in [0,1] (e.g. quality-gated fitness) — higher elites win adoption. */
  readonly fitness: number;
  /** Which node/agent authored it (provenance). */
  readonly authorNode: string;
  /** How many nodes have adopted it (the cultural-ratchet usage signal). */
  readonly adoptions: number;
}

export interface PublishCapabilityInput {
  readonly name: string;
  readonly kind: CapabilityKind;
  readonly payload: string;
  readonly fitness?: number;
  readonly authorNode?: string;
  readonly id?: string;
}

/** How a registry should store one publish, beyond its input. */
export interface PublishCapabilityOptions {
  /**
   * Put in front of the id the registry assigns when `input.id` is absent (an `id` the input gives is kept as it
   * is). `createCapabilityRegistryHttpHandler` passes the caller's `<principal>/` for a principal's publish without
   * an `id`, so the capability is stored, and answered, as `<principal>/cap-N`. `createInMemoryCapabilityRegistry`
   * honours it; a registry of your own should too, or such a capability keeps the plain id it assigns.
   */
  readonly idPrefix?: string;
}

export interface CapabilityRegistryPort {
  /**
   * Store a capability and return it as stored, with the id it is kept under. `options` is optional and new: a
   * registry that takes only `input` still conforms, and then ignores `idPrefix`.
   */
  publish(input: PublishCapabilityInput, options?: PublishCapabilityOptions): SharedCapability | Promise<SharedCapability>;
  list(kind?: CapabilityKind): SharedCapability[] | Promise<SharedCapability[]>;
  get(name: string): SharedCapability | undefined | Promise<SharedCapability | undefined>;
  recordAdoption(id: string): boolean | Promise<boolean>;
}

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const ROUTES = {
  publish: "/capability/publish",
  list: "/capability/list",
  get: "/capability/get",
  adopt: "/capability/adopt"
} as const;

/** The 403 a publish by `principal` gets, by the part of the input that refused it. */
const PRINCIPAL_REFUSALS = {
  field: () => "forbidden: authorNode must be the caller's principal",
  id: () => "forbidden: id must be a string",
  prefix: (principal: string) => principalPrefixRefusal("id", principal)
} as const;

// --------------------------------------------------------------------------- CLIENT

export interface RemoteCapabilityRegistryOptions {
  readonly baseUrl: string;
  readonly fetch?: FetchLike;
  readonly token?: string;
}

/** True when `answer` is a registry server's publish answer: an object with its own non-empty string `id`, the id it stored. */
function isStoredCapability(answer: unknown): answer is SharedCapability {
  if (typeof answer !== "object" || answer === null || !Object.hasOwn(answer, "id")) return false;
  const id = (answer as { id?: unknown }).id;
  return typeof id === "string" && id !== "";
}

/**
 * The publish the registry handler uses when its store is a stock client, a relay to another server: one that rejects
 * with the `RemoteCapabilityError` of any failure, where the client's own `publish` falls back. A 2xx answer that is not
 * a stored capability (no own non-empty string `id`, as in an older relay's fallback record) is such a failure here,
 * though the client's own `publish` resolves it.
 */
const RELAY_PUBLISH = new WeakMap<object, (input: PublishCapabilityInput) => Promise<SharedCapability>>();

export class OmegaRemoteCapabilityRegistry implements CapabilityRegistryPort {
  readonly protocol = OMEGA_REMOTE_CAPABILITY_PROTOCOL;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly headers: Record<string, string>;

  constructor(options: RemoteCapabilityRegistryOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetchImpl = sameHostFetch(options.fetch ?? (globalThis.fetch as unknown as FetchLike));
    this.headers = { "content-type": "application/json" };
    if (options.token) this.headers["authorization"] = `Bearer ${options.token}`;
    // The POST is the module's postCapability, called with this client's fields, not a member: a subclass's own
    // `post` neither clashes with it nor replaces it.
    RELAY_PUBLISH.set(this, async (input) => {
      const url = this.baseUrl + ROUTES.publish;
      const outcome = await postCapability(this.fetchImpl, ROUTES.publish, url, this.headers, input);
      if ("failed" in outcome) throw outcome.failed;
      if (!isStoredCapability(outcome.answer)) throw notAPublishAnswer(ROUTES.publish, url, outcome.status);
      return outcome.answer;
    });
  }

  private async call<T>(route: string, payload: unknown, fallback: T): Promise<T> {
    const outcome = await postCapability(this.fetchImpl, route, this.baseUrl + route, this.headers, payload);
    return "failed" in outcome ? fallback : (outcome.answer as T);
  }

  /**
   * Publish to the server, and resolve the capability as it stored it. When the publish fails (the server refused it,
   * failed or could not be reached), it resolves a fallback: the input with `id` `""`, `fitness` 0 when absent,
   * `authorNode` `"unknown"` when absent and `adoptions` 0. It throws only when the server is a relay (a registry
   * server whose store is an `OmegaRemoteCapabilityRegistry` of a further server, its upstream) that answered 502
   * because its upstream refused the publish, could not be reached or gave an answer that is not a publish answer: it
   * then rejects with a `RemoteCapabilityError`, whose `upstreamStatus` and `upstreamError` say what the upstream answered.
   */
  async publish(input: PublishCapabilityInput): Promise<SharedCapability> {
    const outcome = await postCapability(this.fetchImpl, ROUTES.publish, this.baseUrl + ROUTES.publish, this.headers, input);
    if (!("failed" in outcome)) return outcome.answer as SharedCapability;
    if (isRelayFailure(outcome.failed)) throw outcome.failed; // nothing was published: never a fallback that hides it
    return {
      id: "",
      name: input.name,
      kind: input.kind,
      payload: input.payload,
      fitness: input.fitness ?? 0,
      authorNode: input.authorNode ?? "unknown",
      adoptions: 0
    };
  }

  list(kind?: CapabilityKind): Promise<SharedCapability[]> {
    return this.call<SharedCapability[]>(ROUTES.list, { kind }, []);
  }

  async get(name: string): Promise<SharedCapability | undefined> {
    const r = await this.call<SharedCapability | null>(ROUTES.get, { name }, null);
    return r ?? undefined;
  }

  recordAdoption(id: string): Promise<boolean> {
    return this.call<boolean>(ROUTES.adopt, { id }, false);
  }
}

/**
 * How the registry handler publishes to `registry`, with `options` when it has any. A stock
 * `OmegaRemoteCapabilityRegistry` whose `publish` is not overridden makes the handler a relay: a failure at its upstream
 * rejects with a `RemoteCapabilityError`, which the handler answers 502, where the client's own `publish` would fall
 * back. The client sends no `idPrefix`, as before. Any other registry's `publish` is called as it is.
 */
function publishThrough(
  registry: CapabilityRegistryPort,
  input: PublishCapabilityInput,
  options?: PublishCapabilityOptions
): ReturnType<CapabilityRegistryPort["publish"]> {
  const publish = registry.publish;
  const relay = publish === OmegaRemoteCapabilityRegistry.prototype.publish ? RELAY_PUBLISH.get(registry) : undefined;
  if (relay !== undefined) return relay(input);
  return options === undefined ? publish.call(registry, input) : publish.call(registry, input, options);
}

// --------------------------------------------------------------------------- SERVER

export interface CapabilityHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  /** Request headers; the handler reads `authorization` when it was given a `token`. */
  readonly headers?: Readonly<Record<string, string>>;
}
export interface CapabilityHttpResponse {
  readonly status: number;
  readonly body: unknown;
}

/**
 * SERVER: wrap a capability registry so every fleet node shares it. It refuses to start without `authorize`,
 * which returns `{ tenantId }` for the caller (a `token` may be added; a `token` alone names no tenant), unless
 * `dangerouslyAllowUnauthenticated: true` is passed for local development. Pass the registry with `tenantId` (the one
 * tenant it serves), or `(tenantId) => registry` to give each tenant its own; a caller without a tenant gets 401 and
 * another tenant's caller gets 403, and the registry is not touched. A caller `authorize` admits as `{ principal }`
 * publishes only under `authorNode` = principal (an absent `authorNode` is set to it), and an `id` it
 * gives must be a string, stored as `<principal>/<id>` unless it already starts with `<principal>/`. One
 * it leaves out is assigned by the registry under the same prefix: the handler calls
 * `registry.publish(input, { idPrefix: "<principal>/" })`, and `createInMemoryCapabilityRegistry` stores
 * `<principal>/cap-N`. The publish answers the stored capability, so with that canonical id, as list and get
 * return it. Ids may contain `/` only under the caller's own prefix `<principal>/`, so use a plain id
 * without `/`: an `id` whose part before its first `/` is another principal's prefix (not empty, and each
 * `%` in it begins `%25` or `%2F`, as in `tools/csv`) gets 403, and so does any other publish that names
 * another principal; the registry is not called. Without a principal, `authorNode` and `id` are whatever
 * the caller sends, and the registry is called with the body alone.
 *
 * A relay, a handler whose store is an `OmegaRemoteCapabilityRegistry` of another server (its upstream), answers a
 * publish its upstream did not take with 502, as `createCapabilityPlaneHttpHandler` does, its `upstreamError` included:
 * `{ error: "upstream_refused", upstreamStatus, upstreamError }`, `{ error: "upstream_unreachable", upstreamError }` or
 * `{ error: "upstream_invalid_answer", upstreamStatus }` (2xx with a body that is not a publish answer: not JSON, or
 * JSON without its own non-empty string `id`, such as an older relay's fallback record). A store whose
 * `publish` rejects with a `RemoteCapabilityError` gets the same 502. A subclass of the client that overrides
 * `publish`, or a store that wraps the client, is called as it is: the client's own `publish` falls back on its
 * upstream's failure, so the handler answers as that `publish` resolves.
 */
export function createCapabilityRegistryHttpHandler(
  registryOrForTenant: PerTenant<CapabilityRegistryPort>,
  options: CapabilityHandlerOptions = {}
): (req: CapabilityHttpRequest) => Promise<CapabilityHttpResponse> {
  const settings = readHandlerOptions(options); // read once: a later change to `options` changes nothing
  assertHandlerSettings(settings, "createCapabilityRegistryHttpHandler");
  const resolve = tenantResolver(registryOrForTenant, settings, "createCapabilityRegistryHttpHandler");
  const basePath = settings.basePath as string | undefined;
  return async (req: CapabilityHttpRequest): Promise<CapabilityHttpResponse> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    // Authenticate before resolving the route, so an unauthenticated caller cannot tell which paths exist.
    const caller = await handlerCaller(req, settings);
    if (caller === undefined) {
      return { status: 401, body: { error: "unauthorized" } };
    }
    const resolved = await resolve(caller);
    if ("refused" in resolved) return { status: resolved.refused, body: tenantRefusalBody(resolved.refused) };
    const registry = resolved.target;
    const route = capabilityRoutePath(req.path, basePath);
    if (route === undefined) {
      return { status: 404, body: { error: `unknown capability route ${req.path}` } };
    }
    try {
      switch (route) {
        case ROUTES.publish: {
          const principal = callerPrincipal(caller);
          if (principal === undefined) return { status: 200, body: await publishThrough(registry, body as unknown as PublishCapabilityInput) };
          const bound = bindToPrincipal(body, "authorNode", principal, "optional");
          if ("refused" in bound) return { status: 403, body: { error: PRINCIPAL_REFUSALS[bound.refused](principal) } };
          const input = bound.record as unknown as PublishCapabilityInput;
          if (bound.idPrefix === undefined) return { status: 200, body: await publishThrough(registry, input) };
          // No id given: the registry assigns one under the principal's prefix, the canonical id it answers.
          const assigned: PublishCapabilityOptions = Object.freeze(Object.assign(Object.create(null) as object, { idPrefix: bound.idPrefix }));
          return { status: 200, body: await publishThrough(registry, input, assigned) };
        }
        case ROUTES.list:
          return { status: 200, body: await registry.list(body["kind"] as CapabilityKind | undefined) };
        case ROUTES.get:
          return { status: 200, body: (await registry.get(String(body["name"] ?? ""))) ?? null };
        case ROUTES.adopt:
          return { status: 200, body: await registry.recordAdoption(String(body["id"] ?? "")) };
        default:
          return { status: 404, body: { error: `unknown capability route ${req.path}` } };
      }
    } catch (err) {
      // A relay's upstream failed the publish: 502 with its status and error code, never a 200 that hides it.
      if (route === ROUTES.publish && err instanceof RemoteCapabilityError) return relayFailureAnswer(err);
      return { status: 500, body: { error: err instanceof Error ? err.message : "registry error" } };
    }
  };
}

/** Adapt an in-process handler to a `fetch` — for tests AND same-process mounts. */
export function capabilityHandlerToFetch(
  handler: (req: CapabilityHttpRequest) => Promise<CapabilityHttpResponse>,
  baseUrl = "http://capability.local"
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
    const res = await handler({ method: init?.method ?? "POST", path, body: parsed, ...(init?.headers !== undefined ? { headers: init.headers } : {}) });
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
  };
}

// --------------------------------------------------------------------------- in-process store (default + tests)

/** `options.idPrefix` when it is a string, read as the handlers read their options: never from `Object.prototype`. */
function assignedIdPrefix(options: PublishCapabilityOptions | undefined): string {
  if (typeof options !== "object" || options === null) return "";
  try {
    const idPrefix = readOption(options, "idPrefix");
    return typeof idPrefix === "string" ? idPrefix : "";
  } catch {
    return ""; // a Proxy that could answer from a polluted Object.prototype: no prefix
  }
}

/**
 * In-memory shared registry. On publish, the HIGHER-fitness version of a name wins (elite adoption); a
 * lower-fitness re-publish is kept but `get(name)` returns the best. Deterministic ids when injected. A publish
 * without an `id` gets `idGen(seq)`, with `options.idPrefix` in front when that is a string.
 */
export function createInMemoryCapabilityRegistry(
  idGen: (seq: number) => string = (seq) => `cap-${seq}`
): CapabilityRegistryPort & { size(): number } {
  const caps: SharedCapability[] = [];
  let seq = 0;
  return {
    publish(input: PublishCapabilityInput, options?: PublishCapabilityOptions): SharedCapability {
      seq += 1;
      const idPrefix = assignedIdPrefix(options);
      const cap: SharedCapability = {
        id: input.id ?? `${idPrefix}${idGen(seq)}`,
        name: String(input.name ?? "unnamed"),
        kind: input.kind ?? "tool",
        payload: String(input.payload ?? ""),
        fitness: Number.isFinite(input.fitness) ? Math.max(0, Math.min(1, input.fitness as number)) : 0,
        authorNode: String(input.authorNode ?? "unknown"),
        adoptions: 0
      };
      caps.push(cap);
      return cap;
    },
    list(kind?: CapabilityKind): SharedCapability[] {
      const filtered = kind ? caps.filter((c) => c.kind === kind) : [...caps];
      return filtered.sort((a, b) => b.fitness - a.fitness);
    },
    get(name: string): SharedCapability | undefined {
      return caps.filter((c) => c.name === name).sort((a, b) => b.fitness - a.fitness)[0];
    },
    recordAdoption(id: string): boolean {
      const idx = caps.findIndex((c) => c.id === id);
      if (idx === -1) return false;
      const cur = caps[idx]!;
      caps[idx] = { ...cur, adoptions: cur.adoptions + 1 };
      return true;
    },
    size(): number {
      return caps.length;
    }
  };
}
import { sameHostFetch } from "./same-host-fetch.js";
