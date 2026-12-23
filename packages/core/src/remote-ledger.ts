/**
 * Remote / distributed self-improvement ledger (`omega-remote-ledger/v0`).
 *
 * Fourth (and final mapped) component made distributed-and-shared. `SelfImprovementLedger` is per-process;
 * this gives the fleet ONE shared improvement-awareness: every node records its improvements to the central
 * ledger, and any node reads the fleet-wide summary + "what to improve next". Same remote-X recipe:
 * `OmegaRemoteLedger` (client) + `createLedgerHttpHandler(ledger, { token })` (server). Fail-soft.
 */

import type {
  ComponentSummary,
  ImprovementInput,
  ImprovementTarget,
  SelfImprovementLedger
} from "./self-improvement-ledger.js";
import { handlerCaller } from "./remote-handler-caller.js";
import type { PerTenant } from "./remote-capability-auth.js";
import { tenantRefusalBody, tenantResolver } from "./remote-handler-tenant.js";
import { assertHandlerSettings, readHandlerOptions } from "./remote-handler-options.js";
import type { RemoteHttpHandlerOptions, RemoteHttpHeaders } from "./remote-http-auth.js";

export const OMEGA_REMOTE_LEDGER_PROTOCOL = "omega-remote-ledger/v0" as const;

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const ROUTES = { record: "/ledger/record", summary: "/ledger/summary", targets: "/ledger/targets" } as const;

export interface RemoteLedgerOptions {
  readonly baseUrl: string;
  readonly fetch?: FetchLike;
  readonly token?: string;
}

export class OmegaRemoteLedger {
  readonly protocol = OMEGA_REMOTE_LEDGER_PROTOCOL;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly headers: Record<string, string>;

  constructor(options: RemoteLedgerOptions) {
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

  async record(input: ImprovementInput): Promise<void> {
    await this.call<unknown>(ROUTES.record, input, null);
  }

  summary(): Promise<ComponentSummary[]> {
    return this.call<ComponentSummary[]>(ROUTES.summary, {}, []);
  }

  improvementTargets(opts: { metricCeiling?: number; limit?: number } = {}): Promise<ImprovementTarget[]> {
    return this.call<ImprovementTarget[]>(ROUTES.targets, opts, []);
  }
}

export interface LedgerHttpRequest { readonly method: string; readonly path: string; readonly body?: unknown; readonly headers?: RemoteHttpHeaders; }
export interface LedgerHttpResponse { readonly status: number; readonly body: unknown; }

/**
 * SERVER: wrap a real ledger so the fleet shares one improvement record per tenant. It refuses to start without
 * `authorize`, which returns `{ tenantId }` for the caller (a `token` may be added; a `token` alone names no tenant),
 * unless `dangerouslyAllowUnauthenticated: true` is passed for local development. Pass the ledger with `tenantId`
 * (the one tenant it serves), or `(tenantId) => ledger` to give each tenant its own; a caller without a tenant gets
 * 401 and another tenant's caller gets 403, and the ledger is not touched.
 */
export function createLedgerHttpHandler(
  ledgerOrForTenant: PerTenant<Pick<SelfImprovementLedger, "record" | "summary" | "improvementTargets">>,
  options: RemoteHttpHandlerOptions = {}
): (req: LedgerHttpRequest) => Promise<LedgerHttpResponse> {
  const settings = readHandlerOptions(options); // read once: a later change to `options` changes nothing
  assertHandlerSettings(settings, "createLedgerHttpHandler");
  const resolve = tenantResolver(ledgerOrForTenant, settings, "createLedgerHttpHandler");
  return async (req: LedgerHttpRequest): Promise<LedgerHttpResponse> => {
    const caller = await handlerCaller(req, settings);
    if (caller === undefined) {
      return { status: 401, body: { error: "unauthorized: missing or invalid bearer token" } };
    }
    const resolved = await resolve(caller);
    if ("refused" in resolved) return { status: resolved.refused, body: tenantRefusalBody(resolved.refused) };
    const ledger = resolved.target;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      switch (req.path) {
        case ROUTES.record:
          ledger.record(body as unknown as ImprovementInput);
          return { status: 200, body: { ok: true } };
        case ROUTES.summary:
          return { status: 200, body: ledger.summary() };
        case ROUTES.targets:
          return { status: 200, body: ledger.improvementTargets(body as { metricCeiling?: number; limit?: number }) };
        default:
          return { status: 404, body: { error: `unknown ledger route ${req.path}` } };
      }
    } catch (err) {
      return { status: 500, body: { error: err instanceof Error ? err.message : "ledger error" } };
    }
  };
}

export function ledgerHandlerToFetch(
  handler: (req: LedgerHttpRequest) => Promise<LedgerHttpResponse>,
  baseUrl = "http://ledger.local"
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
