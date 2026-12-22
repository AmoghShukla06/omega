// What a route is, what it is given, and how a request finds it. Routes belong to groups so a server can
// be started with a group turned off (`--disable-routes`); `info` is always on.

import type { StudioLangGraphConfigurableHeaders } from "../langgraph/http-config.js";
import type { StudioRunMasks } from "../runs/run-masks.js";
import type { createStudioDeploy } from "./deploy.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { StudioDocumentIdentity, StudioGraph, StudioManifest, StudioMultitaskStrategy } from "@omega/studio-protocol";
import type { StudioUiServeTokenSource } from "@omega/studio-ui";
import type { StudioReply } from "../http/reply.js";
import type { StudioSecretSet } from "../http/redaction.js";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioRunReadContext } from "../runs/run-view.js";
import type { StudioDevStore } from "../store/dev-store.js";
import type { StudioOpenStreams } from "../stream/sse-writer.js";
import type { StudioDevControl } from "../worker/dev-control.js";
import type { StudioControls } from "../interrupts/controls.js";
import type { StudioCallsState } from "../calls/routes.js";

/** `api`: /studio/v1 data; `meta`: the OpenAPI document and /docs; `ui`: the page and its assets. */
export type StudioRouteGroup = "api" | "meta" | "ui";
export const STUDIO_ROUTE_GROUPS: readonly StudioRouteGroup[] = ["api", "meta", "ui"];
/** Groups `--disable-routes` may turn off; `api` holds `info`, which stays. */
export const STUDIO_OPTIONAL_ROUTE_GROUPS: readonly StudioRouteGroup[] = ["meta", "ui"];

/** The one-workflow manifest and graph of the default entry, which the server handle reports. */
export interface StudioLegacyView {
  readonly entryId: string;
  readonly manifest: StudioManifest;
  readonly graph: StudioGraph;
}

/** What every route reads: the project, the run contexts per runnable entry, the store, the options. */
export interface StudioServerState {
  readonly deploy: ReturnType<typeof createStudioDeploy>;
  readonly project: StudioProject;
  /** Live masking source for served streams, independent of raw execution/persistence. */
  readonly secrets?: StudioSecretSet;
  /** With a run store URL: how this server masks runs other servers executed (runs/run-masks.ts). Absent without one. */
  readonly masks?: StudioRunMasks;
  readonly entries: ReadonlyMap<string, StudioProjectEntry>;
  readonly fingerprints: ReadonlyMap<string, string>;
  readonly defaultEntryId: string | undefined;
  /** One execution context per entry this server can run, sharing the store, index, log and registry. */
  readonly executions: ReadonlyMap<string, StudioExecutionContext>;
  readonly reads: StudioRunReadContext;
  readonly legacy: StudioLegacyView | undefined;
  readonly devStore: StudioDevStore;
  /** Why serve disabled run notices; absence keeps the unconfigured-webhook refusal. */
  readonly runEventsDisabledReason?: "invalid_revision";
  readonly disabled: ReadonlySet<StudioRouteGroup>;
  /** langgraph.json `http.configurable_headers`: which request headers a LangGraph bridge run receives as its configurable. */
  readonly configurableHeaders?: StudioLangGraphConfigurableHeaders;
  readonly maxBodyBytes: number;
  /** omega serve only: the limit for a run-create request that carries the trusted header (see `studioRunBodyLimit`). */
  readonly trustedRunBodyBytes?: number;
  /** The byte limit on a run's answer (`false`: none): the start option, else `OMEGA_OUTPUT_TRUNCATION_BYTES`, else 262144. */
  readonly outputTruncationBytes: number | false;
  readonly serverVersion: string;
  /** How often an open event stream sends a heartbeat comment. */
  readonly heartbeatMs: number;
  /** Event streams this server has open, ended when it closes. */
  readonly streams: StudioOpenStreams;
  /** `omega dev`'s worker host, when the project's code runs in a worker (the project above is then its latest). */
  readonly dev: StudioDevControl | undefined;
  /** Origins allowed to frame the page and hand it the key (omega-embed/1), normalized; empty: none. */
  readonly embedders: readonly string[];
  /** omega serve only: where it read its bearer token, which the page's key card names (not the token). */
  readonly serveTokenSource?: StudioUiServeTokenSource;
  /** Who this server is: `omega dev` (the default), or `omega serve` and the deployment it answers for. */
  readonly identity: StudioDocumentIdentity;
  /** Named principals allowed to control a society. Empty fails closed. */
  readonly societyApprovers: readonly string[];
  /** Use only the authenticated front's private ask-principal stamp. */
  readonly privateAskPrincipal?: boolean;
  /** The host's environment as it was when this server started: what a child the server starts for a deployment-wide step (the data erase) receives, never the live process.env that project code can change. */
  readonly launchEnvironment?: Readonly<Record<string, string | undefined>>;
  /** The multitask strategy of a thread run that names none (undefined: it runs beside a busy run). */
  readonly defaultMultitaskStrategy: StudioMultitaskStrategy | undefined;
  /** Interrupts and decisions, the audit trail of receipts, keyed writes and live run breakpoints. */
  readonly controls: StudioControls;
  /** The content lane this server keeps what calls say on, and the runs' local traces. */
  readonly calls: StudioCallsState;
  /** the project memory store the operator named at startup (`omega serve --memory-store`); absent without one. */
  readonly projectMemory?: import("@omega/core").MemoryStore;
  /** Chat script approvals (approvals/script-approvals.ts): `crossUserApprove` lets a caller other than the chat's owner approve; default off. */
  readonly scriptApprovals?: { readonly crossUserApprove?: boolean };
}

export interface StudioRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly reply: StudioReply;
  /** Begin-time key passed to a handler that completes its own durable receipt. */
  readonly writeReservation?: import("../idempotency/write-keys.js").StudioWriteReservation | undefined;
  /** A keyed dataset batch is about to append; errors from this point cannot release its key. */
  readonly markDatasetAppend?: () => void;
  readonly state: StudioServerState;
  /** True when the request passed the Studio token gate (a public path that skips the gate leaves it unset). */
  readonly tokenAccepted?: true;
}

export type StudioRouteMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface StudioRoute {
  readonly method: StudioRouteMethod;
  /** A path template: `{name}` matches one segment. */
  readonly path: string;
  readonly group: StudioRouteGroup;
  /** The OpenAPI operation this route serves (every `api` and `meta` route has one). */
  readonly operationId?: string;
  /** Names of path parameters whose segment may be empty, so the route's own handler answers `/files/` as it answers any other bad value. */
  readonly emptySegments?: readonly string[];
  handle(context: StudioRouteContext): void | Promise<void>;
}

interface CompiledRoute {
  readonly route: StudioRoute;
  readonly pattern: RegExp;
  readonly names: readonly string[];
}

export function compileStudioRoutes(routes: readonly StudioRoute[]): readonly CompiledRoute[] {
  return routes.map((route) => {
    const names: string[] = [];
    const source = route.path.split(/(\{[^}]+\})/).map((part) => {
      const name = part.match(/^\{([^}]+)\}$/)?.[1];
      if (name === undefined) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(name);
      return route.emptySegments?.includes(name) === true ? "([^/]*)" : "([^/]+)";
    }).join("");
    return { route, pattern: new RegExp(`^${source}$`), names };
  });
}

/** The route for a request, its raw (still encoded) path parameters, or undefined. */
export function matchStudioRoute(
  routes: readonly CompiledRoute[], method: string, pathname: string, disabled: ReadonlySet<StudioRouteGroup>
): { readonly route: StudioRoute; readonly params: Record<string, string> } | undefined {
  for (const compiled of routes) {
    if (compiled.route.method !== method || disabled.has(compiled.route.group)) continue;
    const match = pathname.match(compiled.pattern);
    if (match === null) continue;
    const params: Record<string, string> = {};
    compiled.names.forEach((name, index) => { params[name] = match[index + 1]!; });
    return { route: compiled.route, params };
  }
  return undefined;
}
