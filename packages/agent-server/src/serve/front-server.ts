// The agent server's public HTTP front: one concern, deciding what reaches a mount. It may bind any address
// (a container binds 0.0.0.0). Each request goes to the first mount of the index (mounts/index.ts) that matches
// it, and passes what that mount's access asks for, in order: a `public` mount (`/health`) answers before any
// check; an Origin must be none, this server's own page or an allowed origin (403); an allowed origin's
// preflight is answered (204); an `open` request (the OpenAPI document and /docs; with `--studio` the page and
// its assets) needs no token; every other request needs the bearer token (401) and the auth action table's yes
// for its operation (auth/actions.ts; allow-all until the auth hooks land); while the server drains, a request
// that would start a run is refused (429 when overloaded, 503 when draining) and everything else still passes. The Studio mount forwards what it
// answers to the Studio server with that server's own token in place of the one presented. The presented token
// is checked against a digest, so this server works from `sha256:<hex>` alone.

import { createHash } from "node:crypto";
import { isDispatchPath } from "./dispatch-credential.js";
import { principalIdempotencyKey } from "./dispatch-principal-key.js";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerOptions, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { studioTokenFromAuthorization, findOperation, isJsonObject, parseStudioBulkCancelRequest, parseStudioDatasetRowRequest, parseStudioPresetDefault, parseStudioThreadCreate, STUDIO_DEFAULT_MAX_BODY_BYTES, StudioProtocolError, STUDIO_RECEIPT_HEADER } from "@omega/studio-protocol";
import { createDeploymentTokenCheck } from "./revision-control.js";
import { credentialPresented, serveRefusal401 } from "./auth/credential-refusal.js";
import { checkPlatformCredentialDigest, PLATFORM_CREDENTIAL_DIGEST_ENV } from "./token.js";
import type { ServeAdmission } from "./revision-staging.js";
import { REVISION_STRIP_HEADERS, REVISION_TICKET_HEADER } from "@omega/studio";
import { decideServeRequest, SERVE_ALLOW_ALL, SERVE_PROJECT_COUNT_OPERATIONS, serveActionOf, serveSecondActionOf, serveSecondScopeOf, serveRunAnalyticsReadRefusal, serveHasRunAnalyticsHandler, serveHasHandlers, serveLoopbackPriceAllowance, serveHasPriceHandler, serveWithPriceWriteAllowance, serveThreadScopeOf, serveProjectScopeOf, serveNameRunProjects, serveThreadRunOperation, servePresetReadable, serveThreadStampOf, serveStampsNewThread, SERVE_ENTRY_FILTER_REASON, serveStampSatisfiesFilter, SERVE_UNSTAMPED_SCOPE_REASON, type ServeAuthDecision, type ServeAuthenticate, type ServeAuthHandlers, type ServePrincipal, type ServeUserPrincipal } from "./auth/actions.js";
import type { ServeHealthBody } from "./health.js";
import { SERVE_MOUNTS, serveMountFor, type ServeMount, type ServeMountContext } from "./mounts/index.js";
import type { ServeOriginPolicy } from "./origin-policy.js";
import { serveGroupOf } from "./disabled-groups.js";
import { PRESET_DECISION_OPERATIONS, withoutTrailingSlashes } from "./preset-decision.js";
import { originalIdempotencyKeys, type ServeUpstream } from "./proxy.js";
import { createRuntimeMetrics, type RuntimeMetricsOptions } from "./runtime-metrics.js";
import { startRuntimeMetricsExport } from "./runtime-metrics-export.js";
import { createMcpContinuationStore, mcpContinuationTtls } from "./mounts/mcp-continuation.js";
import { isA2aRestPath } from "./mounts/a2a-rest.js";
import { receiptActor } from "./mounts/studio.js";
import { admitServeAuthUser, serveAuthUsers } from "./auth-user.js";
import { ASK_PRINCIPAL_HEADER, serveAskPrincipal, serveAskPrincipals } from "./ask-principal.js";
import { LANGGRAPH_ADMISSIONS, langgraphAdmission, langgraphCredential, langgraphDetail, langgraphSubject } from "./mounts/langgraph/mount.js";
import { matchLangGraphRoute } from "./mounts/langgraph/translate.js";
import { ensureLangGraphRequestId } from "./mounts/langgraph/request-id.js";
import { parseA2aExtensions, type A2aExtension } from "./mounts/a2a-card.js";
import {
  createServeOverloadGate,
  resolveServeMaxConcurrentRuns,
  resolveServeOverloadRetryAfterSeconds,
  type ServeOverloadGate,
  type ServeOverloadSnapshot
} from "./overload-gate.js";

/** Responses of requests the LangGraph mount answers: an unexpected failure is its fixed {detail}. */
const LANGGRAPH_RESPONSES = new WeakSet<ServerResponse>();

/** The platform credential digest variable, kept in token.ts beside the server's other credential variables. */
export { PLATFORM_CREDENTIAL_DIGEST_ENV };
/** The header the platform sends its own credential in, as `Bearer <credential>`, on platform-originated calls only. */
export const PLATFORM_AUTHORIZATION_HEADER = "x-omega-platform-authorization";
/** The header a user's credential travels in next to the serve bearer; the project's `authenticate` reads it. */
const PROJECT_AUTHORIZATION_HEADER = "x-omega-project-authorization";
/**
 * The largest platform or project credential header value admitted, in UTF-8 bytes (no existing per-header cap applies).
 * A longer value is the no-identity 401, as a duplicated, empty or control-character value is.
 */
const CREDENTIAL_HEADER_BYTES = 8192;

export interface FrontServerOptions extends RuntimeMetricsOptions {
  readonly host: string;
  readonly port: number;
  /** Maximum time in ms to receive request headers (default 15 s). */
  readonly headersTimeoutMs?: number;
  /** Maximum time in ms to receive the full request headers and body (default 20 s). */
  readonly requestTimeoutMs?: number;
  /** Trusted HTTPS origin for advertised A2A URLs; falls back to OMEGA_SERVE_PUBLIC_ORIGIN, OMEGA_DEPLOY_PUBLIC_ORIGIN, then the bound loopback address; never request headers. */
  readonly publicOrigin?: string | undefined;
  /** A2A extensions this agent supports; falls back to the OMEGA_A2A_EXTENSIONS JSON array. Required ones must be declared by every request. */
  readonly a2aExtensions?: readonly A2aExtension[] | undefined;
  /** Set by startFrontServer (a caller's value is dropped): the advertised origin is loopback, so only a request addressed to it gets it. */
  readonly publicOriginHostGated?: boolean;
  /** The bearer token's digest, `sha256:<64 hex digits>`. */
  readonly tokenDigest: string;
  /**
   * Adds the requesting principal's own `attributes.email` to the user LangGraph bridge runs receive (x-omega-auth-user).
   * startAgentServer sets it ON unless `authUser.includeEmail` is false or OMEGA_SERVE_AUTH_USER_EMAIL turns it off; this
   * option itself is off when omitted. It sends personal data to graph code, its prompts and its traces.
   */
  readonly authUserEmail?: boolean;
  /** One-use credential verifier bound to this front's durable deployment store. */
  readonly dispatch?: ReturnType<ReturnType<typeof import("./dispatch-credential.js").configureDispatch>>;
  readonly upstream: ServeUpstream & { readonly token: string };
  readonly origins: ServeOriginPolicy;
  /** Route groups switched off by langgraph.json `http.disable_*`: each answers 404 before any admission step. */
  readonly disabledGroups?: ReadonlySet<string>;
  /** `--studio`: the Studio page and its assets are served, and load without a token. */
  readonly studioPage: boolean;
  readonly health: (request?: { readonly activity?: boolean }) => { readonly status: number; readonly body: ServeHealthBody };
  readonly draining: () => boolean;
  /** The auth action table's handlers (default: allow every admitted request). */
  readonly auth?: ServeAuthHandlers;
  /** Optional authority for private requests; rejection never falls back to the deployment token. */
  readonly authenticate?: ServeAuthenticate;
  /**
   * The platform credential's digest, `sha256:<64 hex digits>` (default: the OMEGA_PLATFORM_CREDENTIAL_DIGEST variable; empty
   * or unset configures none). Only with `authenticate`: a request whose Authorization bearer is the serve token and whose
   * `x-omega-platform-authorization` carries this credential, with no `x-omega-project-authorization`, is the platform's
   * `{ kind: "service" }`. An invalid value refuses to start.
   */
  readonly platformCredentialDigest?: string | undefined;
  /** Server-owned existence lookup; never inferred from caller metadata or headers. */
  readonly threadExists?: (threadId: string) => boolean | Promise<boolean>;
  /** A preset's entry now (no version), or the entry `version` recorded; undefined when there is none. */
  readonly presetEntryOf?: (presetId: string, version?: number) => string | undefined;
  /** The thread an interrupt's run is on, for deciding a resolve's state `update` as updateThreadState on that thread. */
  readonly interruptThreadOf?: (interruptId: string) => string | undefined | Promise<string | undefined>;
  /** The thread a run is on, for deciding a run's own resume command with an update or a goto as updateThreadState on that thread. */
  readonly runThreadOf?: (runId: string) => string | undefined | Promise<string | undefined>;
  /** The original thread of a Studio chat turn, null for an ordinary run, or undefined if the source is unavailable. */
  readonly chatRerunThreadOf?: (runId: string) => Promise<string | null | undefined>;
  /**
   * The runs a thread run command could resume, from the same synced view the command reads in Studio (its
   * threadCommandRuns); undefined when it cannot be read, and the command is refused.
   */
  readonly threadCommandRunsOf?: (threadId: string) => Promise<readonly string[] | undefined>;
  /** The mounts, in the order they are tried (default: the index, mounts/index.ts). */
  readonly mounts?: readonly ServeMount[];
  /** Optional durable MCP continuation database; absent keeps instance-local state. */
  readonly mcpContinuationPath?: string;
  /** Earlier managed revisions' continuation stores, consulted only to answer "expired by redeploy". */
  readonly mcpContinuationPredecessors?: readonly string[];
  /** A2A ListTasks' run query and page-token key, handed to every mount context. */
  readonly a2aTasks?: Pick<ServeMountContext, "a2aTaskQuery" | "a2aTaskCursorKey" | "a2aTaskInScope">;
  /** With revision overlap on and a managed runtime: the pre-body admission handshake; the Core strip list applies to every request. */
  readonly admission?: ServeAdmission;
  /** Called as soon as admission ticket issuance observes ownership loss so draining begins immediately without waiting for lease renewal. */
  readonly onAdmissionLost?: (() => void) | undefined;
  /**
   * A managed revision only: true once this server began stopping. `draining` turns true earlier, when a successor takes
   * admission, while the deployment's port may still lead here until the front is retargeted; the old revision is stopped only
   * after that. Between the two, a run start is held (body unread) until this is true, so its refusal's immediate retry reaches
   * the successor. Absent, a draining revision refuses at once.
   */
  readonly stopping?: () => boolean;
  /** How long such a run start is held at most (ms, default 10 000, the server's stop window); past it the refusal says Retry-After: 5. */
  readonly closingHoldMs?: number;
  /** Bounded concurrent run cap (positive integer or `false` to disable; defaults to OMEGA_SERVE_MAX_CONCURRENT_RUNS, else twice the CPU count bounded to 4..32). */
  readonly maxConcurrentRuns?: number | false | undefined;
  /** Whole seconds sent in `Retry-After` on overload 429 responses (defaults to OMEGA_SERVE_OVERLOAD_RETRY_AFTER_SECONDS or 1). */
  readonly overloadRetryAfterSeconds?: number | undefined;
  /** Optional live count of active/queued runs held by Studio/worker so async runs are also bounded. */
  readonly activeRuns?: (() => number) | undefined;
  /** Optional activity callback invoked when a run start or memory operation is admitted (resets idle-time dreaming). */
  readonly onActivity?: (() => void) | undefined; readonly onUnhandledError?: ((error: unknown) => void) | undefined;
}

/** The longest a run start is held while a revision that lost admission waits to be stopped (the default stop window). */
export const DEFAULT_CLOSING_HOLD_MS = 10_000;

export interface FrontServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  /**
   * The origin A2A Agent Cards advertise; undefined when none is configured and the bind is not loopback. A loopback origin
   * (the bound socket's, or a deploy-set http one) is advertised only to a request addressed to that loopback host and port.
   */
  readonly publicOrigin: string | undefined;
  /** Where `publicOrigin` came from: the option, OMEGA_SERVE_PUBLIC_ORIGIN, OMEGA_DEPLOY_PUBLIC_ORIGIN, or the bound loopback socket. */
  readonly publicOriginSource: "option" | "env" | "deploy" | "loopback-bound" | undefined;
  /** Snapshot of the bounded in-flight concurrency admission gate. */
  readonly overloadSnapshot?: () => ServeOverloadSnapshot;
  close(timeoutMs: number): Promise<void>;
}

/**
 * Operations that start or continue a run (a chat message, a rerun, a fork, an experiment and a person's decision
 * on an interrupt included), and the state writes (a state update, a seed); refused while the server drains.
 */
const RUN_STARTING_OPERATIONS: ReadonlySet<string> = new Set([
  "createRun", "createRunBatch", "createThreadRun", "createRunStream", "createThreadRunStream", "rerunRun", "continueRun", "resumeRun", "forkRun", "updateThreadState", "seedThread", "resolveInterrupt", "resolveInterrupts", "decideApproval",
  "sendChatMessage", "editChatMessage", "retryChatReply", "startExperiment"
]);

/**
 * Thread writes decided on a thread id that may not exist yet: a run (which may create it) and the two state writes, a state update and a
 * seed. A filter has nothing to match on a missing id, so each is re-decided under the id's create lock if the thread appears while its
 * body arrives (SEED-1).
 */
const MISSING_THREAD_WRITES: ReadonlySet<string> = new Set(["createThreadRun", "createThreadRunStream", "updateThreadState", "seedThread"]);

export function startsRun(method: string, pathname: string): boolean {
  const operation = findOperation(method.toLowerCase(), withoutTrailingSlashes(pathname));
  return operation !== undefined && RUN_STARTING_OPERATIONS.has(operation.operationId);
}

const OWN_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

function trustedPublicOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    const secure = url.protocol === "https:" && /^https:\/\/[^/?#\\\s]+\/?$/i.test(value);
    const loopback = url.protocol === "http:" && /^http:\/\/[^/?#\\\s]+\/?$/i.test(value) && LOOPBACK_HOST.test(url.hostname);
    if ((secure || loopback) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) return url.origin;
  } catch { /* Reject configuration without echoing its value. */ }
  throw new Error("A2A public origin must be an absolute HTTPS origin (http only on a loopback host) without credentials, path, query or fragment.");
}

const LOOPBACK_HOST_HEADER = /^(localhost|(127)\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})|\[::1\]):(\d{1,5})$/i;

const relativeCardHinted = new WeakSet<object>();
/** One stderr line per server when a loopback-bound server hands out a relative card; it names no Host value or header. */
function relativeCardHint(owner: object): void {
  if (relativeCardHinted.has(owner)) return;
  relativeCardHinted.add(owner);
  process.stderr.write("omega serve: an A2A card was requested through another address (for example a reverse proxy), so its URLs are relative; set --public-origin https://<host> so SDK clients can connect.\n");
}

/**
 * Whether a request's Host header names a loopback host with `origin`'s port. The header only chooses between the loopback
 * origin and a relative URL: nothing from it is copied into a card.
 */
function hostSelectsLoopback(hostHeader: string | undefined, origin: string): boolean {
  const match = hostHeader === undefined ? null : LOOPBACK_HOST_HEADER.exec(hostHeader);
  if (match === null) return false;
  if (match[2] !== undefined && [match[3], match[4], match[5]].some((octet) => Number(octet) > 255)) return false;
  return String(Number(match[6])) === new URL(origin).port;
}

/** The origin of a socket's actual bound loopback address and port; undefined for a wildcard or any other address. */
function boundLoopbackOrigin(address: AddressInfo): string | undefined {
  const ip = address.address;
  if (/^127(\.\d{1,3}){3}$/.test(ip)) return `http://${ip}:${address.port}`;
  if (ip === "::1") return `http://[::1]:${address.port}`;
  return undefined;
}

export async function startFrontServer(options: FrontServerOptions): Promise<FrontServer> {
  // Snapshot and validate operator configuration once, before opening the listener.
  // Precedence: the option, OMEGA_SERVE_PUBLIC_ORIGIN, the deploy-set OMEGA_DEPLOY_PUBLIC_ORIGIN, then (after listen) the
  // socket's bound loopback address. Never a request header. The deploy-set origin is pinned: an environment-supplied
  // origin on another host cannot redirect the cards of a deployed runtime, so it is ignored with one warning.
  const originEnv = options.env ?? process.env;
  const deployed = trustedPublicOrigin(Object.hasOwn(originEnv, "OMEGA_DEPLOY_PUBLIC_ORIGIN") ? originEnv.OMEGA_DEPLOY_PUBLIC_ORIGIN : undefined);
  let served = trustedPublicOrigin(Object.hasOwn(originEnv, "OMEGA_SERVE_PUBLIC_ORIGIN") ? originEnv.OMEGA_SERVE_PUBLIC_ORIGIN : undefined);
  if (options.publicOrigin === undefined && deployed !== undefined && served !== undefined && new URL(served).hostname !== new URL(deployed).hostname) {
    process.stderr.write("omega serve: OMEGA_SERVE_PUBLIC_ORIGIN names a different host than the deployment's origin and is ignored.\n");
    served = undefined;
  }
  const fromOption = trustedPublicOrigin(options.publicOrigin);
  let advertised = fromOption ?? served ?? deployed;
  let source: FrontServer["publicOriginSource"] = fromOption !== undefined ? "option" : served !== undefined ? "env" : deployed !== undefined ? "deploy" : undefined;
  options = { ...options, publicOrigin: advertised, publicOriginHostGated: false };
  const tokenDigest = Object.hasOwn(options, "tokenDigest") ? options.tokenDigest : "";
  const tokenAccepted = createDeploymentTokenCheck(tokenDigest);
  // Validated before anything starts: an invalid platform digest refuses to start, as an invalid serve digest does.
  const platformAccepted = platformCredentialCheck(options, options.env ?? process.env);
  // createDeploymentTokenCheck validated the digest; the MCP continuation key is derived from it.
  const digest = Buffer.from(tokenDigest.replace(/^sha256:/i, ""), "hex");
  const runtimeMetrics = createRuntimeMetrics(options);
  const env = options.env ?? process.env;
  // Bounded in-flight concurrency admission control (C1272 / C1192): validated once before opening the listener.
  const maxConcurrentRuns = resolveServeMaxConcurrentRuns(
    Object.hasOwn(options, "maxConcurrentRuns") ? options.maxConcurrentRuns : undefined,
    env
  );
  const overloadRetryAfterSeconds = resolveServeOverloadRetryAfterSeconds(
    Object.hasOwn(options, "overloadRetryAfterSeconds") ? options.overloadRetryAfterSeconds : undefined,
    env
  );
  const overloadGate = createServeOverloadGate({
    maxConcurrentRuns,
    retryAfterSeconds: overloadRetryAfterSeconds,
    ...(Object.hasOwn(options, "activeRuns") && options.activeRuns !== undefined ? { activeRuns: options.activeRuns } : {})
  });
  const mcpContinuation = createMcpContinuationStore({ capacity: 128,
    ...mcpContinuationTtls(Object.hasOwn(env, "OMEGA_MCP_CONTINUATION_TTL_SECONDS") ? env.OMEGA_MCP_CONTINUATION_TTL_SECONDS : undefined),
    key: createHash("sha256").update(`omega-mcp-continuation-v1:sha256:${digest.toString("hex")}`).digest(),
    ...(options.mcpContinuationPath === undefined ? {} : { path: options.mcpContinuationPath }),
    ...(options.mcpContinuationPredecessors === undefined ? {} : { predecessors: options.mcpContinuationPredecessors }),
  });
  // A2A extensions are operator configuration too: validated once here, and a malformed list stops startup.
  try { options = { ...options, a2aExtensions: parseA2aExtensions(options.a2aExtensions ?? env.OMEGA_A2A_EXTENSIONS) }; }
  catch (error) { mcpContinuation.close(); throw error; }
  // Instance-local: caller-id creates share a key across principals until Studio finishes.
  const threadCreates = new Map<string, Set<() => void>>();
  const requestTimeout = options.requestTimeoutMs ?? 20_000;
  const headersTimeout = Math.min(options.headersTimeoutMs ?? 15_000, requestTimeout);
  const connectionsCheckingInterval = Math.min(1_000, Math.max(50, Math.floor(requestTimeout / 2)));
  const server: Server = createServer(
    { ...threadStreamServerOptions(() => options, (): Server => server), headersTimeout, requestTimeout, connectionsCheckingInterval },
    (req, res) => { // takes only the v3 thread stream's WebSocket upgrade
    runtimeMetrics.observe(req, res);
    // Synchronous `/health` fast-path: keep liveness/readiness probes off the async handle() pipeline
    // so health checks answer promptly even during heavy run-start bursts.
    const fastUrl = Object.hasOwn(req, "url") && typeof req.url === "string" ? req.url : "";
    if (
      req.method === "GET" &&
      (fastUrl === "/health" || fastUrl.startsWith("/health?")) &&
      !Object.hasOwn(req.headers, "authorization") &&
      !Object.hasOwn(req.headers, "x-api-key") &&
      !Object.hasOwn(req.headers, "origin")
    ) {
      try {
        const snapshot = options.health({ activity: false });
        sendJson(res, snapshot.status, snapshot.body);
        return;
      } catch {
        // Fall through to full handler on unexpected error.
      }
    }
    void handle(req, res, options, tokenAccepted, platformAccepted, runtimeMetrics, mcpContinuation, threadCreates, overloadGate).catch((error: unknown) => { if (Object.hasOwn(options, "onUnhandledError")) { try { options.onUnhandledError?.(error); } catch { /* ignore */ } }
      // A LangGraph route's failure is the fixed {detail}: never a policy's or handler's exception text.
      if (!res.headersSent && !res.destroyed) {
        if (LANGGRAPH_RESPONSES.has(res)) sendJson(res, 500, langgraphDetail(500));
        else sendError(res, 500, "server_error", error instanceof Error ? error.message : String(error));
      }
      else res.destroy();
    });
  });
  // headersTimeout and requestTimeout are the createServer options above (slow-body cut-off); never overridden here.
  server.keepAliveTimeout = 5_000;
  server.once("close", () => mcpContinuation.close()); const sockets = serveThreadStreamSockets(server, options.origins, () => options);
  server.once("error", () => mcpContinuation.close());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => { server.off("error", reject); resolve(); });
  }).catch((error: unknown) => { mcpContinuation.close(); throw error; });
  const address = server.address() as AddressInfo;
  // Bound-address default: from the listening socket only, never from the host string, a lookup or a request.
  if (advertised === undefined) { advertised = boundLoopbackOrigin(address); if (advertised !== undefined) source = "loopback-bound"; }
  options = { ...options, publicOrigin: advertised }; // read per request by the server callback
  // A bound or deploy-set http loopback origin is advertised only to a request addressed to that loopback host and port; behind a
  // reverse proxy the Host is the public name, so the card stays relative and the client resolves it against the card URL it fetched.
  options = { ...options, publicOriginHostGated: advertised !== undefined && (source === "loopback-bound" || (source === "deploy" && advertised.startsWith("http:"))) };
  const metricsExport = startRuntimeMetricsExport(runtimeMetrics, options.env);
  server.once("close", () => metricsExport?.stop()); restoreA2aPushWatchers(server, options, env);
  return {
    server, host: options.host, port: address.port, publicOrigin: advertised, publicOriginSource: source,
    overloadSnapshot: () => overloadGate.snapshot(),
    close: async (timeoutMs) => {
      await Promise.all([metricsExport?.close(timeoutMs), new Promise<void>((resolve) => {
        mcpContinuation.close(); sockets.closeAll(1001, "The server is shutting down"); // upgraded sockets are not the HTTP server's to close
        const timer = setTimeout(() => { server.closeAllConnections(); }, timeoutMs);
        timer.unref();
        server.close(() => { clearTimeout(timer); resolve(); });
        server.closeIdleConnections();
      })]);
    }
  };
}

async function handle(
  req: IncomingMessage, res: ServerResponse, options: FrontServerOptions, tokenAccepted: (header: string | undefined) => boolean,
  platformAccepted: ((header: string) => boolean) | undefined,
  runtimeMetrics: ReturnType<typeof createRuntimeMetrics>, mcpContinuation: ReturnType<typeof createMcpContinuationStore>,
  threadCreates: Map<string, Set<() => void>>,
  overloadGate: ServeOverloadGate
): Promise<void> {
  // The platform credential is admission material only: read once here, then removed from the request on every path, so
  // no mount, Studio or project code receives it (the proxy and the custom mount forward other x-omega-* headers).
  const platformHeader = takeCredentialHeader(req, PLATFORM_AUTHORIZATION_HEADER);
  let method = req.method ?? "GET";
  let pathname: string, search = "";
  const url = req.url;
  // Origin form parses against the host as written, so `//a/b` stays one path (as a URL base it would read `a` as a host).
  try { const parsed = new URL(url?.startsWith("/") ? `http://agent-server.invalid${url}` : url ?? "/", "http://agent-server.invalid"); pathname = parsed.pathname; search = parsed.search; }
  catch { req.resume(); sendError(res, 400, "invalid_request", "request URL is invalid"); return; }
  // Canonicalize the public control aliases before mount selection and authorization, without changing req.
  let upstream = options.upstream;
  if (pathname === "/deployment/stop" || pathname === "/deployment/resume") {
    pathname = `/studio/v1${pathname}`;
    upstream = { ...upstream, path: pathname };
  }
  // The Studio mount forwards the path decided on here (normalized) and the caller's own query, never the raw request target.
  if (!Object.hasOwn(upstream, "path")) {
    const query = url?.indexOf("?") ?? -1;
    upstream = { ...upstream, path: `${pathname}${query < 0 ? "" : url!.slice(query).split("#")[0]}` };
  }
  const request = { method, pathname, search, studioPage: options.studioPage };
  const mount = serveMountFor(request, options.mounts ?? SERVE_MOUNTS);
  if (options.disabledGroups !== undefined && options.disabledGroups.size > 0) {
    if (serveGroupOf(pathname, mount.name).some(group => options.disabledGroups!.has(group))) { req.resume(); sendError(res, 404, "not_found", "Not found"); return; }
  }
  const access = mount.access(request);
  // The LangGraph mount: an allowlisted route is admitted as the Studio operation it maps to (same action, stamps, scopes).
  const langgraph = mount.name === "langgraph";
  if (langgraph) { LANGGRAPH_RESPONSES.add(res); ensureLangGraphRequestId(req, res); }
  const langgraphRoute = langgraph ? matchLangGraphRoute(method, pathname) : undefined;
  if (langgraphRoute !== undefined) { method = langgraphRoute.route.studioMethod; pathname = langgraphRoute.studioPath; }
  // Every refusal on the LangGraph mount is LangGraph's fixed {detail}: no code, message, header or body text.
  // The detail is a fixed text: a Studio code from the table, the path subject, or a request reason (never a message or value).
  const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}, reason?: string) => langgraph
    ? sendJson(res, status, langgraphDetail(status, { code, ...(langgraphRoute === undefined ? {} : langgraphSubject(langgraphRoute.params)), ...(reason === undefined ? {} : { reason }) }), false, headers)
    : sendError(res, status, code, message, headers);
  const sendAdmissionError = (status: number, code: string, message: string, headers: Record<string, string> = {}, details?: { readonly decision: string }) => {
    if (langgraph) return fail(status, code, message, headers);
    if (mount.name !== "a2a" || !isA2aRestPath(pathname) || (status !== 401 && status !== 403 && status !== 405)) {
      return sendError(res, status, code, message, headers, details);
    }
    // A2A §11.6: host refusals use the binding envelope; admission details stay private.
    sendJson(res, status, { error: { code: status,
      status: status === 401 ? "UNAUTHENTICATED" : status === 403 ? "PERMISSION_DENIED" : "METHOD_NOT_ALLOWED",
      message: status === 401 ? "Authentication required" : status === 403 ? "Operation not permitted" : message
    } }, false, headers, "application/a2a+json");
  };
  const overloadHeaders = (): Record<string, string> => ({
    "retry-after": String(overloadGate.retryAfterSeconds),
    "ratelimit-limit": String(overloadGate.maxConcurrentRuns),
    "ratelimit-remaining": "0",
    "ratelimit-reset": String(overloadGate.retryAfterSeconds)
  });
  let threadStamp: Readonly<Record<string, string>> | undefined, threadScope: Readonly<Record<string, string>> | undefined, projectScope: Readonly<Record<string, string>> | undefined, batchBody: Buffer | undefined, commandRuns: readonly string[] | undefined;
  let checkpointRead: "allowed" | 403 | 404 | undefined;
  let releaseCreate: (() => void) | undefined, releaseRunCreate: (() => void) | undefined, releaseOverload: (() => void) | undefined, runCreated: Promise<void> | undefined, threadCreate = false;
  let presetMove: string | undefined, presetTarget: boolean | undefined, presetDecision: string | undefined;
  const decidePreset = Object.hasOwn(options.upstream, "presetDecision") ? options.upstream.presetDecision : undefined;
  // This request's one stamp-check decision (the promise, so concurrent asks share it); the filter is applied per call, and nothing outlives the request.
  let stampCheck: Promise<ServeAuthDecision> | undefined;
  // The card stays relative when the request's Host is not the loopback origin; only this flag and the hint use that fact.
  const hostGatedRelative = options.publicOrigin !== undefined && options.publicOriginHostGated === true && !hostSelectsLoopback(Object.hasOwn(req.headers, "host") ? req.headers.host : undefined, options.publicOrigin);
  const context = (cors: Record<string, string>, principal: ServePrincipal | undefined): ServeMountContext => ({
    // Always set last: only this request's decision can supply a stamp, never a mount-wide option.
    mcpContinuation, ...options.a2aTasks, threadStamp, threadScope, projectScope, commandRuns, threadCreate, presetMove, presetTarget, presetDecision, checkpointRead, finishOnDisconnect: releaseCreate !== undefined,
    ...(runCreated === undefined ? {} : { finishUntil: runCreated }),
    ...(options.auth === undefined ? {} : { presetReadable: (presetId: string) => principal === undefined ? Promise.resolve(false) : servePresetReadable(authOf(options, req), principal, presetId) }),
    // A mount that starts a Studio run itself (LangGraph, MCP, A2A) sends the same decision the Studio routes carry.
    ...(decidePreset === undefined ? {} : { presetDecisionFor: (verb: string, path: string, body: string | Uint8Array | undefined) =>
      decidePreset(options.auth === undefined ? undefined : authOf(options, req), principal, verb, path, body) }),
    ...request, req, res, ...(batchBody === undefined ? {} : { body: batchBody }), cors, principal, tokenAccepted: principal !== undefined, upstream, health: options.health,
    draining: options.draining, runtimeMetrics: runtimeMetrics.snapshot, publicOrigin: hostGatedRelative ? undefined : options.publicOrigin,
    ...(hostGatedRelative ? { relativeCardHint: () => relativeCardHint(options) } : {}), mounts: options.mounts ?? SERVE_MOUNTS,
    authHandlers: authConfigured(options), a2aExtensions: options.a2aExtensions,
    authorizeScoped: async (verb, path) => {
      if (principal === undefined || findOperation(verb.toLowerCase(), path) === undefined) return { refused: 403 };
      let scope: Readonly<Record<string, string>> | undefined;
      const refused = await authRefusal(authOf(options, req), authConfigured(options), verb, path, principal, undefined, value => { scope = value; });
      // A filter the policy cannot express as a scope (malformed, or on an unscopable list) refuses and still reports `scope: null`.
      return refused === undefined ? { scope } : { refused: refused.status ?? 403, ...(refused.filtered ? { scope: null } : {}) };
    },
    authorize: async (verb, path) => {
      if (principal === undefined || findOperation(verb.toLowerCase(), path) === undefined) return 403;
      const refused = await authRefusal(authOf(options, req), authConfigured(options), verb, path, principal);
      return refused === undefined ? undefined : refused.status ?? 403;
    },
    authorizeAction: async ({ operationId, resource, action }) => {
      if (principal === undefined) return 403;
      const decision = await decideServeRequest(authOf(options, req), { operationId, resource, action, method, pathname, principal });
      return decision.allow === true ? undefined : decision.status ?? 403;
    },
    decisionFilter: async ({ operationId, resource, action, method, pathname }) => {
      if (principal === undefined) return { refused: 403, filtered: false };
      try {
        const decision = await decideServeRequest(options.auth ?? SERVE_ALLOW_ALL, { operationId, resource, action, method, pathname, principal });
        // A LangGraph filter hides entries (their metadata is fixed and empty): the caller may search and read assistants, filtered.
        if (!decision.allow) {
          if (decision.reason !== SERVE_ENTRY_FILTER_REASON) return { refused: decision.status === 404 ? 404 : 403, filtered: false };
          // The run that names the entry is scoped by the caller's own stamp (the create decision), not by the assistants filter: the
          // entry is runnable only when that stamp satisfies the filter. A filter the stamp does not satisfy hides it, as an unknown assistant.
          const entryFilter = Object.hasOwn(decision, "entryFilter") ? decision.entryFilter : undefined;
          if (entryFilter === undefined) return { filtered: true, stampSatisfies: false };
          // A search lists the caller's presets by their own read decisions and needs no stamp: it does not ask the create handler.
          if (action !== "read") return { filtered: true };
          stampCheck ??= decideServeRequest(options.auth ?? SERVE_ALLOW_ALL, { operationId: "createThread", resource: "threads", action: "create", method: "POST", pathname: "/studio/v1/threads", principal, stampCheck: true });
          const create = await stampCheck;
          const stamp = create.allow && Object.hasOwn(create, "metadata") ? create.metadata : undefined;
          return { filtered: true, stampSatisfies: create.allow && serveStampSatisfiesFilter({ allow: true, filter: entryFilter, ...(stamp === undefined ? {} : { metadata: stamp }) }) };
        }
        return { filtered: Object.hasOwn(decision, "filter") && (decision as { filter?: unknown }).filter !== undefined, stampSatisfies: true };
      } catch { return { refused: 403, filtered: false }; }
    },
    sendJson: (status, value, headOnly, headers, mediaType) => sendJson(res, status, value, headOnly, headers, mediaType),
    sendError: (status, code, message, headers) => sendError(res, status, code, message, headers)
  });
  // x-api-key is the serve bearer on the LangGraph mount only; a dispatch credential never reaches dispatch admission there.
  const credential = langgraph ? langgraphCredential(req.headers) : undefined;
  const presented = credential === undefined ? (typeof req.headers.authorization === "string" ? req.headers.authorization : undefined)
    : credential === "refused" ? undefined : credential.authorization;
  const bearer = langgraph ? undefined : studioTokenFromAuthorization(req.headers.authorization);
  const dispatchError = (status: number) => {
    req.resume();
    const code = status === 400 ? "invalid_request" : status === 413 ? "body_too_large" : status === 409 ? "dispatch_credential_used" : status === 403 ? "dispatch_credential_scope" : "invalid_dispatch_credential";
    // A refused dispatch credential is a presented credential: its 401 carries the challenge the ordinary refused bearer gets
    // (RFC 6750 §3.1). Never CORS headers: a browser never dispatches (DI-4), so no dispatch answer is readable cross-origin.
    sendJson(res, status, { error: { code } }, false, status === 401 ? { "www-authenticate": serveRefusal401(true, options.authenticate !== undefined).challenge } : {});
  };
  // DI-4: a browser never dispatches. Refuse an Origin-bearing dispatch request before admission reads its body or consumes it.
  if (bearer?.startsWith("omega-dispatch.") && options.dispatch && Object.hasOwn(req.headers, "origin") && isDispatchPath(pathname)) { dispatchError(403); return; }
  // With no dispatch configured, a dispatch-shaped bearer is a token like any other: the serve token check refuses it with the
  // one presented-and-refused 401 of its mount (invalid_token, or with a project-auth hook the no-identity answer).
  const dispatch = bearer?.startsWith("omega-dispatch.") && options.dispatch ? await options.dispatch(bearer, req, pathname, () => readBounded(req, method === "GET" || method === "DELETE" ? 0 : BATCH_RESOLVE_BYTES)) : undefined;
  if (typeof dispatch === "number") { dispatchError(dispatch); return; }
  // Dispatch is server-to-server (EE ingress forwards it): a browser-originated dispatch request is refused before anything is consumed.
  if (dispatch !== undefined && Object.hasOwn(req.headers, "origin")) { dispatchError(403); return; }
  if (access === "public") {
    // `/health` stays public: only a valid serve token (a digest check, not logged) adds its activity count, and a
    // missing, wrong or expired token gets the same anonymous body (fi-security ruling on #9465).
    const healthPrincipal: ServePrincipal | undefined = mount.name === "health" && dispatch === undefined && tokenAccepted(presented) ? { kind: "token" } : undefined;
    await mount.handle(context({}, healthPrincipal)); return;
  }
  const decision = options.origins.decide(req);
  if (decision.kind === "refused") {
    req.resume();
    sendAdmissionError(403, "origin_forbidden", `Origin ${JSON.stringify(decision.origin)} is not this server or an allowed origin`);
    return;
  }
  const cors = dispatch === undefined && decision.kind === "cross" ? options.origins.corsHeaders(decision.origin) : {};
  if (method === "OPTIONS") {
    req.resume();
    if (decision.kind === "cross") options.origins.preflight(req, res, decision.origin);
    else sendAdmissionError(405, "method_not_allowed", "Only an allowed origin's preflight is answered");
    return;
  }
  if (dispatch !== undefined) {
    if (access !== "token" || mount.name !== dispatch.mount) { dispatchError(403); return; }
    batchBody = dispatch.body;
  }
  const principal: ServePrincipal | undefined = credential === "refused" ? undefined : dispatch?.principal ?? (options.authenticate === undefined
    ? (tokenAccepted(presented) ? { kind: "token" } : undefined)
    : (access === "token" ? await projectPrincipal(options.authenticate, { method, pathname, headers: req.headers }, req, tokenAccepted, platformAccepted, platformHeader) : undefined));
  if (access === "token" && principal === undefined) {
    req.resume();
    const refusal = serveRefusal401(credentialPresented(req.headers, langgraph), options.authenticate !== undefined);
    sendAdmissionError(401, refusal.code, refusal.message, { ...cors, "www-authenticate": refusal.challenge });
    return;
  }
  /** The decision a command's update or goto needs: updateThreadState on `threadId`; a refusal is one fixed 403 (no policy text). */
  const stateWriteAllowed = async (threadId: string | undefined): Promise<boolean> => {
    const decision = threadId === undefined || options.auth === undefined || principal === undefined ? { allow: false } : await decideServeRequest(options.auth, {
      ...serveActionOf("updateThreadState")!, operationId: "updateThreadState", method: "POST",
      pathname: `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, principal
    });
    if (!decision.allow) sendAdmissionError(403, "forbidden", "This command's state update is not permitted.", cors);
    return decision.allow;
  };
  // These front-owned writes, and a cron update, authorize in the cron mount (including its resource-hiding 404). A LangGraph cron route is judged on the Studio
  // method and path it was rewritten to, so it skips the front decision exactly where the direct Studio route does and nowhere else.
  const keyedCronWrite = (mount.name === "crons" || langgraphRoute?.route.delegate === "crons") && (method === "DELETE" || (method === "POST" && pathname.endsWith("/crons")));
  // Read before the run is authorized: a thread created after that decision is never created over or run on unchecked.
  const operationId = findOperation(method.toLowerCase(), pathname)?.operationId;
  let missingAtAuth = false, runThreadId = "";
  if (operationId !== undefined && MISSING_THREAD_WRITES.has(operationId)) {
    try { runThreadId = decodeURIComponent(pathname.split("/")[4] ?? ""); missingAtAuth = runThreadId !== "" && await options.threadExists?.(runThreadId) === false; }
    catch { /* Studio refuses the malformed path. */ }
  }
  // No operation, no decision, no forward: an unrecognized Studio API path is refused here with the 404 Studio itself gives,
  // so a variant only Studio's router would match never reaches it. A known path with another method stays Studio's 405.
  if (access === "token" && principal !== undefined && mount.name === "studio" && !langgraph && operationId === undefined
    && (/^\/studio\/v1(?:\/|$)/i.test(pathname.replace(/\/{2,}/g, "/")) || pathname.includes("//")) && !KNOWN_METHODS.some(known => findOperation(known, pathname) !== undefined)) {
    req.resume();
    sendAdmissionError(404, "not_found", "route not found", cors);
    return;
  }
  // POST /assistants names its entry in the body: read and translate it first, so the create is authorized per id as the entry's createPreset.
  let bodyRead = false;
  if (langgraphRoute?.route.pattern === "/assistants" && langgraphRoute.route.method === "POST" && access === "token" && principal !== undefined) {
    const admitted = await langgraphAdmission(req, langgraphRoute, new URLSearchParams(), limit => readBounded(req, limit));
    if ("refused" in admitted) { req.resume(); fail(admitted.refused, "invalid_request", "", cors, admitted.reason); return; }
    LANGGRAPH_ADMISSIONS.set(req, admitted);
    if (admitted.studioPath !== undefined) pathname = admitted.studioPath;
    if (admitted.body !== undefined) batchBody = Buffer.from(JSON.stringify(admitted.body), "utf8");
    bodyRead = true;
  }
  // A LangGraph cron route skips the front decision exactly where its Studio route does (keyedCronWrite, on the translated method and path);
  // search and count keep the front decision the direct route gets, and an update skips it as the direct update does. The crons mount
  // authorizes every operation itself either way.
  if (access === "token" && principal !== undefined && !keyedCronWrite && !((mount.name === "crons" || langgraphRoute?.route.delegate === "crons") && method === "PATCH")) {
    let refusal = await authRefusal(authOf(options, req), authConfigured(options), method, pathname, principal, stamp => { threadStamp = stamp; }, scope => { threadScope = scope; }, scope => { projectScope = scope; });
    // GET /assistants/{id} and POST /assistants/{id}/versions read a preset, else an entry (the implicit assistant): a policy that denies the preset read but allows the entry read still answers them.
    if (refusal !== undefined && langgraphRoute !== undefined && (langgraphRoute.route.pattern === "/assistants/{assistant_id}" || langgraphRoute.route.pattern === "/assistants/{assistant_id}/versions") && method === "GET") {
      const entry = await authRefusal(authOf(options, req), authConfigured(options), method, `/studio/v1/entries/${encodeURIComponent(langgraphRoute.params.assistant_id!)}`, principal, () => undefined, () => undefined);
      if (entry === undefined) refusal = undefined;
    }
    // GET /assistants/{id}/graph, /schemas and /subgraphs authorize the entry the id names; a PRESET id is not an entry id, so when that
    // refuses, the preset read (the mount's first read) is the front's decision. The mount then authorizes the preset's real entry itself.
    if (refusal !== undefined && langgraphRoute !== undefined && ["/assistants/{assistant_id}/graph", "/assistants/{assistant_id}/schemas", "/assistants/{assistant_id}/subgraphs", "/assistants/{assistant_id}/subgraphs/{namespace}"].includes(langgraphRoute.route.pattern)) {
      const preset = await authRefusal(authOf(options, req), authConfigured(options), "GET", `/studio/v1/presets/${encodeURIComponent(langgraphRoute.params.assistant_id!)}`, principal, () => undefined, () => undefined);
      if (preset === undefined) refusal = undefined;
    }
    // POST /assistants/search and /count read the entry list, which a LangGraph filter empties of entries but not of presets: the
    // mount lists the presets (each authorized, scoped by stamp) and leaves the entries out.
    if (refusal?.reason === SERVE_ENTRY_FILTER_REASON && langgraphRoute !== undefined && (langgraphRoute.route.pattern === "/assistants/search" || langgraphRoute.route.pattern === "/assistants/count")) refusal = undefined;
    // A chat rerun also retries the reply on its original thread. Decide that route before Studio reads history or replays a key.
    if (refusal === undefined && options.auth !== undefined && operationId === "rerunRun" && options.chatRerunThreadOf !== undefined) {
      try {
        const runId = decodeURIComponent(pathname.split("/")[4] ?? "");
        const threadId = await options.chatRerunThreadOf(runId);
        if (typeof threadId === "string") refusal = await authRefusal(authOf(options, req), authConfigured(options), "POST",
          `/studio/v1/threads/${encodeURIComponent(threadId)}/chat/replies/${encodeURIComponent(runId)}/retry`, principal);
        else if (threadId === undefined && req.headers["idempotency-key"] !== undefined) {
          // A cached answer can outlive its source. It cannot be replayed without enough data to authorize it.
          refusal = { status: 404, reason: "The rerun source is unavailable." };
        }
      } catch {
        refusal = { status: 403, reason: "Resource authorization unavailable." };
      }
    }
    if (refusal !== undefined) {
      req.resume();
      sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors, refusal.details);
      return;
    }
  }
  // A LangGraph body and query are read and translated once, after the request is authorized and before any branch below
  // reads a Studio body: those branches then see the translated Studio body (a create's caller id, a run's ifNotExists).
  if (langgraphRoute !== undefined && access === "token" && principal !== undefined && !bodyRead) {
    let search: URLSearchParams;
    try { search = new URL(url ?? "/", "http://agent-server.invalid").searchParams; } catch { search = new URLSearchParams(); }
    const admitted = await langgraphAdmission(req, langgraphRoute, search, limit => readBounded(req, limit));
    if ("refused" in admitted) { req.resume(); fail(admitted.refused, "invalid_request", "", cors, admitted.reason); return; }
    LANGGRAPH_ADMISSIONS.set(req, admitted);
    if (admitted.body !== undefined) batchBody = Buffer.from(JSON.stringify(admitted.body), "utf8");
    bodyRead = true;
  }
  // Token mode has one deployment identity and keeps its existing keys, as does the platform's one service identity. User identities
  // come only from authentication, never receipt actors, client headers or mutable principal attributes.
  // Returns false when it refused the request. Runs once: a create runs it before thread-dependent work.
  let keyScoped = false;
  const scopeIdempotencyKey = (): boolean => {
    if (keyScoped) return true;
    keyScoped = true;
    if ((mount.name === "studio" || langgraph || keyedCronWrite) && principal !== undefined && principal.kind !== "token" && principal.kind !== "service") {
      const header = req.headers["idempotency-key"];
      if (header !== undefined) {
        const key = Array.isArray(header) ? header.join(",") : header;
        // Match Studio's original-key contract before hashing; even a 255-character key stays valid.
        if (!/^[\x21-\x7e]{1,255}$/.test(key)) {
          req.resume();
          if (langgraph) { fail(400, "invalid_request", "", cors); return false; }
          sendJson(res, 400, { error: { code: "invalid_request",
            message: "Idempotency-Key must be 1 to 255 visible ASCII characters", details: { header: "idempotency-key" } } }, false, cors);
          return false;
        }
        // A dispatch subject is local to its verified tenant; ordinary user keys keep their original bytes.
        originalIdempotencyKeys.set(req, key);
        // The scope this request's decision gave (its filter, and the stamp of a stamping operation) is part of the namespace, so one principal
        // whose handler gives different scopes does not replay one scope's answer in another. A cron write is decided by the crons mount, not here.
        req.headers["idempotency-key"] = principalIdempotencyKey(principal.id, key, dispatch?.tenant, keyedCronWrite ? undefined : { filter: threadScope, stamp: threadStamp });
      }
    }
    return true;
  };
  try {
    // Bounded in-flight concurrency admission control (C1272 / C1192): shed excess run-starting
    // requests promptly before body reads, locks, or upstream work when the replica is at capacity.
    // `/health` (public) and read/cancel endpoints are never shed; draining still returns `server_closing`.
    const runStartingRequest = startsRun(method, pathname);
    if (runStartingRequest && !options.draining()) {
      releaseOverload = overloadGate.tryAcquire();
      if (releaseOverload === undefined) {
        req.resume();
        fail(
          429,
          "server_overloaded",
          "This agent server is at maximum concurrent run capacity; retry after the Retry-After interval.",
          {
            ...cors,
            ...overloadHeaders(),
            ...(req.complete ? {} : { connection: "close" })
          }
        );
        return;
      }
      if (Object.hasOwn(options, "onActivity")) {
        try { options.onActivity?.(); } catch { /* activity hooks never fail requests */ }
      }
    } else if (mount.name === "memories" && Object.hasOwn(options, "onActivity")) {
      try { options.onActivity?.(); } catch { /* activity hooks never fail requests */ }
    }
    // A caller-id create takes the id's lock whenever existence is known, policy or not: a creating run of the id takes it too.
    if (access === "token" && principal !== undefined && (options.auth !== undefined || options.threadExists !== undefined)
      && findOperation(method.toLowerCase(), pathname)?.operationId === "createThread") {
      // The key is refused or scoped before any thread-dependent work, as it is for every other request.
      if (!scopeIdempotencyKey()) return;
      // Preserve the exact body for Studio's validation/idempotency. Only a persisted caller id needs a read decision.
      const read = bodyRead ? batchBody ?? Buffer.alloc(0) : await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { fail(413, "body_too_large", "The thread create body is too large.", cors); return; }
      batchBody = read;
      let threadId: string | undefined;
      try {
        const parsed = parseStudioThreadCreate(JSON.parse(read.toString("utf8")));
        if (Object.hasOwn(parsed, "threadId")) threadId = parsed.threadId;
      }
      catch { /* Studio returns the ordinary validation error; malformed bodies grant no read scope. */ }
      if (threadId !== undefined) {
        releaseCreate = await acquireThreadCreate(threadCreates, threadId, res);
        if (releaseCreate === undefined || res.destroyed) return;
      }
      if (threadId !== undefined && options.auth !== undefined && await options.threadExists?.(threadId)) {
        let scope: Readonly<Record<string, string>> | undefined;
        // A failing read policy leaves no scope, so Studio answers the usual thread_exists: no 500, no policy text.
        const ask = () => authRefusal(options.auth!, true, "GET", `/studio/v1/threads/${encodeURIComponent(threadId!)}`, principal,
          undefined, value => { scope = value; });
        const refused = await ask().catch(() => ({ status: 404, reason: "The read policy failed." } as const));
        // The same bound adapter as GET resolves persisted metadata. Refusals disclose neither policy text nor the view.
        // Missing scope remains fail-closed; {} records an explicit, unfiltered read allow through the trusted proxy.
        threadScope = refused === undefined ? scope ?? Object.create(null) as Readonly<Record<string, string>> : undefined;
      }
    }
    if (access === "token" && principal !== undefined && missingAtAuth) {
      // A run on a thread missing when it was authorized may create it (ifNotExists create) only if it also passes
      // threads:create, stamp included; Studio then creates it only with this decision and refuses a thread that appeared.
      // A state update or a seed never creates: like a run that does not create, it is re-decided against a thread that
      // appeared while its body arrived, under the id's lock, so no other caller's create lands between that decision and Studio's write.
      if (!scopeIdempotencyKey()) return;
      // A thread that appeared while this run waited: the run is an ordinary run on it, authorized against it as one.
      const authorizedOnExisting = async (): Promise<boolean> => {
        threadStamp = undefined; threadScope = undefined; projectScope = undefined;
        const refusal = await authRefusal(authOf(options, req), authConfigured(options), method, pathname, principal, stamp => { threadStamp = stamp; }, scope => { threadScope = scope; }, scope => { projectScope = scope; });
        if (refusal === undefined) return true;
        sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors);
        return false;
      };
      const read = bodyRead ? batchBody ?? Buffer.alloc(0) : await readBounded(req, STUDIO_DEFAULT_MAX_BODY_BYTES);
      if (read === undefined) {
        req.resume();
        // A body this front cannot read cannot ask to create: an unknown thread is Studio's 404, as Studio answers it.
        if (await options.threadExists?.(runThreadId) === false) {
          if (langgraph) fail(404, "thread_not_found", "No thread has this id", cors);
          else sendJson(res, 404, { error: { code: "thread_not_found", message: `No thread has the id ${JSON.stringify(runThreadId)}`, details: { threadId: runThreadId } } }, false, cors);
          return;
        }
        // The thread appeared while the body arrived: only a caller authorized on it learns more than the policy's refusal.
        if (!await authorizedOnExisting()) return;
        fail(413, "body_too_large", `request body exceeds ${STUDIO_DEFAULT_MAX_BODY_BYTES} bytes`, cors); return;
      }
      batchBody = read;
      let creates = false;
      try { const parsed: unknown = JSON.parse(read.toString("utf8")); creates = (operationId === "createThreadRun" || operationId === "createThreadRunStream") && isJsonObject(parsed) && Object.hasOwn(parsed, "ifNotExists") && parsed.ifNotExists === "create"; }
      catch { /* Studio returns the ordinary validation error. */ }
      if (creates) {
        // The per-id lock caller-id createThread holds, taken once the body is in: a create and a creating run of one id
        // never decide against each other. Held until the thread exists or the answer ends.
        const granted = await acquireThreadCreate(threadCreates, runThreadId, res);
        if (granted === undefined || res.destroyed) { granted?.(); return; }
        ({ release: releaseRunCreate, released: runCreated } = releasedOnceCreated(granted, () => options.threadExists?.(runThreadId)));
        if (await options.threadExists?.(runThreadId) === true) {
          releaseRunCreate();
          releaseRunCreate = undefined; runCreated = undefined;
          creates = false;
          if (!await authorizedOnExisting()) return;
        }
      }
      else {
        // Not a create: a run authorized against a missing thread is re-authorized against one that appeared while its
        // body arrived. Holding the id's lock until its answer ends, no create of the id lands between here and Studio.
        const granted = await acquireThreadCreate(threadCreates, runThreadId, res);
        if (granted === undefined || res.destroyed) { granted?.(); return; }
        // A client that leaves still keeps the lock until Studio has answered the forwarded run.
        ({ release: releaseRunCreate, released: runCreated } = releasedOnceCreated(granted));
        if (await options.threadExists?.(runThreadId) === true) {
          releaseRunCreate();
          releaseRunCreate = undefined; runCreated = undefined;
          if (!await authorizedOnExisting()) return;
        }
      }
      if (creates) {
        const refusal = await authRefusal(authOf(options, req), authConfigured(options), "POST", "/studio/v1/threads", principal, stamp => { threadStamp = stamp; });
        if (refusal !== undefined) {
          sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors);
          return;
        }
        threadCreate = true;
      }
    }
    if (access === "token" && principal !== undefined && options.auth !== undefined
      && (operationId === "createPresetVersion" || operationId === "activatePresetVersion")) {
      // A version or an activation that moves a preset to another entry makes it a preset of that entry: the caller
      // needs the create decision there (createPreset), as for a new preset of that entry.
      const read = batchBody ?? await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { sendError(res, 413, "body_too_large", `A preset version body is at most ${BATCH_RESOLVE_BYTES} bytes.`, cors); return; }
      batchBody = read; // Not reserialized: Studio validates these exact bytes.
      let presetId: string | undefined;
      try { presetId = decodeURIComponent(pathname.split("/")[4] ?? ""); } catch { /* Studio refuses the malformed path. */ }
      const version = ownJsonValue(read, "version");
      const target = presetId === undefined ? undefined : operationId === "createPresetVersion" ? ownJsonText(read, "entryId")
        : Number.isSafeInteger(version) ? options.presetEntryOf?.(presetId, version as number) : undefined;
      const current = presetId === undefined ? undefined : options.presetEntryOf?.(presetId);
      // Studio checks the move against the preset as it is when it answers: a move to any entry but the one decided
      // here (none, when it was not a move at this point) is refused there.
      presetMove = "";
      if (target !== undefined && current !== undefined && target !== current) {
        const refusal = await authRefusal(options.auth, true, "POST", `/studio/v1/entries/${encodeURIComponent(target)}/presets`, principal);
        if (refusal !== undefined) { sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors); return; }
        presetMove = target;
      }
    }
    if (access === "token" && principal !== undefined && (operationId === "createThreadRun" || operationId === "createThreadRunStream"
      || operationId === "updateThreadState" || operationId === "forkRun")) {
      // A run, a state update or a fork that starts from a checkpoint copies that checkpoint's state, so it also needs the
      // thread-read decision. Studio decides which checkpoint is the thread's head (that one is an ordinary write) and
      // refuses any other without it, before anything is read or copied.
      if (options.auth === undefined) checkpointRead = "allowed";
      else if (batchBody !== undefined || Number(req.headers["content-length"] ?? Infinity) <= BATCH_RESOLVE_BYTES) {
        const read = batchBody ?? await readBounded(req, BATCH_RESOLVE_BYTES);
        if (read === undefined) { sendError(res, 413, "body_too_large", "A run body is at most 1 MiB here.", cors); return; }
        batchBody = read; // Never reserialized: Studio validates these exact bytes.
        let names = false;
        try { const parsed: unknown = JSON.parse(read.toString("utf8")); names = isJsonObject(parsed) && Object.hasOwn(parsed, "checkpointId"); }
        catch { /* Studio returns the ordinary validation error. */ }
        if (names) {
          // A fork names a run: the thread is the one that run is on (a run on no thread has no thread state to read).
          let id: string | undefined = pathname.split("/")[4] ?? "";
          if (operationId === "forkRun") {
            let runId = "";
            try { runId = decodeURIComponent(id); } catch { /* A malformed id is Studio's refusal. */ }
            const threadId = await options.runThreadOf?.(runId);
            id = threadId === undefined ? undefined : encodeURIComponent(threadId);
          }
          if (id !== undefined) {
            // The same decision as GET of the thread's state; a policy that fails refuses, and its text is never shown.
            const refusal = await authRefusal(options.auth, true, "GET", `/studio/v1/threads/${id}/state`, principal).catch(() => ({ status: 403 as const }));
            checkpointRead = refusal === undefined ? "allowed" : refusal.status;
          }
        }
      }
    }
    if (access === "token" && principal !== undefined && (operationId === "createRun" || operationId === "createRunStream" || operationId === "createRunBatch") &&
      (batchBody !== undefined || Number(req.headers["content-length"] ?? Infinity) <= BATCH_RESOLVE_BYTES)) {
      // A stateless run that keeps its thread (onCompletion keep) creates one, so it passes threads:create, stamp included,
      // as a creating thread run does; Studio creates it only with this decision. A body not read here (chunked, or over
      // 1 MiB) cannot be a keep: Studio refuses it up front (run-start.ts assertKeepDecided), never creating a thread unchecked.
      if (!scopeIdempotencyKey()) return;
      // A dispatch credential's body was read already (above): use it, never read the request twice.
      const read = batchBody ?? await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { sendError(res, 413, "body_too_large", "A run body is at most 1 MiB here.", cors); return; }
      batchBody = read;
      let keeps = false;
      try {
        const parsed: unknown = JSON.parse(read.toString("utf8"));
        const items = operationId === "createRunBatch" ? (isJsonObject(parsed) && Array.isArray(parsed.runs) ? parsed.runs : []) : [parsed];
        keeps = items.some(item => isJsonObject(item) && Object.hasOwn(item, "onCompletion") && item.onCompletion === "keep");
      }
      catch { /* Studio returns the ordinary validation error. */ }
      if (keeps) {
        const refusal = await authRefusal(authOf(options, req), authConfigured(options), "POST", "/studio/v1/threads", principal, stamp => { threadStamp = stamp; });
        if (refusal !== undefined) {
          sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors);
          return;
        }
        threadCreate = true;
      }
    }
    if (access === "token" && principal !== undefined && findOperation(method.toLowerCase(), pathname)?.operationId === "resolveInterrupts") {
      // One run's interrupts in one resume: every id is authorized as its own resolve before anything is forwarded.
      const read = await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { sendError(res, 413, "payload_too_large", `A batch resolve body is at most ${BATCH_RESOLVE_BYTES} bytes.`, cors); return; }
      const ids = batchInterruptIds(read);
      if (typeof ids === "string") { sendError(res, 400, "invalid_request", ids, cors); return; }
      for (const id of new Set(ids)) {
        const refusal = await authRefusal(authOf(options, req), authConfigured(options), "POST", `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, principal);
        if (refusal !== undefined) { sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors); return; }
      }
      batchBody = read;
    }
    const resolving = findOperation(method.toLowerCase(), pathname)?.operationId;
    if (access === "token" && principal !== undefined && (resolving === "resolveInterrupt" || resolving === "resolveInterrupts")) {
      // An `update` also needs updateThreadState's permission, per interrupt; a refusal is one fixed 403 (no policy text).
      batchBody ??= await readBounded(req, BATCH_RESOLVE_BYTES); // Never reserialized: Studio validates these exact bytes.
      if (batchBody === undefined) { sendError(res, 413, "payload_too_large", `A resolve body is at most ${BATCH_RESOLVE_BYTES} bytes.`, cors); return; }
      for (const interruptId of updatedInterruptIds(batchBody, pathname, resolving === "resolveInterrupts")) {
        // Decided exactly as the state write itself: updateThreadState on the interrupt's thread (no thread: no state to write).
        const threadId = await options.interruptThreadOf?.(interruptId);
        const decision = threadId === undefined ? { allow: false } : await decideServeRequest(authOf(options, req), {
          ...serveActionOf("updateThreadState")!, operationId: "updateThreadState", method: "POST",
          pathname: `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, principal
        });
        if (!decision.allow) { sendAdmissionError(403, "forbidden", "This decision's state update is not permitted.", cors); return; }
      }
    }
    if (access === "token" && principal !== undefined && findOperation(method.toLowerCase(), pathname)?.operationId === "cancelRuns") {
      // On the LangGraph wire the admission already read and translated the body (batchBody); read the stream only for Studio's own route.
      const read = batchBody ?? await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { fail(413, "payload_too_large", "Batch cancel body exceeds 1 MiB.", cors); return; }
      let body: ReturnType<typeof parseStudioBulkCancelRequest>;
      try { body = parseStudioBulkCancelRequest(JSON.parse(read.toString("utf8"))); }
      catch (error) {
        if (langgraph) { fail(422, "invalid_request", "", cors); return; }
        sendJson(res, 400, { error: { code: "invalid_request", message: error instanceof StudioProtocolError ? error.message : "The body is not JSON.",
          details: error instanceof StudioProtocolError ? error.details : { path: "$" } } }, false, cors); return;
      }
      const targets = "runIds" in body ? body.runIds.map(id => ({ id, method: "POST", path: `/studio/v1/runs/${encodeURIComponent(id)}/cancel`, resource: "run" }))
        : [{ id: body.threadId, method: "GET", path: `/studio/v1/threads/${encodeURIComponent(body.threadId)}/runs`, resource: "thread" }];
      for (const target of targets) {
        const refusal = await authRefusal(authOf(options, req), authConfigured(options), target.method, target.path, principal);
        if (refusal !== undefined) { fail(404, "not_found", `${target.resource} ${target.id} was not found`, cors); return; }
      }
      batchBody = read; // Never reserialize: the authorized selector and upstream request are the same bytes.
    }
    if (access === "token" && principal !== undefined && options.auth !== undefined && (operationId === "createThreadRun" || operationId === "createThreadRunStream")) {
      // A body with LangGraph's command resumes the thread's waiting run instead of starting one: it is authorized as resumeRun
      // on each run it could resume, and its update, or its goto (which can move control to any declared node), as updateThreadState
      // on the thread, as resolving an interrupt with an update is.
      // Not reserialized: Studio validates these exact bytes. Read under Studio's own bound for the route, so auth on and off agree.
      batchBody ??= await readBounded(req, STUDIO_DEFAULT_MAX_BODY_BYTES);
      if (batchBody === undefined) { sendError(res, 413, "body_too_large", `request body exceeds ${STUDIO_DEFAULT_MAX_BODY_BYTES} bytes`, cors); return; }
      const command = runCommandOf(batchBody);
      if (command !== undefined) {
        const runs = await options.threadCommandRunsOf?.(runThreadId);
        if (runs === undefined) { sendAdmissionError(403, "forbidden", "This run command is not permitted.", cors); return; }
        for (const runId of runs) {
          const refusal = await authRefusal(options.auth, true, "POST", `/studio/v1/runs/${encodeURIComponent(runId)}/resume`, principal);
          if (refusal !== undefined) { sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors); return; }
        }
        // Studio takes the command on one of these runs only: a run created and paused after this check is refused there.
        commandRuns = runs;
        if ((command.update || command.goto || command.unreadable) && !await stateWriteAllowed(runThreadId)) return;
      }
    }
    if (access === "token" && principal !== undefined && options.auth !== undefined && operationId === "resumeRun") {
      // A run's own resume carries the same command in its body, so its update or goto is decided the same way: updateThreadState on
      // the run's thread in addition to resumeRun, whichever route the command arrives on. A run on no thread has no state to write.
      batchBody ??= await readBounded(req, BATCH_RESOLVE_BYTES); // Never reserialized: Studio validates these exact bytes.
      if (batchBody === undefined) { sendError(res, 413, "body_too_large", `A resume body is at most ${BATCH_RESOLVE_BYTES} bytes.`, cors); return; }
      const command = runCommandOf(batchBody);
      if (command !== undefined && (command.update || command.goto || command.unreadable)) {
        let runId = "";
        try { runId = decodeURIComponent(pathname.split("/")[4] ?? ""); } catch { /* An undecodable id has no thread: refused below. */ }
        if (!await stateWriteAllowed(runId === "" ? undefined : await options.runThreadOf?.(runId))) return;
      }
    }
    if (access === "token" && principal !== undefined && options.auth !== undefined && operationId === "addDatasetRow") {
      // A row kept from a step copies that run's input and answer: the run is read as its preview reads it (runs:read
      // with the run's owner), before Studio reads the run or writes the row, and refused the same way.
      const read = batchBody ?? await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { sendError(res, 413, "body_too_large", `request body exceeds ${BATCH_RESOLVE_BYTES} bytes`, cors); return; }
      batchBody = read;
      const runId = datasetRowStepRunId(read);
      if (runId !== undefined) {
        const path = `/studio/v1/runs/${encodeURIComponent(runId)}/test-row`;
        // The preview's operation is the one that decides; if it cannot be resolved the row is refused, never allowed.
        const refusal = findOperation("get", path)?.operationId === "previewDatasetRow"
          ? await authRefusal(options.auth, true, "GET", path, principal)
          : { status: 403 as const, reason: "This row cannot be authorized." };
        if (refusal !== undefined) {
          sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors);
          return;
        }
      }
    }
    if (access === "token" && principal !== undefined && options.auth !== undefined && operationId === "createPreset") {
      // A new preset made the default changes the entry's default for everyone: it passes the entry decision setDefaultPreset uses,
      // and is refused as that route refuses it.
      const read = batchBody ?? await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { sendError(res, 413, "body_too_large", `request body exceeds ${BATCH_RESOLVE_BYTES} bytes`, cors); return; }
      batchBody = read;
      if (ownJsonValue(read, "default") === true) {
        const refusal = await authRefusal(options.auth, true, "POST", `${pathname}/default`, principal);
        if (refusal !== undefined) { sendAdmissionError(refusal.status, refusal.code ?? (refusal.status === 404 ? "not_found" : "forbidden"), refusal.reason, cors); return; }
      }
    }
    if (access === "token" && principal !== undefined && options.auth !== undefined && operationId === "setDefaultPreset") {
      // The entry decision above does not name the preset. The target is read (getPreset) and updated (updatePreset) as those
      // routes decide them; the request goes on to Studio with that decision, and a caller who may not do both gets the
      // unknown-preset 404 from Studio, the same route and the same bytes as for an unknown id.
      const read = batchBody ?? await readBounded(req, BATCH_RESOLVE_BYTES);
      if (read === undefined) { sendError(res, 413, "body_too_large", `request body exceeds ${BATCH_RESOLVE_BYTES} bytes`, cors); return; }
      batchBody = read;
      const presetId = defaultPresetTarget(read);
      if (presetId !== undefined) {
        const path = `/studio/v1/presets/${encodeURIComponent(presetId)}`;
        const [reading, updating] = [await authRefusal(options.auth, true, "GET", path, principal), await authRefusal(options.auth, true, "PATCH", path, principal)];
        // Both decisions are always asked, and a refusal travels to Studio, which answers it as it answers an unknown id.
        presetTarget = reading === undefined && updating === undefined;
      }
    }
    // A managed revision behind the front (options.admission is set only for one) that stops admitting work has a successor to retry
    // against: it refuses a new, unticketed start and closes the connection, so the caller's next request is a new connection, which the
    // front routes to the live revision, and the retry is immediate. A plain server shutting down has no such successor and keeps its
    // longer wait. The refusal comes before the body is read, a ticket is taken or anything is forwarded.
    const closingHeaders = (): Record<string, string> => ({ ...cors, "retry-after": "0", connection: "close" });
    const managedRevision = Object.hasOwn(options, "admission") && options.admission !== undefined;
    const stopping = Object.hasOwn(options, "stopping") ? options.stopping : undefined;
    const holdMs = Object.hasOwn(options, "closingHoldMs") && typeof options.closingHoldMs === "number" ? options.closingHoldMs : DEFAULT_CLOSING_HOLD_MS;
    // A revision loses admission to its successor before the deployment's port leads there: the front is retargeted next, and
    // only then is this revision stopped. So a managed revision that knows when it is stopping holds the start (body unread)
    // until it is, and the immediate retry its refusal asks for reaches the successor. Held past the stop window, the refusal
    // asks for the plain longer wait instead. A caller that leaves while held gets nothing.
    const releaseOverloadSlot = (): void => {
      const release = releaseOverload;
      releaseOverload = undefined;
      release?.();
    };
    const refuseClosing = async (): Promise<void> => {
      // A request parked while draining/closing has not started a run and must not occupy an overload concurrency slot.
      releaseOverloadSlot();
      if (managedRevision && stopping !== undefined) {
        const started = Date.now();
        while (!stopping()) {
          if ((req.destroyed && !req.complete) || res.destroyed) return;
          if (Date.now() - started >= holdMs) {
            req.resume();
            fail(503, "server_closing", "This agent server is shutting down and starts no new runs; retry against its replacement.", { ...cors, "retry-after": "5", connection: "close" });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      req.resume();
      fail(503, "server_closing", "This agent server is shutting down and starts no new runs; retry against its replacement.",
        managedRevision ? closingHeaders() : { ...cors, "retry-after": "5" });
    };
    // A LangGraph thread create with supersteps seeds the thread it makes (seedThread): refused and ticketed as the /seed route is, before the create.
    const seedingCreate = langgraph && LANGGRAPH_ADMISSIONS.get(req)?.seed !== undefined;
    if (options.draining() && (dispatch !== undefined || startsRun(method, pathname) || seedingCreate)) {
      await refuseClosing();
      return;
    }
    if (seedingCreate && releaseOverload === undefined) {
      releaseOverload = overloadGate.tryAcquire();
      if (releaseOverload === undefined) {
        req.resume();
        fail(
          429,
          "server_overloaded",
          "This agent server is at maximum concurrent run capacity; retry after the Retry-After interval.",
          { ...cors, ...overloadHeaders() }
        );
        return;
      }
      if (Object.hasOwn(options, "onActivity")) {
        try { options.onActivity?.(); } catch { /* activity hooks never fail requests */ }
      }
    }
    if (mount.name === "studio" && decidePreset !== undefined && operationId !== undefined && PRESET_DECISION_OPERATIONS.has(operationId)) {
      // A caller who may not read a preset's details cannot run with it: the run's own views would hand those details back. The
      // front decides read on the one preset each run uses and Studio checks it is that preset; a hidden one is answered as an
      // unknown id (same status, code, message and body), so nothing says it exists. Every run start carries the decision.
      const read = batchBody ?? await readBounded(req, STUDIO_DEFAULT_MAX_BODY_BYTES);
      if (read === undefined) { sendError(res, 413, "body_too_large", `request body exceeds ${STUDIO_DEFAULT_MAX_BODY_BYTES} bytes`, cors); return; }
      batchBody = read; // Not reserialized: Studio validates these exact bytes.
      presetDecision = await decidePreset(options.auth === undefined ? undefined : authOf(options, req), principal, method, pathname, read);
    }
    if (!scopeIdempotencyKey()) return;
    // Built here, after authentication, authorization and key scoping, from the principal alone: a bridge run's verified user.
    if (access === "token" && mount.name === "studio") admitServeAuthUser(req, principal, options.authUserEmail === true);
    if (access === "token" && principal !== undefined) serveAskPrincipals.set(req, serveAskPrincipal(principal, dispatch?.scope));
    const status = dispatch?.consume(); // Last front-admission step, before invoking any mount or middleware.
    if (status) { dispatchError(status); return; }
    const admission = Object.hasOwn(options, "admission") ? options.admission : undefined;
    for (const name of admission === undefined ? [] : REVISION_STRIP_HEADERS) delete req.headers[name]; // never a caller's ticket
    const inbox = dispatch?.op === "listInterrupts" || dispatch?.op === "resolveInterrupt";
    let ticket: string | undefined;
    if (admission !== undefined && (mount.name === "studio" || langgraph) && !inbox && (dispatch !== undefined || startsRun(method, pathname) || seedingCreate)) {
      // No body is forwarded before a ticket: while a switch holds its barrier the request waits here, its body unread.
      const notifyAdmissionLost = (): void => {
        if (Object.hasOwn(options, "onAdmissionLost")) {
          try { options.onAdmissionLost?.(); } catch { /* loss hooks never fail request handling */ }
        }
      };
      let releasedForSwitch = false;
      for (let waited = 0; ticket === undefined; waited += 100) {
        if ((req.destroyed && !req.complete) || res.destroyed) return; // the caller left while held (a fully read body, e.g. a dispatch body hash, also reads as destroyed): no ticket, nothing forwarded
        if (options.draining()) { await refuseClosing(); return; }
        let issued: string;
        try { issued = await admission.issue(); } catch (error) {
          if (error instanceof Error && error.message === "Revision ownership lost") notifyAdmissionLost();
          await refuseClosing();
          return;
        } // only confirmed ownership loss triggers draining; transient store errors keep per-request 503
        if (issued !== "switching") ticket = issued;
        else if (waited >= 30_000) { releaseOverloadSlot(); req.resume(); fail(503, "revision_switching", "A new revision is being admitted; retry this request.", { ...cors, "retry-after": "1" }); return; }
        else {
          // Do not hold a concurrency slot while paused on a revision-switch barrier; otherwise steady traffic trips 429 during cutover.
          if (releaseOverload !== undefined) {
            releaseOverloadSlot();
            releasedForSwitch = true;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      if (releasedForSwitch && releaseOverload === undefined && (runStartingRequest || seedingCreate)) {
        releaseOverload = overloadGate.tryAcquire();
        if (releaseOverload === undefined) {
          try { void Promise.resolve(admission.settle(ticket, false)).catch(() => undefined); } catch { /* best-effort settle */ }
          req.resume();
          fail(
            429,
            "server_overloaded",
            "This agent server is at maximum concurrent run capacity; retry after the Retry-After interval.",
            {
              ...cors,
              ...overloadHeaders(),
              ...(req.complete ? {} : { connection: "close" })
            }
          );
          return;
        }
      }
      req.headers[REVISION_TICKET_HEADER] = ticket;
    }
    // Project middleware wraps the built-in Studio operations, including the ones a LangGraph route is admitted as.
    const middleware = access === "token" && (mount.name === "studio" || langgraph)
      ? (options.mounts ?? SERVE_MOUNTS).find(candidate => Object.hasOwn(candidate, "wrapBuiltin")) : undefined;
    // Every answer of the default-preset route (success, unknown preset, refused) carries the front's own two headers, so the answers differ in nothing a caller can read.
    const answerHeaders = operationId === "setDefaultPreset" ? { ...OWN_HEADERS, ...cors } : cors;
    const answered = dispatch === undefined || inbox ? context(answerHeaders, principal) : { ...context(answerHeaders, principal),
      // A non-stream start answers only once its run stops: keep reading upstream so the start is recorded even if the caller leaves.
      ...(dispatch.op === "createRun" || dispatch.op === "createThreadRun" ? { finishOnDisconnect: true } : {}),
      onUpstreamResponse: (status: number, headers: IncomingHttpHeaders) => {
        // The run start record: the server's own Location for this admitted start, never a caller-supplied id or a replay of another's start.
        // P3-2: the thread form counts too, only for the thread the credential named.
        const location = /^\/studio\/v1\/(?:threads\/([^/?]+)\/)?runs\/([^/?]+)$/.exec(typeof headers.location === "string" ? headers.location : "");
        if (status >= 200 && status < 300 && location && headers["idempotent-replayed"] === undefined) {
          try {
            if (location[1] === undefined || decodeURIComponent(location[1]) === dispatch.thread) dispatch.recordStart(decodeURIComponent(location[2]!));
          } catch { /* Not owned: fail closed. */ }
        }
      } };
    // Studio's answer settles the ticket; no answer (a lost connection) leaves it pending: acceptance is uncertain, never retried.
    const admitted = ticket === undefined ? answered : { ...answered, onUpstreamResponse: (status: number, headers: IncomingHttpHeaders) => {
      try { void Promise.resolve(admission!.settle(ticket!, status >= 200 && status < 300)).catch(() => undefined); } catch { /* stays pending */ }
      if (Object.hasOwn(answered, "onUpstreamResponse")) answered.onUpstreamResponse?.(status, headers);
    } };
    let forwarded = false;
    const handle = () => { forwarded = true; return inbox ? dispatchInbox(res, options.upstream, dispatch!, req, pathname, threadScope) : mount.handle(admitted); };
    try {
      if (middleware?.wrapBuiltin) await middleware.wrapBuiltin(admitted, handle);
      else await handle();
    } finally {
      if (ticket !== undefined && !forwarded) try { void Promise.resolve(admission!.settle(ticket, false)).catch(() => undefined); } catch { /* stays pending */ } // middleware answered: never forwarded
      // A seeding create's Studio calls (its create, which forwards the ticket header, then its seed) do not consume a ticket: it settles
      // on the mount's answer instead, so it does not stay pending as the /seed route's does not. No answer sent (the caller left first) leaves it pending.
      else if (ticket !== undefined && seedingCreate && res.headersSent) try { void Promise.resolve(admission!.settle(ticket, res.statusCode >= 200 && res.statusCode < 300)).catch(() => undefined); } catch { /* stays pending */ }
    }
  } finally { releaseOverload?.(); releaseCreate?.(); releaseRunCreate?.(); }
}

/**
 * A creating run holds its id's create lock until its thread exists or its answer ends, whichever is first; a waiting run
 * never keeps a createThread of the same id waiting for the run itself. `released` settles then: a client that left
 * earlier ends the run's upstream request only once the thread exists, so `onDisconnect: cancel` still applies. Without
 * `created` (a run that does not create) it is held until the run's answer ends.
 */
function releasedOnceCreated(release: () => void, created?: () => boolean | undefined | Promise<boolean | undefined>): { release: () => void; released: Promise<void> } {
  let released = false, settle!: () => void;
  const settled = new Promise<void>(resolve => { settle = resolve; });
  const done = () => { if (!released) { released = true; clearInterval(timer); release(); settle(); } };
  // The lookup may be a database read: one at a time, and a failed read is a later poll's, never an unhandled rejection.
  let polling = false;
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    void Promise.resolve().then(created).then(found => { if (found === true) done(); }, () => undefined).finally(() => { polling = false; });
  }, 25);
  timer.unref();
  if (created === undefined) clearInterval(timer);
  return { release: done, released: settled };
}

type DispatchAdmission = Exclude<Awaited<ReturnType<NonNullable<FrontServerOptions["dispatch"]>>>, number>;
/**
 * The dispatch interrupt inbox (DI-1, DI-2, DI-6). Studio answers on its private port as `dispatch:<sub>`; a list keeps only interrupts
 * of runs this tenant and subject started (its totals and cursor follow), and a refusal carries its code alone, never the decision.
 */
async function dispatchInbox(res: ServerResponse, upstream: FrontServerOptions["upstream"], dispatch: DispatchAdmission, req: IncomingMessage,
  pathname: string, scope: Readonly<Record<string, string>> | undefined): Promise<void> {
  const list = dispatch.op === "listInterrupts";
  const headers: Record<string, string> = { authorization: `Bearer ${upstream.token}`, "x-omega-actor": receiptActor(dispatch.principal),
    ...(scope === undefined ? {} : { "x-omega-thread-scope": JSON.stringify(scope) }), ...(list ? {} : { "content-type": "application/json" }),
    ...(list || !serveAuthUsers.has(req) ? {} : { "x-omega-auth-user": serveAuthUsers.get(req)! }),
    ...(list || !serveAskPrincipals.has(req) ? {} : { [ASK_PRINCIPAL_HEADER]: serveAskPrincipals.get(req)! }),
    ...(dispatch.scope === null ? {} : { "x-omega-dispatch-scope": dispatch.scope }) };
  for (const name of ["idempotency-key", "prefer"]) { const value = req.headers[name]; if (typeof value === "string") headers[name] = value; }
  // The key was scoped to this principal above; mark it so, as the proxy does, or Studio refuses the reserved form.
  if (originalIdempotencyKeys.get(req)?.startsWith("p.v1.") === false) headers["x-omega-serve-scoped-key"] = "1";
  // node:http, not fetch: a synchronous resolve answers only when its run stops, with no header deadline. The decision is applied
  // whether or not the caller stays, so the upstream answer is always read to its end.
  const answer = await new Promise<{ status: number; receipt: unknown; carriedOn: unknown; value: any } | undefined>(resolve => {
    const upstreamReq = httpRequest({ host: upstream.host, port: upstream.port, method: list ? "GET" : "POST", path: pathname, headers }, response => {
      const parts: Buffer[] = [];
      response.on("data", (chunk: Buffer) => parts.push(chunk));
      response.on("error", () => resolve(undefined));
      response.on("end", () => {
        let value: unknown;
        try { value = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { value = undefined; }
        resolve({ status: response.statusCode ?? 502, receipt: response.headers[STUDIO_RECEIPT_HEADER], carriedOn: response.headers["x-omega-carried-on-run"], value });
      });
    });
    upstreamReq.on("error", () => resolve(undefined));
    upstreamReq.end(list ? undefined : dispatch.body);
  });
  const own = (item: unknown, key: string) => item !== null && typeof item === "object" && Object.hasOwn(item, key) ? (item as Record<string, unknown>)[key] : undefined;
  const ok = answer !== undefined && answer.status >= 200 && answer.status < 300;
  const value = answer?.value;
  if (!ok || value === null || typeof value !== "object") {
    const upstreamCode = own(own(value, "error"), "code");
    const code = !ok && typeof upstreamCode === "string" ? upstreamCode : "server_unavailable";
    if (dispatch.scope !== null) { const fixed = scopedError(ok || answer === undefined ? 502 : answer.status, code); sendJson(res, fixed.status, { error: fixed.error }); return; }
    sendJson(res, ok || answer === undefined ? 502 : answer.status, { error: { code } }); return;
  }
  if (!list) {
    // Any resolve whose answer names a new run (not only one with a state update) answers with the run that carries on
    // (Studio's own id, never the caller's): the dispatch subject that owned the waiting run owns it too, so its later
    // interrupts stay in this subject's inbox.
    const carriedOn = own(own(value, "run"), "id") ?? answer.carriedOn, waited = own(own(value, "interrupt"), "runId");
    if (typeof carriedOn === "string" && typeof waited === "string" && carriedOn !== waited && dispatch.owns(waited)) {
      try { dispatch.recordCarryOn(carriedOn, waited); } catch { /* Not owned: fail closed. */ }
    }
    // DI-7: a deployment-scoped resolve (and its replay) answers the list's metadata, the decision's status and the receipt id;
    // the interrupt's input, reason, schema, tool arguments and the run view stay out, whoever started the run.
    const answered = dispatch.scope === null ? value : { interrupt: interruptMetadata(own(value, "interrupt"), own),
      receipt: { id: own(own(value, "receipt"), "id") ?? null } };
    sendJson(res, answer.status, answered, false, typeof answer.receipt === "string" ? { [STUDIO_RECEIPT_HEADER]: answer.receipt } : {}); return;
  }
  const all: unknown = own(value, "interrupts");
  // Studio's list is unpaged (it takes only status, runId and threadId), so this one read holds every pending interrupt it filters.
  const interrupts = (Array.isArray(all) ? all : []).filter(item => { const runId = own(item, "runId"); return typeof runId === "string" && dispatch.owns(runId); });
  const pending = interrupts.filter(item => own(item, "status") === "pending").length;
  // P3-1: one answer holds at most INBOX_LIST_CAP interrupts, oldest first; `pending` still counts all of them, so a caller sees
  // that more wait and lists again once it has resolved some.
  const page = interrupts.slice(0, INBOX_LIST_CAP);
  // DI-7: a deployment-scoped list is metadata only: no values, inputs, prompts, schemas or tool arguments.
  const listed = dispatch.scope === null ? page : page.map(item => { const { status: _status, ...rest } = interruptMetadata(item, own); return rest; });
  sendJson(res, 200, { interrupts: listed, pending, lastEventId: null });
}

/** The most interrupts one inbox list answers (P3-1); `pending` counts every one in scope. */
const INBOX_LIST_CAP = 200;

type OwnRead = (item: unknown, key: string) => unknown;
/** An interrupt's metadata: what a deployment-scoped credential may read about a run it did not start. */
function interruptMetadata(item: unknown, own: OwnRead) {
  return { id: own(item, "id") ?? null, runId: own(item, "runId") ?? null, nodeId: String(own(item, "nodeId") ?? ""), kind: String(own(item, "kind") ?? ""),
    createdAt: own(item, "createdAt") ?? null, status: own(item, "status") ?? null };
}

/** Fixed error answers for a deployment-scoped inbox call: a known code with its own message, never Studio's words or details. */
const SCOPED_ERRORS: Readonly<Record<string, string>> = {
  interrupt_not_found: "No such interrupt.",
  interrupt_already_resolved: "This interrupt is already decided.",
  invalid_answer: "The answer does not fit this interrupt's schema.",
  invalid_decision: "The decision does not fit this interrupt.",
  invalid_run: "The run no longer waits for this decision.",
  invalid_request: "The request is not valid.",
  idempotency_in_flight: "Another decision on this interrupt is being taken; retry shortly.",
  idempotency_in_progress: "A request with this Idempotency-Key is in progress; retry shortly.",
  idempotency_conflict: "This Idempotency-Key was used for a different request.",
  idempotency_key_reused: "This Idempotency-Key was used for a different request.",
  server_closing: "This agent server is shutting down; retry against its replacement.",
  server_unavailable: "The server could not complete the request."
};
function scopedError(status: number, code: string): { status: number; error: { code: string; message: string } } {
  if (Object.hasOwn(SCOPED_ERRORS, code)) return { status, error: { code, message: SCOPED_ERRORS[code]! } };
  return status >= 400 && status < 500 ? { status, error: { code: "request_refused", message: "The request was refused." } }
    : { status: 502, error: { code: "server_unavailable", message: SCOPED_ERRORS.server_unavailable! } };
}

/** A disconnected waiter is removed immediately; an admitted create holds its key until dispatch settles. */
function acquireThreadCreate(keys: Map<string, Set<() => void>>, id: string, res: ServerResponse): Promise<(() => void) | undefined> {
  if (res.destroyed) return Promise.resolve(undefined);
  return new Promise(resolve => {
    let queue = keys.get(id);
    if (queue === undefined) { queue = new Set(); keys.set(id, queue); }
    const pending = queue;
    const remove = () => {
      pending.delete(grant);
      if (pending.size === 0) keys.delete(id);
      else pending.values().next().value?.();
    };
    const cancel = () => { remove(); resolve(undefined); };
    const grant = () => { res.off("close", cancel); resolve(remove); };
    pending.add(grant);
    res.once("close", cancel);
    if (pending.size === 1) grant();
  });
}

/**
 * The auth action table's answer for an admitted request: undefined to go on, or the refusal. A request that is
 * no protocol operation (an unknown path, which Studio answers 404) has no resource and goes on; an operation the
 * table does not classify is refused (fail closed; the table's contract test keeps that from happening), and so
 * is one omega serve does not offer (403 with the table's reason, whatever the handlers say), and so is an operator-only operation (node source, model keys, Try this call, deploy, samples) asked by any principal but the operator (403, the fixed operator-only reason, before any handler).
 * `configured` is whether the front has auth handlers (authConfigured): `handlers` alone cannot say, since without them it is the
 * allow-all table or a price-write allowance over it. Run analytics is decided differently with handlers (serveRunAnalyticsReadRefusal).
 */
async function authRefusal(
  handlers: ServeAuthHandlers, configured: boolean, method: string, pathname: string, principal: ServePrincipal,
  onStamp: (stamp: Readonly<Record<string, string>>) => void = () => {}, onScope: (scope: Readonly<Record<string, string>>) => void = () => {},
  onProjectScope: (scope: Readonly<Record<string, string>>) => void = () => {}
): Promise<{ readonly status: 403 | 404; readonly reason: string; readonly code?: string; readonly filtered?: true; readonly details?: { readonly decision: string } } | undefined> {
  const operation = findOperation(method.toLowerCase(), pathname);
  if (operation === undefined) return undefined;
  const refused = await authDecision(handlers, configured, operation.operationId, method, pathname, principal, onStamp, onScope, onProjectScope);
  if (refused !== undefined && RUN_CONTROL_REFUSALS.has(operation.operationId) && refused.status === 404 && refused.reason === "Not found") {
    // A run outside the caller's scope reads exactly like Studio's unknown run, so no control answer says whether the id exists.
    let id: string;
    try { id = decodeURIComponent(pathname.split("/")[4] ?? ""); } catch { id = ""; }
    return { status: 404, code: "not_found", reason: `run ${id} was not found` };
  }
  if (refused === undefined || !INTERRUPT_REFUSALS.has(operation.operationId)) return refused;
  // A refused interrupt (or approval) reads exactly like Studio's unknown one, so no answer says whether the id exists.
  let id: string; const what = APPROVAL_REFUSALS.has(operation.operationId) ? "approval" : "interrupt";
  try { id = decodeURIComponent(pathname.split("/")[4] ?? ""); } catch { id = ""; }
  return { status: 404, code: `${what}_not_found`, reason: `No ${what} has the id ${JSON.stringify(id)}` };
}

const KNOWN_METHODS = ["get", "post", "put", "patch", "delete", "head"] as const;
const APPROVAL_REFUSALS = new Set(["getApproval", "decideApproval"]), INTERRUPT_REFUSALS = new Set(["getInterrupt", "resolveInterrupt", ...APPROVAL_REFUSALS]);
const RUN_CONTROL_REFUSALS = new Set(["cancelRun", "pauseRun", "resumeRun", "steerRun"]);
const BATCH_RESOLVE_BYTES = 1024 * 1024;
const BATCH_RESOLVE_MAX = 100;

/** The whole body, or undefined past `limit` bytes (the rest is drained, never buffered). */
export function readBounded(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []; let size = 0, settled = false;
    const finish = (body: Buffer | undefined) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      req.off("data", data); req.off("end", end); req.off("aborted", failed);
      // Retain the error sink while the rejected request drains independently.
      resolve(body);
      req.resume();
    };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) finish(undefined);
      else chunks.push(chunk);
    };
    const end = () => finish(Buffer.concat(chunks));
    const failed = () => finish(undefined);
    req.on("error", failed);
    if (Number(req.headers["content-length"]) > limit || req.destroyed) { finish(undefined); return; }
    req.on("data", data); req.once("end", end); req.once("aborted", failed);
  });
}

/** The batch's interrupt ids in order (duplicates kept: Studio refuses them), or why the body is refused. */
function batchInterruptIds(body: Buffer): readonly string[] | string {
  let value: unknown;
  try { value = JSON.parse(body.toString("utf8")); } catch { return "The body is not JSON."; }
  if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "resolutions")) return "resolutions must be a nonempty array";
  const resolutions: unknown = (value as Record<string, unknown>).resolutions;
  if (!Array.isArray(resolutions) || resolutions.length === 0) return "resolutions must be a nonempty array";
  if (resolutions.length > BATCH_RESOLVE_MAX) return `A batch resolves at most ${BATCH_RESOLVE_MAX} interrupts.`;
  const ids: string[] = [];
  for (const item of resolutions) {
    if (item === null || typeof item !== "object" || Array.isArray(item) || !Object.hasOwn(item, "interruptId")) return "Each resolution needs an interruptId";
    const id: unknown = (item as Record<string, unknown>).interruptId;
    if (typeof id !== "string" || id.trim() === "") return "Each resolution needs an interruptId";
    ids.push(id);
  }
  return ids;
}

/**
 * A run body's own `command` (LangGraph's Command), and whether it carries an `update` or a `goto`; undefined for any other body.
 * `unreadable` is a command the front cannot read as resume, update and goto (not an object, or a key beside those three): it is
 * decided as a command with an update is, since the front cannot tell what it would carry.
 */
function runCommandOf(body: Buffer): { readonly update: boolean; readonly goto: boolean; readonly unreadable: boolean } | undefined {
  let value: unknown;
  try { value = JSON.parse(body.toString("utf8")); } catch { return undefined; }
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, "command")) return undefined;
  const command: unknown = (value as Record<string, unknown>).command;
  // A command that names update or goto is checked for it, and so is one the front cannot read: Studio's 400 is for a caller
  // allowed to write the state, never a way to learn what a refused caller's command would have carried.
  const plain = typeof command === "object" && command !== null && !Array.isArray(command);
  const names = (field: string) => plain && Object.hasOwn(command, field);
  const unreadable = !plain || Object.keys(command).some((key) => key !== "resume" && key !== "update" && key !== "goto");
  return { update: names("update"), goto: names("goto"), unreadable };
}

/** The interrupts whose decision carries a state `update` (a single resolve's own, from its path); malformed bodies are Studio's 400. */
function updatedInterruptIds(body: Buffer, pathname: string, batch: boolean): string[] {
  let value: unknown;
  try { value = JSON.parse(body.toString("utf8")); } catch { return []; }
  const has = (item: unknown, key: string): item is Record<string, unknown> => typeof item === "object" && item !== null && Object.hasOwn(item, key);
  if (!batch) {
    if (!has(value, "update")) return [];
    // An undecodable id has no thread: the update is refused rather than decided against a guessed resource.
    try { return [decodeURIComponent(pathname.split("/")[4] ?? "")]; } catch { return [""]; }
  }
  const items = has(value, "resolutions") && Array.isArray(value.resolutions) ? value.resolutions as unknown[] : [];
  return [...new Set(items.filter((item) => has(item, "update") && has(item, "interruptId") && typeof item.interruptId === "string")
    .map((item) => (item as Record<string, string>).interruptId!))];
}

/** The preset a default-preset body names; undefined for null or a body Studio refuses as invalid (its 400). */
function defaultPresetTarget(body: Buffer): string | undefined {
  try { return parseStudioPresetDefault(JSON.parse(body.toString("utf8"))).presetId ?? undefined; } catch { return undefined; }
}

/** The run a dataset row request keeps a step of; undefined for a plain row or a body Studio refuses as invalid. An id no run can have is checked as an unknown run. */
function datasetRowStepRunId(body: Buffer): string | undefined {
  let request: ReturnType<typeof parseStudioDatasetRowRequest>;
  try { request = parseStudioDatasetRowRequest(JSON.parse(body.toString("utf8"))); } catch { return undefined; }
  if (!Object.hasOwn(request, "step") || !("step" in request)) return undefined;
  // An id that is not well-formed Unicode names no run and cannot be put in a path: it is checked as an unknown run
  // (U+FFFD), so the preview's answer for an unknown run is the row's answer, never an unchecked forward.
  try { encodeURIComponent(request.step.runId); } catch { return "\uFFFD"; }
  return request.step.runId;
}

async function authDecision(
  handlers: ServeAuthHandlers, configured: boolean, operationId: string, method: string, pathname: string, principal: ServePrincipal,
  onStamp: (stamp: Readonly<Record<string, string>>) => void, onScope: (scope: Readonly<Record<string, string>>) => void,
  onProjectScope: (scope: Readonly<Record<string, string>>) => void = () => {}
): Promise<{ readonly status: 403 | 404; readonly reason: string; readonly filtered?: true; readonly details?: { readonly decision: string } } | undefined> {
  // A 403 from run analytics or a run's totals names the decision that refused it (details.decision), so a reader such as
  // omega runs stats can say which permission a run needs.
  const operation = { operationId }, decidedBy = (status: number, asked: { readonly resource: string; readonly action: string }) =>
    (operationId === "getRunAnalytics" || operationId === "getRunTotals") && status === 403 ? { details: { decision: `${asked.resource}:${asked.action}` } } : {};
  const action = serveActionOf(operation.operationId);
  if (action === undefined) return { status: 403, reason: `Operation ${operation.operationId} is not in this server's auth action table.` };
  const request = { ...action, operationId: operation.operationId, method, pathname, principal };
  const decision = await decideServeRequest(handlers, request);
  if (!decision.allow) return { status: decision.status, reason: decision.reason, ...decidedBy(decision.status, action) };
  // Run list items name projects within the caller's projects read decision.
  const runProjects = await serveNameRunProjects(handlers, request, decision);
  // Every stamping create (a thread run or kept stateless run asks createThread) passes here: a filter needs a stamp that satisfies it.
  if (serveStampsNewThread(operation.operationId) && !serveStampSatisfiesFilter(decision)) return { status: 403, reason: SERVE_UNSTAMPED_SCOPE_REASON };
  const stamp = serveThreadStampOf(operation.operationId, decision), scope = serveThreadScopeOf(operation.operationId, decision);
  const projectScope = runProjects ?? serveProjectScopeOf(operation.operationId, decision);
  if (stamp === null || scope === null || projectScope === null) return { status: 403, reason: "Resource authorization unavailable.", ...(scope === null ? { filtered: true as const } : {}) };
  // A second decision on the same request (e.g. runs:read on a share): either refusal refuses with its own status, before any
  // write. Only the first decision's stamp is used; its scope too, except getRunAnalytics, which runs:read's filter narrows.
  const second = serveSecondActionOf(operation.operationId);
  let scoped = scope;
  if (second !== undefined) {
    const asked = await decideServeRequest(handlers, { ...second, operationId: operation.operationId, method, pathname, principal });
    if (!asked.allow) return { status: asked.status, reason: asked.reason, ...decidedBy(asked.status, second) };
    // One read of the allow: the refusal and the intersection below see the same filter, even from a getter.
    const also: ServeAuthDecision = Object.freeze({ ...asked });
    // Run analytics with handlers needs a runs:read filter, or the deployment's own getRunAnalytics handler (which decided `also`).
    const unscoped = operation.operationId === "getRunAnalytics" ? serveRunAnalyticsReadRefusal(configured, serveHasRunAnalyticsHandler(handlers), also) : undefined;
    if (unscoped !== undefined) return unscoped;
    const both = serveSecondScopeOf(operation.operationId, scope, also);
    if (both === null) return { status: 403, reason: "Resource authorization unavailable.", filtered: true };
    scoped = both;
  }
  if (stamp !== undefined) onStamp(stamp);
  if (projectScope !== undefined) onProjectScope(projectScope);
  if (scoped !== undefined && !serveThreadRunOperation(operationId)) onScope(scoped);
  else if (SERVE_PROJECT_COUNT_OPERATIONS.includes(operationId)) {
    // A tracing project's run count and last run time cross every scope, so only a caller whose runs are unscoped sees them:
    // one whose runs:search decision carries a filter, or is a refusal, gets the fixed marker scope and Studio answers null.
    // Asked as the run list itself (the same request a runs:search handler sees for GET /studio/v1/runs), so its filter is the one that scopes the caller's runs.
    const runs = await decideServeRequest(handlers, { resource: "runs", action: "search", operationId: "listRuns", method: "GET", pathname: "/studio/v1/runs", principal });
    if (!runs.allow || Object.hasOwn(runs, "filter")) onScope(Object.assign(Object.create(null), { counts: "hidden" }) as Record<string, string>);
  }
  return undefined;
}

/**
 * The platform credential check, or undefined when no digest is configured. A digest that is invalid, or equal to the
 * serve token's digest, refuses to start without echoing it.
 */
function platformCredentialCheck(options: FrontServerOptions, env: Readonly<NodeJS.ProcessEnv>): ((header: string) => boolean) | undefined {
  const given = Object.hasOwn(options, "platformCredentialDigest") && options.platformCredentialDigest !== undefined ? options.platformCredentialDigest
    : Object.hasOwn(env, PLATFORM_CREDENTIAL_DIGEST_ENV) ? env[PLATFORM_CREDENTIAL_DIGEST_ENV] : undefined;
  const digest = typeof given === "string" ? given.trim().toLowerCase() : "";
  if (digest === "") return undefined;
  checkPlatformCredentialDigest(digest, [Object.hasOwn(options, "tokenDigest") ? options.tokenDigest : ""]);
  const accepted = createDeploymentTokenCheck(digest);
  return (header) => accepted(header);
}

/**
 * A credential header's one value: undefined when absent; null when duplicated, empty, over CREDENTIAL_HEADER_BYTES or
 * holding a control character. Duplicates are read from `headersDistinct`, because Node joins them in `headers`.
 */
function credentialHeader(req: IncomingMessage, name: string): string | null | undefined {
  if (!Object.hasOwn(req.headers, name)) return undefined;
  const values = req.headersDistinct[name];
  if (values === undefined || values.length !== 1) return null;
  const value = values[0]!;
  return value.trim() === "" || Buffer.byteLength(value, "utf8") > CREDENTIAL_HEADER_BYTES || /[\x00-\x1f\x7f]/.test(value) ? null : value;
}

/** credentialHeader's answer, with the header then removed from `headers`, `headersDistinct` and `rawHeaders`. */
function takeCredentialHeader(req: IncomingMessage, name: string): string | null | undefined {
  const value = credentialHeader(req, name);
  if (value === undefined) return undefined;
  delete req.headers[name];
  delete req.headersDistinct[name];
  for (let index = req.rawHeaders.length - 2; index >= 0; index -= 2) if (req.rawHeaders[index]!.toLowerCase() === name) req.rawHeaders.splice(index, 2);
  return value;
}

/**
 * A protected request's principal with project authentication (fi-security GAP16 ruling r2). The serve bearer proves only
 * that the request came through the platform endpoint; it grants no principal by itself. `{ kind: "service" }` needs all
 * of: one raw Authorization header that passes the serve-token check (a LangGraph x-api-key does not count), a configured
 * platform credential digest, one `x-omega-platform-authorization` that matches it (both compares are constant time), and
 * no `x-omega-project-authorization`. A platform header with anything less is the no-identity 401 (undefined) and
 * `authenticate` is not asked. Without a platform header, `authenticate` decides as before; next to the serve bearer, a
 * duplicated, empty, oversize or control-character project header is that same 401 first.
 */
async function projectPrincipal(
  authenticate: ServeAuthenticate, request: Parameters<ServeAuthenticate>[0], req: IncomingMessage,
  tokenAccepted: (header: string | undefined) => boolean, platformAccepted: ((header: string) => boolean) | undefined,
  platformHeader: string | null | undefined
): Promise<ServePrincipal | undefined> {
  const authorization = req.headersDistinct.authorization;
  const serveBearer = authorization?.length === 1 && tokenAccepted(authorization[0]);
  const projectHeader = credentialHeader(req, PROJECT_AUTHORIZATION_HEADER);
  if (platformHeader !== undefined) {
    const platform = typeof platformHeader === "string" && platformAccepted !== undefined && platformAccepted(platformHeader);
    return serveBearer && platform && projectHeader === undefined ? { kind: "service" } : undefined;
  }
  if (serveBearer && projectHeader === null) return undefined;
  return await authenticateRequest(authenticate, request);
}

/** Treat hook failures and malformed identities alike; never expose hook exceptions to the caller. */
async function authenticateRequest(authenticate: ServeAuthenticate, request: Parameters<ServeAuthenticate>[0]): Promise<ServeUserPrincipal | undefined> {
  try {
    const identity: unknown = await authenticate(request);
    if (typeof identity !== "object" || identity === null || Array.isArray(identity)) return undefined;
    const { kind, id, attributes } = identity as Record<string, unknown>;
    if (kind !== "user" || typeof id !== "string" || id.trim() === "" || id.startsWith("dispatch:") || id.trim().toLowerCase().startsWith("service:")) return undefined;
    if (attributes !== undefined && (typeof attributes !== "object" || attributes === null || Array.isArray(attributes))) return undefined;
    return { kind: "user", id, ...(attributes === undefined ? {} : { attributes: snapshotAuthAttribute(attributes) as Record<string, unknown> }) };
  } catch {
    return undefined;
  }
}

function snapshotAuthAttribute(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (typeof value !== "object" || value === null || ancestors.has(value)) throw new TypeError("Invalid authentication attributes.");
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError("Invalid authentication attributes.");
  ancestors.add(value);
  const copy = Array.isArray(value) ? Array.from(value, (item) => snapshotAuthAttribute(item, ancestors)) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshotAuthAttribute(item, ancestors)]));
  ancestors.delete(value);
  return copy;
}

function sendJson(res: ServerResponse, status: number, value: unknown, headOnly = false, headers: Record<string, string> = {},
  mediaType = "application/json; charset=utf-8"): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...OWN_HEADERS, ...headers, "content-type": mediaType, "content-length": String(Buffer.byteLength(body))
  });
  res.end(headOnly ? undefined : body);
}

function sendError(res: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}, details?: { readonly decision: string }): void {
  sendJson(res, status, { error: { code, message, ...(details === undefined ? {} : { details }) } }, false, headers);
}

/** A top-level field of a JSON object body, or undefined (a body that is not a JSON object has none). */
function ownJsonValue(body: Buffer, key: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return isJsonObject(parsed) && Object.hasOwn(parsed, key) ? parsed[key] : undefined;
  } catch { return undefined; }
}

/** A top-level non-empty string field of a JSON object body, or undefined. */
function ownJsonText(body: Buffer, key: string): string | undefined {
  const value = ownJsonValue(body, key);
  return typeof value === "string" && value !== "" ? value : undefined;
}

const AUTH_BY_OPTIONS = new WeakMap<FrontServerOptions, { readonly base: ServeAuthHandlers; readonly allowed: ServeAuthHandlers | undefined; readonly configured: boolean }>();
/**
 * The handlers dispatch asks for ONE request: the table's own, plus an allow for price writes when the table has no
 * prices:write or prices handler and this request passes serveLoopbackPriceAllowance (loopback listen address, loopback
 * socket peer, no forwarding header). The per-request decision lives here. The tables are built once per options object,
 * at first use, and memoized; whether a prices handler exists is decided then.
 */
function authOf(options: FrontServerOptions, req: IncomingMessage): ServeAuthHandlers {
  const entry = authEntry(options);
  return entry.allowed !== undefined && serveLoopbackPriceAllowance(options.host, req.socket, req.headers) ? entry.allowed : entry.base;
}

/**
 * Whether the front has auth handlers: options.auth holds a handler some request is decided by (serveHasHandlers). No
 * table, an empty one or one of undefined values (authentication alone) has none, and neither does the price-write allowance.
 */
function authConfigured(options: FrontServerOptions): boolean {
  return authEntry(options).configured;
}

function authEntry(options: FrontServerOptions): { readonly base: ServeAuthHandlers; readonly allowed: ServeAuthHandlers | undefined; readonly configured: boolean } {
  let entry = AUTH_BY_OPTIONS.get(options);
  if (entry === undefined) {
    entry = { base: options.auth ?? SERVE_ALLOW_ALL, allowed: serveHasPriceHandler(options.auth) ? undefined : serveWithPriceWriteAllowance(options.auth),
      configured: serveHasHandlers(options.auth) };
    AUTH_BY_OPTIONS.set(options, entry);
  }
  return entry;
}

// --- The v3 thread stream's WebSocket transport ---
// Kept at the end of the file: the import is hoisted like the ones at the top.
import { asksForWebSocket, createThreadStreamSockets, SERVES_THREAD_STREAM_SOCKETS, threadStreamSocketSegment, type ThreadStreamOrigins, type ThreadStreamSockets } from "./mounts/langgraph/thread-stream-ws.js";

/**
 * The server options that take the v3 thread stream's WebSocket upgrade (mounts/langgraph/thread-stream-ws.ts) and no other: a GET
 * asking for a WebSocket on the LangGraph mount's event stream path (not switched off by langgraph.json), written as the URL
 * parser reads it. Every other request carrying an `Upgrade` stays an ordinary request, unless the embedder listens for
 * `upgrade` on the server itself: then it gets those upgrades, as it would with no transport here. Only on a Node.js with
 * `shouldUpgradeCallback`; elsewhere this takes no upgrade and the mount answers its 405.
 */
function threadStreamServerOptions(current: () => FrontServerOptions, server: () => Server): ServerOptions {
  if (!SERVES_THREAD_STREAM_SOCKETS) return {};
  return { shouldUpgradeCallback: (req: IncomingMessage) => takesThreadStreamUpgrade(req, current()) || server().listenerCount("upgrade") > 1 } as ServerOptions;
}

/** Whether an upgrade is the thread stream's: a GET asking for a WebSocket on the LangGraph mount's event stream path, not switched off. */
function takesThreadStreamUpgrade(req: IncomingMessage, options: FrontServerOptions): boolean {
  if (req.method !== "GET" || !asksForWebSocket(req.headers) || typeof req.url !== "string" || !req.url.startsWith("/")) return false;
  const raw = req.url.split("?")[0]!.split("#")[0]!;
  let pathname: string;
  try { pathname = new URL(`http://agent-server.invalid${req.url}`).pathname; } catch { return false; }
  if (pathname !== raw || threadStreamSocketSegment(pathname) === undefined) return false;
  const mount = serveMountFor({ method: "GET", pathname, search: "", studioPage: options.studioPage }, options.mounts ?? SERVE_MOUNTS);
  if (mount.name !== "langgraph") return false;
  return !(options.disabledGroups !== undefined && serveGroupOf(pathname, mount.name).some(group => options.disabledGroups!.has(group)));
}

/**
 * The server's WebSocket connections: every upgrade it took is served, and each operation on the socket is re-issued as its HTTP
 * request to this server on its bound loopback address (an unspecified bind answers on loopback too), so `handle` admits it as
 * that request.
 */
function serveThreadStreamSockets(server: Server, origins: ThreadStreamOrigins, current: () => FrontServerOptions): ThreadStreamSockets {
  const sockets = createThreadStreamSockets({ origins, target: () => {
    const bound = server.address();
    if (bound === null || typeof bound === "string") return undefined;
    return { host: bound.address === "0.0.0.0" ? "127.0.0.1" : bound.address === "::" ? "::1" : bound.address, port: bound.port };
  } });
  // An upgrade that is not the thread stream's reached here only because the embedder listens too: it is the embedder's.
  if (SERVES_THREAD_STREAM_SOCKETS) server.on("upgrade", (req: IncomingMessage, socket, head: Buffer) => { if (takesThreadStreamUpgrade(req, current())) sockets.upgrade(req, socket, head); });
  return sockets;
}

// Kept at the end of the file: the import is hoisted like the ones at the top.
import { restorePersistedA2aPushScopes } from "./mounts/a2a.js";

/**
 * Restores persisted A2A push watchers at startup with fail-closed per-principal authorization.
 * Uses the front's configured auth handlers (never allow-all) and refuses token-mode scopes
 * when project authentication (`options.authenticate`) is enabled.
 */
function restoreA2aPushWatchers(server: Server, options: FrontServerOptions, env: Readonly<NodeJS.ProcessEnv>): void {
  const storeDir = Object.hasOwn(env, "OMEGA_A2A_PUSH_STORE_DIR") ? env.OMEGA_A2A_PUSH_STORE_DIR : undefined;
  if (typeof storeDir !== "string" || storeDir.trim() === "") return;
  const { base: authHandlers, configured: authHasHandlers } = authEntry(options);
  restorePersistedA2aPushScopes({
    lifetime: server,
    upstream: options.upstream,
    server,
    storeDir,
    authorizeFor: (principal) => {
      if (options.authenticate !== undefined && principal.kind === "token") return undefined;
      return {
        authorizeScoped: async (verb, path) => {
          if (findOperation(verb.toLowerCase(), path) === undefined) return { refused: 403 };
          let scope: Readonly<Record<string, string>> | undefined;
          const refused = await authRefusal(authHandlers, authHasHandlers, verb, path, principal, undefined, (value) => { scope = value; });
          return refused === undefined ? { scope } : { refused: refused.status ?? 403, ...(refused.filtered ? { scope: null } : {}) };
        },
        authorize: async (verb, path) => {
          if (findOperation(verb.toLowerCase(), path) === undefined) return 403;
          const refused = await authRefusal(authHandlers, authHasHandlers, verb, path, principal);
          return refused === undefined ? undefined : refused.status ?? 403;
        },
        decisionFilter: async ({ operationId, resource, action, method, pathname }) => {
          try {
            const decision = await decideServeRequest(options.auth ?? SERVE_ALLOW_ALL, { operationId, resource, action, method, pathname, principal });
            if (!decision.allow) {
              if (decision.reason !== SERVE_ENTRY_FILTER_REASON) return { refused: decision.status === 404 ? 404 : 403, filtered: false };
              return { filtered: true };
            }
            return { filtered: Object.hasOwn(decision, "filter") && decision.filter !== undefined };
          } catch {
            return { refused: 403, filtered: false };
          }
        }
      };
    }
  });
}
