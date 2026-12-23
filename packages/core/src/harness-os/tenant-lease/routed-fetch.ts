/**
 * CLIENT-SIDE SIGNPOSTING: the same follow-409 discipline `./router.js` ships as a server, packed
 * into one function for SDK use. A caller that holds the node map does not need the router process
 * at all - `routedFetch` tries a node, and when the refusal names the true owner it retries ONCE
 * there and returns that answer.
 *
 * The rules are the router's rules, restated for a client:
 *
 *  - `lease_held` naming an owner we can resolve -> ONE retry at that owner.
 *  - `fenced_out`, a second 409, an unresolvable owner -> the refusal IS the answer, returned
 *    verbatim. Routing never masks an ownership refusal.
 *  - The named owner unreachable -> the ORIGINAL 409 response is returned, not a thrown error.
 *  - A dial failure on the FIRST hop -> one try at a different node; a second failure throws.
 *
 * Upstreams are a NAME -> URL map (`Record<ownerId, url>` or `{name, url}[]`), because a bare URL
 * list cannot follow a NAMED owner - there would be nothing to look the name up in. Bodies are
 * restricted to string/bytes so the one retry can re-send them without buffering anything
 * unbounded: the caller hands the body over whole, by construction.
 */
import { defaultInitialTenantNode, type TenantRouterNode } from "./router.js";

/** Where the tenants live: lease ownerId -> that node's base URL. */
export type RoutedFetchUpstreams =
  | Readonly<Record<string, string | URL>>
  | ReadonlyArray<TenantRouterNode>;

export interface RoutedFetchInit {
  /** Path under `/tenants/:id/`, e.g. `"work"` (default) or `"journal"`. */
  path?: string;
  method?: string;
  headers?: Readonly<Record<string, string>>;
  /** Replayable by construction - the one retry re-sends it as-is. */
  body?: string | Uint8Array;
  /** First node to try when the caller has no better hint. Default: stable hash of the tenant. */
  chooseInitialNode?: (tenantId: string, nodeNames: ReadonlyArray<string>) => string;
  /** Injectable for tests. Default: global fetch. */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface RoutedFetchResult {
  /** The FINAL upstream response, body unconsumed. May be the 409 - see the module header. */
  response: Response;
  /** Which node answered. */
  routedTo: string;
  /** 1 = first try answered; 2 = one follow (or one dial fallback) was needed. */
  hops: 1 | 2;
}

export async function routedFetch(
  baseUrls: RoutedFetchUpstreams,
  tenantId: string,
  init: RoutedFetchInit = {}
): Promise<RoutedFetchResult> {
  const tenantSegment = pathSegment(tenantId, "routedFetch: tenantId");
  const endpoints = normalizeUpstreams(baseUrls);
  const nodeNames = [...endpoints.keys()];
  if (nodeNames.length === 0) {
    throw new Error("routedFetch: baseUrls must name at least one node");
  }
  const fetchImpl = sameHostFetch(init.fetchImpl ?? fetch);
  const choose = init.chooseInitialNode ?? defaultInitialTenantNode;
  const chosen = choose(tenantId, nodeNames);
  const firstName = endpoints.has(chosen) ? chosen : defaultInitialTenantNode(tenantId, nodeNames);

  const send = (name: string): Promise<Response> => {
    const base = endpoints.get(name);
    if (base === undefined) {
      throw new Error(`routedFetch: no endpoint for node ${name}`);
    }
    const target = `${base.href.replace(/\/+$/u, "")}/tenants/${tenantSegment}/${init.path ?? "work"}`;
    return fetchImpl(target, {
      method: init.method ?? "POST",
      ...(init.headers !== undefined ? { headers: { ...init.headers } } : {}),
      ...(init.body !== undefined ? { body: init.body as BodyInit } : {}),
      ...(init.signal !== undefined ? { signal: init.signal } : {})
    });
  };

  let first: Response;
  try {
    first = await send(firstName);
  } catch (error) {
    // First hop unreachable: one try at a different node, then give up loudly.
    const fallbackName = nodeNames.find((name) => name !== firstName);
    if (fallbackName === undefined) {
      throw error;
    }
    return { response: await send(fallbackName), routedTo: fallbackName, hops: 2 };
  }

  if (first.status !== 409) {
    return { response: first, routedTo: firstName, hops: 1 };
  }

  const ownerName = await refusedOwner(first);
  if (ownerName === undefined || ownerName === firstName || !endpoints.has(ownerName)) {
    return { response: first, routedTo: firstName, hops: 1 };
  }
  try {
    const second = await send(ownerName);
    return { response: second, routedTo: ownerName, hops: 2 };
  } catch {
    // The named owner is unreachable. The ownership refusal stands; do not mask it.
    return { response: first, routedTo: firstName, hops: 2 };
  }
}

function normalizeUpstreams(baseUrls: RoutedFetchUpstreams): Map<string, URL> {
  const endpoints = new Map<string, URL>();
  if (Array.isArray(baseUrls)) {
    for (const node of baseUrls as ReadonlyArray<TenantRouterNode>) {
      if (typeof node?.name === "string" && node.name.length > 0) {
        endpoints.set(node.name, new URL(String(node.url)));
      }
    }
    return endpoints;
  }
  for (const [name, url] of Object.entries(baseUrls as Readonly<Record<string, string | URL>>)) {
    endpoints.set(name, new URL(String(url)));
  }
  return endpoints;
}

/** Reads `currentOwnerId` from a `lease_held` refusal WITHOUT consuming the caller's body. */
async function refusedOwner(response: Response): Promise<string | undefined> {
  try {
    const parsed: unknown = await response.clone().json();
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    if (record["error"] !== "lease_held" || typeof record["currentOwnerId"] !== "string") {
      return undefined;
    }
    return record["currentOwnerId"];
  } catch {
    return undefined;
  }
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { pathSegment } from "../../path-segment.js";
import { sameHostFetch } from "../../same-host-fetch.js";
