// The local Studio HTTP server: it binds a loopback address, passes every request through the gate (Host,
// Origin, this start's token) and dispatches to the route table. It serves a project (many entries), one
// in-process workflow fixture, or the project `omega dev`'s worker loaded (swapped in after every reload).

import type { StudioLangGraphConfigurableHeaders } from "../langgraph/http-config.js";
import { createServer, type IncomingMessage, type OutgoingHttpHeader, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createId, outputTruncationLimitFromEnv, registerKnownSecretValuesSource, resolveOutputTruncationLimit, type MemoryStore, type WorkflowRunStore } from "@omega/core";
import { createStudioDeploy } from "../routes/deploy.js";
import type { StudioContentLane, StudioDeploy } from "@omega/studio-protocol";
import type { StudioUiServeTokenSource } from "@omega/studio-ui";
import {
  createStudioManifest, graphFromWorkflow, parseStudioGraph, studioPageLink, STUDIO_DEFAULT_MAX_BODY_BYTES, StudioProtocolError, type StudioDocumentIdentity, type StudioGraph,
  type StudioManifest, type StudioMultitaskStrategy
} from "@omega/studio-protocol";
import { StudioRunRegistry } from "../active-runs.js";
import { StudioLocalTrace } from "../calls/local-trace.js";
import type { StudioCallsState } from "../calls/routes.js";
import { StudioReviewerNotesRead, withReviewerNotesRead } from "../content-lane/reviewer-notes.js";
import { DEFAULT_STUDIO_CONTENT_LANE } from "../content-lane/content-lane.js";
import { StudioSessionKeys } from "../keys/session-keys.js";
import { StudioPriceBook } from "../prices/price-book.js";
import { StudioOriginPolicy } from "../auth/origins.js";
import { RUN_SHARE_PRIVATE_OPERATIONS } from "../shares/routes.js";
import { runShareEnabled } from "../shares/mode.js";
import { StudioRequestGate } from "../auth/request-gate.js";
import { mintStudioToken, StudioTokenCheck } from "../auth/token.js";
import { entryGraphFingerprints } from "../drift/fingerprints.js";
import { entryFingerprint } from "../graph/fingerprint.js";
import { projectFromFixture } from "../project/fixture-project.js";
import { defaultEntryOf, type StudioProject } from "../project/types.js";
import { startStudioExecution, type StudioExecutionContext } from "../run-execution.js";
import { contextForRun } from "../routes/run-actions.js";
import { reconstructRevisionQueue } from "../runs/revision-queue.js";
import { revisionOverlapEnabled } from "../store/revision-work.js";
import { omegaAgentSessionDeleted } from "../chat/omega-agent-sessions.js";
import { openStudioControls, type StudioControls } from "../interrupts/controls.js";
import { STUDIO_WORK_OPERATIONS, type StudioDeploymentStop } from "../deployment-stop.js";
import { bindStudioDeploymentStop, closeStudioStopReconciler, reconcileStudioStopCancellations } from "../deployment-stop-effects.js";
import { cancelStudioRunWith } from "../runs/cancel.js";
import { withStudioWriteReceipts } from "../receipts/write-receipts.js";
import { admitServeKey } from "../threads/idempotency.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import { STUDIO_SERVER_VERSION } from "../routes/info.js";
import { compileStudioRoutes, matchStudioRoute, type StudioLegacyView, type StudioRouteGroup, type StudioServerState } from "../routes/route.js";
import { recoverInterruptedRuns, registerLiveStudioServer } from "../runs/interrupted-recovery.js";
import { startReplicaLease, withReplicaIncarnation, type StudioReplicaLease } from "../runs/replica-lease.js";
import { sqliteRunCore } from "../runs/sqlite-run-store.js";
import {
  adoptOrphanedQueuedRuns, cancelOrphanedQueuedRuns, cancelOrphanedQueuedRunsExternal, configureStudioScheduler, existingStudioScheduler, assertOrphanSweepInterval, scheduleOrphanedQueueSweep
} from "../runs/schedule.js";
import type { LegacyStudioRuns } from "../runs/legacy-runs.js";
import { StudioDevStore } from "../store/dev-store.js";
import { copyRuntimeIdentity, runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { assertStudioRetentionInterval, scheduleStudioRetention, type StudioRetentionReport } from "../store/retention.js";
import { scheduleStudioRetentionOnUrl } from "../store/retention-url.js";
import { DEFAULT_HEARTBEAT_MS, StudioOpenStreams } from "../stream/sse-writer.js";
import type { StudioWorkflowFixture } from "../server.js";
import { drainRequest } from "./body.js";
import { formatUrlHost, isLoopbackBindHost, normalizeBindHost } from "./local-guard.js";
import type { StudioDevControl } from "../worker/dev-control.js";
import { redactStudioValue, StudioSecretValues, type StudioRedactor } from "./redaction.js";
import { checkMaskedRoute, startStudioRunMasks, type StudioRunMasks } from "../runs/run-masks.js";
import type { StudioSharedMasks } from "../runs/postgres-secret-masks.js";
import { createStudioReply } from "./reply.js";
import { captureHostLaunchEnvironment } from "../boundary/host-launch-environment.js";
import { studioThreadCommandRuns } from "../runs/run-command.js";

const DEFAULT_MAX_BODY_BYTES = STUDIO_DEFAULT_MAX_BODY_BYTES;
const CLOSE_TIMEOUT_MS = 2_000;
const COMPILED_ROUTES = compileStudioRoutes(withStudioWriteReceipts(STUDIO_ROUTES));
/**
 * Writes the deletion-outbox preflight never refuses. A deletion delivers its own row first; verify only reads the chain
 * and does not drain; the emergency stop must take effect in an incident (a receipt it could not write is appended by a
 * later stop or resume). Every other write, run controls included (cancel, bulk cancel, resume, resolve), is refused
 * before any effect while a sealed deletion cannot be delivered: its effect would otherwise commit with no receipt.
 * During an audit outage a waiting Omega Agents run therefore has no usable control except the emergency stop.
 */
const PREFLIGHT_EXEMPT = new Set(["deleteRun", "verifyReceipts", "stopDeployment", "eraseDeploymentData"]);

export interface StudioServerOptions {
  readonly startStopped?: boolean;
  readonly deploy?: StudioDeploy;
  readonly deployTarget?: "self-hosted";
  /** A project of entries (`omega dev`). */
  readonly project?: StudioProject;
  /** One workflow in-process, served as a one-entry project. Give a project, a fixture or a worker host. */
  readonly fixture?: StudioWorkflowFixture;
  /** `omega dev`'s worker host: the server serves the project it loaded last, and runs go to its worker. */
  readonly dev?: StudioDevControl;
  /** Core run records, when no dev store is given; the server then keeps its index and event log in memory. */
  readonly store?: WorkflowRunStore;
  /** The durable dev store (core records, run index, event log); the caller owns and closes it. */
  readonly devStore?: StudioDevStore;
  /** Parsed serve configuration cause, used only when the store's run notices are disabled. */
  readonly runEventsDisabledReason?: "invalid_revision";
  /** Runs read, never written, from the legacy JSON store. */
  readonly legacyRuns?: LegacyStudioRuns;
  readonly host?: string;
  readonly port?: number;
  readonly beforeListen?: () => void;
  readonly maxRequestBodyBytes?: number;
  /** Maximum time in ms to receive the full request headers (default 15 s). */
  readonly headersTimeoutMs?: number;
  /** Maximum time in ms to receive the full request headers and body (default 20 s). */
  readonly requestTimeoutMs?: number;
  /**
   * omega serve only: a larger limit, in bytes, for a run-create request from the serve's own channel clients (it carries
   * the trusted header, which the front removes from outside requests). Every other request keeps `maxRequestBodyBytes`.
   */
  readonly trustedRunBodyBytes?: number;
  /**
   * the project memory store the operator named at startup (`omega serve --memory-store <path>`), which
   * GET /studio/v1/memory/records, GET /studio/v1/memory/blocks and POST /studio/v1/memory/erase read and erase. Absent,
   * those routes answer 404 memory_store_not_configured. A request cannot name another store.
   */
  readonly projectMemory?: MemoryStore;
  /**
   * The byte limit on a run's answer (UTF-8 bytes), or `false` for none: `GET /studio/v1/info` reports it as
   * `limits.outputTruncationBytes` and each agent step runs with it unless its agent spec sets its own `outputTruncation`.
   * Unset: read from `OMEGA_OUTPUT_TRUNCATION_BYTES` (default 262144; `0` or `off` disables).
   */
  readonly outputTruncationBytes?: number | false;
  /** Route groups to leave off (`meta`, `ui`); `info` stays. */
  readonly disabledRouteGroups?: readonly StudioRouteGroup[];
  /** langgraph.json `http.configurable_headers`: request headers copied into a LangGraph bridge run's configurable. */
  readonly configurableHeaders?: StudioLangGraphConfigurableHeaders;
  readonly serverVersion?: string;
  /** This start's token (default: a new 256-bit one). It is kept in memory and never written anywhere. */
  readonly token?: string;
  /** Accept ask handle principals exclusively from the authenticated serve front on this private listener. */
  readonly privateAskPrincipal?: boolean;
  /** Browser origins besides this server's own that may call it (`--allow-origin`). */
  readonly allowOrigins?: readonly string[];
  /** Caller-owned policy for runtime admission; when supplied, replaces allowOrigins/embedOrigins. */
  readonly originPolicy?: StudioOriginPolicy;
  /**
   * Origins that may frame the page and hand it the key over omega-embed/1 (`--embed-origin`, the Future AGI
   * app). Empty (the default): no origin may frame it. Framing alone grants no API access from that origin.
   */
  readonly embedOrigins?: readonly string[];
  /**
   * omega serve only: where it read its bearer token (the `--token-file` file and the project folder, or OMEGA_SERVE_TOKEN).
   * The page's key card names that file and the command that prints it, or the variable. Absent: the card's general words.
   */
  readonly serveTokenSource?: StudioUiServeTokenSource;
  /** Told once about each allowed origin (not Studio's own) the first time a request from it is authenticated. */
  readonly onAuthenticatedOrigin?: (origin: string) => void;
  /** How often an open event stream sends a heartbeat comment (default 15 s). */
  readonly heartbeatMs?: number;
  /** Chat script approvals: `crossUserApprove: true` lets a permitted caller other than the chat's owner approve a script (default false: they may only deny). */
  readonly scriptApprovals?: { readonly crossUserApprove?: boolean };
  /** How often retention runs while the server is up (default hourly; it also runs at start). A whole number of ms. */
  readonly retentionIntervalMs?: number;
  /** Told about periodic or continuation failures; a failure may follow committed deletions. Later timer ticks retry unless stopped. */
  readonly onRetentionFailure?: (error: unknown) => void;
  /** How many runs execute at once; more wait `queued` (default: no limit). */
  readonly maxConcurrentRuns?: number;
  /**
   * What a restart does with queued and delayed runs whose server is gone. `resume` (default): this server adopts them
   * and starts them, as a platform's persistent queue does; an experiment row or a run whose entry no longer loads is
   * still cancelled. `cancel`: every such run is cancelled (`studio_restart_queued`, or `studio_restart_before_start`
   * for a delayed run), as before.
   */
  readonly queuedRunsOnRestart?: "resume" | "cancel";
  /**
   * Whole milliseconds between the end of an orphan queued-run sweep and the next tick (default 30 s).
   * The first sweep starts when the server listens. Each sweep also requests shared stop reconciliation.
   * `close()` stops and drains both kinds of work.
   */
  readonly orphanSweepIntervalMs?: number;
  /** With lease liveness on (the store has a runtime lease seam): how long this replica's lease runs, renewed at a third of it (default 30 s). */
  readonly replicaLeaseMs?: number;
  /** With lease liveness on: told (no details) when this replica's lease was confirmed lost and a fresh incarnation replaced it. */
  readonly onReplicaLeaseLost?: () => void;
  /**
   * Who this server is (default `{ mode: "dev" }`). `omega serve` passes `{ mode: "serve", deployment, authHandlers }`:
   * /info then names `omega serve` and the deployment and revision, and the OpenAPI document and /docs are worded for
   * it, including whether an authorization function can refuse a request.
   */
  readonly identity?: StudioDocumentIdentity;
  /** Named principals allowed to pause, stop, steer or hold a society. Omitted: local Studio permits `local`; serve fails closed. */
  readonly societyApprovers?: readonly string[];
  /** Registered runtime authority for attempts; distinct from the document's display identity. */
  readonly runtime?: RuntimeIdentity;
  /**
   * With a run store URL: the deployment's shared mask set (runs/postgres-secret-masks.ts), when the server has the deployment's mask
   * key. This server then stores the values it masks there and reloads the set before it sends stored run content. Absent on a URL:
   * this server shows only runs it executed (runs/run-masks.ts).
   */
  readonly sharedMasks?: StudioSharedMasks;
  /**
   * The digest of the code this server runs. With revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) and `runtime`, an accepted queued
   * run is recorded as accepted work under it, and at start this server takes over the queued work this code accepted whose owner
   * is gone. Otherwise unused.
   */
  readonly revisionDigest?: string;
  /**
   * The multitask strategy of a thread run that names none. Default: none, so it runs beside a busy run, as every
   * run start did before strategies; `omega serve` uses `enqueue` (LangSmith's documented default).
   */
  readonly defaultMultitaskStrategy?: StudioMultitaskStrategy;
  /**
   * Where what calls say is kept: `local` (the default; never leaves the machine) or `off` (kept nowhere: call events
   * carry no prompts, text or tool arguments, and model-stream events carry lengths only). Code in a worker follows the
   * worker's own setting.
   */
  readonly contentLane?: StudioContentLane | boolean;
  /** Model keys given this session (default: kept in this process's environment, applied to the worker). */
  readonly sessionKeys?: StudioSessionKeys;
  /**
   * Answers requests before Studio's own routes, after the gate (Host, Origin, this start's token): `omega dev` serves
   * omega serve's cron and keyed store routes here. Resolves true when it answered the request. Each body it sends passes
   * `redact` (the redactor every Studio body passes: session keys, env values, the worker's secret values).
   */
  readonly beforeRoutes?: (req: IncomingMessage, res: ServerResponse, pathname: string, redact: (value: unknown) => unknown) => boolean | Promise<boolean>; readonly telemetry?: StudioTelemetryOptions;
}

export interface StudioServerHandle {
  /** Deployment stop and resume mutations reject with `server_closing` after shutdown starts. */
  readonly deploymentStop: StudioDeploymentStop;
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly project: StudioProject;
  /** The one-workflow manifest and graph of the default entry, when there is one. */
  readonly manifest: StudioManifest | undefined;
  readonly graph: StudioGraph | undefined;
  /** Runs found running under an owner that is gone, marked interrupted when this server started. */
  readonly recoveredRunIds: readonly string[];
  /** This start's token: every request but the page and the docs carries it as `Authorization: Bearer`. */
  readonly token: string;
  /** The page link with the token in its fragment (`<url>/#t=<token>`), the one link to open. */
  readonly pageUrl: string;
  /** The allowed browser origins, normalized. */
  readonly allowedOrigins: readonly string[];
  /** The origins that may frame the page, normalized (empty: none). */
  readonly embedOrigins: readonly string[];
  /** What retention removed when this server started. */
  readonly retention: StudioRetentionReport;
  /** Accepted runs still waiting in this server's queue, not runs already dispatched to execution. */
  readonly ownedQueuedRunCount: number;
  /** Accepted work through final persistence: waiting queues plus tracked starting/executing/completing attempts. */
  readonly pendingRunCount: number;
  /**
   * The runs a thread run command on `threadId` could resume, from the same synced view the command itself reads
   * (runs/run-command.ts): a front authorizes each of them before it forwards the command.
   */
  threadCommandRuns(threadId: string): Promise<readonly string[]>;
  /** Accepted runs waiting in this server's queue, read from memory with no run-store read (for `GET /health`). */
  readonly waitingRunCount: number;
  /** Tracked starting, executing and completing attempts, read from memory (the part of pendingRunCount past the queue). */
  readonly trackedRunCount: number;
  /**
   * Concurrent and reentrant calls share one shutdown promise. Fences new stop mutations and stops control
   * timers, orphan sweeps and reconciliation passes at entry. Joins issued control work, sweeps, reconciliation
   * and detached cancellations before closing owned stores. Joining that work and releasing the replica lease
   * each have a 2-second limit. A timeout reports an error and leaves the stores open for issued work. Pending
   * stop obligations are left for recovery.
   */
  close(): Promise<void>;
}

/** The answer byte limit this server runs with: the start option (validated), else the environment's (default 262144). */
function outputTruncationLimitOf(options: StudioServerOptions): number | false {
  const given = Object.hasOwn(options, "outputTruncationBytes") ? options.outputTruncationBytes : undefined;
  if (given === undefined) {
    try { return outputTruncationLimitFromEnv(process.env); }
    catch (error) { throw new StudioProtocolError("invalid_request", error instanceof TypeError ? error.message : "OMEGA_OUTPUT_TRUNCATION_BYTES is not valid."); }
  }
  try { return resolveOutputTruncationLimit(given) as number | false; }
  catch { throw new StudioProtocolError("invalid_request", "outputTruncationBytes must be a positive integer byte limit or false"); }
}

/**
 * Starts Studio on a TCP address. If listening fails or produces no TCP address, shutdown fences and joins
 * issued recovery before disposing owned stores. An incomplete drain leaves storage open and reports both errors.
 */
export async function startStudioServer(options: StudioServerOptions): Promise<StudioServerHandle> {
  const givenRuntime = Object.hasOwn(options, "runtime") ? options.runtime : undefined;
  if (givenRuntime !== undefined) options = { ...options, runtime: copyRuntimeIdentity(givenRuntime) };
  const bindHost = normalizeBindHost(options.host ?? "127.0.0.1");
  if (!isLoopbackBindHost(bindHost)) throw new StudioProtocolError("host_forbidden", "Studio server only supports loopback bind addresses", 400);
  const maxBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new StudioProtocolError("invalid_request", "maxRequestBodyBytes must be a positive integer");
  const trustedRunBodyBytes: unknown = Object.hasOwn(options, "trustedRunBodyBytes") ? options.trustedRunBodyBytes : undefined;
  if (trustedRunBodyBytes !== undefined && (typeof trustedRunBodyBytes !== "number" || !Number.isInteger(trustedRunBodyBytes) || trustedRunBodyBytes <= 0)) {
    throw new StudioProtocolError("invalid_request", "trustedRunBodyBytes must be a positive integer");
  }
  const outputTruncationBytes = outputTruncationLimitOf(options);
  options = { ...options, outputTruncationBytes };
  if (options.retentionIntervalMs !== undefined) assertStudioRetentionInterval(options.retentionIntervalMs);
  const sweepInterval = Object.hasOwn(options, "orphanSweepIntervalMs") ? options.orphanSweepIntervalMs : undefined;
  if (sweepInterval !== undefined) assertOrphanSweepInterval(sweepInterval);
  if (options.maxConcurrentRuns !== undefined && (!Number.isInteger(options.maxConcurrentRuns) || options.maxConcurrentRuns <= 0)) {
    throw new StudioProtocolError("invalid_request", "maxConcurrentRuns must be a positive integer");
  }
  const onRestart = Object.hasOwn(options, "queuedRunsOnRestart") ? options.queuedRunsOnRestart : undefined;
  if (onRestart !== undefined && onRestart !== "resume" && onRestart !== "cancel") {
    throw new StudioProtocolError("invalid_request", "queuedRunsOnRestart must be resume or cancel");
  }
  if ([options.project, options.fixture, options.dev].filter((item) => item !== undefined).length !== 1) {
    throw new StudioProtocolError("invalid_request", "Studio needs a project, a workflow fixture or a worker host (one of them)");
  }
  const project = options.dev?.project ?? options.project ?? projectFromFixture(options.fixture!);
  const disabled = new Set<StudioRouteGroup>(options.disabledRouteGroups ?? []);
  if (disabled.has("api")) throw new StudioProtocolError("invalid_request", "The api route group cannot be disabled");
  if (options.devStore !== undefined && options.store !== undefined && options.store !== options.devStore.runs) {
    throw new StudioProtocolError("invalid_request", "Pass the run store to the dev store, not beside it");
  }
  if (options.devStore === undefined && options.store === undefined) {
    throw new StudioProtocolError("invalid_request", "Studio needs a run store or a dev store");
  }
  const tokenCheck = new StudioTokenCheck(options.token ?? mintStudioToken());
  const origins = (Object.hasOwn(options, "originPolicy") ? options.originPolicy : undefined) ?? new StudioOriginPolicy(options.allowOrigins ?? [], options.embedOrigins ?? []);
  const ownedStore = options.devStore === undefined ? await StudioDevStore.open({ location: ":memory:", runs: options.store! }) : undefined;
  const devStore = options.devStore ?? ownedStore!;
  const contentLane = typeof options.contentLane === "boolean" ? (options.contentLane ? "local" : "off") : options.contentLane ?? DEFAULT_STUDIO_CONTENT_LANE;
  let controls: StudioControls;
  try { controls = await openStudioControls(devStore, contentLane === "off"); } catch (error) { ownedStore?.close(); throw error; }
  if (options.runtime !== undefined && revisionOverlapEnabled()) {
    try { await controls.deploymentStop.bindShared(devStore.revisionLedger, copyRuntimeIdentity(options.runtime)); } catch (error) { controls.close(); ownedStore?.close(); throw error; }
  }
  try { if (Object.hasOwn(options, "startStopped") && options.startStopped === true) await controls.deploymentStop.stop({ by: "deployment", reason: "started stopped" }); }
  catch (error) { controls.close(); ownedStore?.close(); throw error; }
  const registry = new StudioRunRegistry();
  const serverId = createId("studio_server");
  const unregister = registerLiveStudioServer(serverId);
  let recoveredRunIds: string[];
  let replica: Awaited<ReturnType<typeof startReplicaLease>> = undefined;
  try {
    replica = await startReplicaLease(devStore.runStore.index, serverId, options.replicaLeaseMs, options.onReplicaLeaseLost);
    recoveredRunIds = await recoverInterruptedRuns(devStore.runStore.index);
  } catch (error) { await replica?.release(); unregister(); controls.close(); ownedStore?.close(); throw error; }
  // With revision overlap, a runtime and a digest, each sweep also takes over this code's accepted work whose owner is gone.
  const reconstruct = () => options.runtime === undefined || options.revisionDigest === undefined || !revisionOverlapEnabled() ? Promise.resolve([])
    : reconstructRevisionQueue(state, startStudioExecution, options.runtime, options.revisionDigest, serverId, (runId) => contextForRun(state, runId));
  configureStudioScheduler(registry, options.maxConcurrentRuns, options.revisionDigest);
  // On a run store URL retention deletes aged runs in Postgres (a managed owner's pass is its revision gate); a pass that cannot run is reported, never fatal.
  let retention: { readonly first: StudioRetentionReport; stop(): void | Promise<void> };
  if (devStore.runStoreExternal) {
    try {
      retention = await scheduleStudioRetentionOnUrl(devStore, options.retentionIntervalMs, {
        ...(options.onRetentionFailure === undefined ? {} : { onFailure: options.onRetentionFailure }),
        ...(Object.hasOwn(options, "runtime") && options.runtime !== undefined ? { runtime: options.runtime } : {})
      });
    } catch (error) { await replica?.release(); unregister(); controls.close(); ownedStore?.close(); throw error; }
  } else {
    retention = scheduleStudioRetention(devStore, options.retentionIntervalMs,
      options.onRetentionFailure === undefined ? {} : { onFailure: options.onRetentionFailure });
  }
  // Trace files of runs that are gone (retention, a deleted thread) go when Studio starts.
  const calls: StudioCallsState = {
    contentLane,
    trace: StudioLocalTrace.forStore(devStore.location),
    prices: StudioPriceBook.forStore(devStore.location, project.root),
    keys: options.sessionKeys ?? new StudioSessionKeys({ ...(options.dev?.applySessionEnv === undefined ? {} : { apply: (values, sink) => options.dev!.applySessionEnv!(values, sink) }) })
  };
  // sync: StudioLocalTrace.sweep takes a synchronous exists predicate.
  try { const core = sqliteRunCore(devStore.runStore.index, devStore.runStore.events).index; calls.trace.sweep((runId) => core.get(runId) !== undefined); } catch { /* a trace file is best effort */ }
  // Env values only accumulate: one a save rotated out stays redacted in the runs that echoed it.
  const secrets = new StudioSecretValues(project.secretValues, project.exactSecretValues);
  const redact: StudioRedactor = secrets.redact;
  const telemetry = createStudioTelemetry({ ...(Object.hasOwn(options, "telemetry") && options.telemetry !== undefined ? options.telemetry : {}), serverMode: options.identity?.mode === "serve" ? "serve" : "dev" }); let startedAtMs: number | undefined; const state = serverState(project, devStore, registry, serverId, options, disabled, maxBodyBytes, outputTruncationBytes, origins.embedders, secrets, controls, calls, replica);
  bindStudioDeploymentStop(state, (runId) => cancelStudioRunWith(state, runId, "interrupt"));
  // Queued runs of a gone server: adopted and started here (or cancelled, with "cancel"). The scheduler is configured and the
  // state built, since an adopted run starts through them; but the sweep starts only once this server listens (below), so a
  // listen that fails leaves every queued run to the next server instead of adopting runs that no server will own.
  // On a run store URL the queued rows are in Postgres: the sweep reads and cancels them there. Adoption (resume) claims rows
  // through SQLite-only ownership writes, so on a URL a gone server's queued runs end cancelled, whichever mode is set.
  const sweepQueue = async (): Promise<void> => {
    const reconstructed = reconstruct().catch(() => undefined);
    void reconcileStudioStopCancellations(controls.deploymentStop).catch(() => undefined); // a peer's emergency stop reaches this process's runs.
    try {
      await (devStore.runStoreExternal ? cancelOrphanedQueuedRunsExternal(devStore, Object.hasOwn(options, "runtime") ? options.runtime : undefined)
        : onRestart === "cancel" ? cancelOrphanedQueuedRuns(devStore) : adoptOrphanedQueuedRuns(state, startStudioExecution));
    } finally { await reconstructed; }
  };
  // A model key given this session is redacted from every body and stream frame, like a manifest env value. It is kept in this
  // process only: never in a run store URL's shared mask set.
  const sessionOnly = new Set<string>();
  const stopKeys = calls.keys.onSecretValues((values) => { for (const value of values) sessionOnly.add(value); secrets.add(values); });
  // A reload swaps in the project the new worker loaded: entries, fingerprints, runnable entries, env values.
  const stopProject = options.dev?.onProject((next) => {
    Object.assign(state, projectState(next, devStore, registry, serverId, options, secrets, controls, calls, replica));
    secrets.add(next.secretValues, next.exactSecretValues);
  });
  // A worker names its values before its code runs, even one that then dies while loading.
  const stopSecrets = options.dev?.onSecretValues((values, exactValues) => { secrets.add(values, exactValues); });
  const stopRuns = options.dev?.onRunStarted((start) => recordRunGraph(state, start.runId, start.entryId, start.generation));
  let runMasks: StudioRunMasks | undefined;
  const stopDev = () => { stopProject?.(); stopRuns?.(); stopSecrets?.(); stopKeys(); runMasks?.close(); };
  const gate = new StudioRequestGate({
    bindHost, token: tokenCheck, origins, ...(options.onAuthenticatedOrigin === undefined ? {} : { onAuthenticatedOrigin: options.onAuthenticatedOrigin })
  });
  const connections = new Set<ServerResponse>();
  let closing = false;
  const requestTimeout = options.requestTimeoutMs ?? 20_000;
  const headersTimeout = Math.min(options.headersTimeoutMs ?? 15_000, requestTimeout);
  const connectionsCheckingInterval = Math.min(1_000, Math.max(50, Math.floor(requestTimeout / 2)));
  const server = createServer({ headersTimeout, requestTimeout, connectionsCheckingInterval }, (req, res) => {
    connections.add(res);
    res.once("close", () => connections.delete(res));
    // Consult the flag at header commit: an async handler (including SSE) can outlive close().
    const writeHead = res.writeHead.bind(res);
    type ResponseHeaders = OutgoingHttpHeaders | OutgoingHttpHeader[];
    res.writeHead = (statusCode: number, messageOrHeaders?: string | ResponseHeaders, headers?: ResponseHeaders) => {
      const message = typeof messageOrHeaders === "string" ? messageOrHeaders : undefined;
      let outgoing = typeof messageOrHeaders === "object" ? messageOrHeaders : headers;
      if (closing && !res.headersSent) {
        res.shouldKeepAlive = false;
        if (Array.isArray(outgoing)) {
          // Raw headers alternate name/value; remove both members of each Connection pair.
          const filtered = outgoing.filter((_, index, raw) => String(raw[index - index % 2]).toLowerCase() !== "connection");
          outgoing = [...filtered, "Connection", "close"];
        } else {
          outgoing = { ...outgoing };
          for (const name of Object.keys(outgoing)) {
            if (name.toLowerCase() === "connection") delete outgoing[name];
          }
          outgoing.connection = "close";
        }
      }
      return writeHead(statusCode, message, outgoing);
    };
    // Already-committed streams finish normally before their sockets are retired.
    res.once("finish", () => { if (closing) server.closeIdleConnections(); });
    void handleRequest(req, res, state, bindHost, redact, gate, Object.hasOwn(options, "beforeRoutes") ? options.beforeRoutes : undefined, telemetry);
  });
  const shutdown = async (stopSweep?: () => Promise<void>): Promise<void> => {
    closing = true;
    const controlWritesStopped = controls.deploymentStop.fenceWrites();
    const controlTimersStopped = controls.stopBackgroundWork();
    const sweepStopped = stopSweep?.() ?? Promise.resolve();
    const reconciliationStopped = closeStudioStopReconciler(controls.deploymentStop);
    server.closeIdleConnections();
    state.deploy.close();
    let outcomes: PromiseSettledResult<unknown>[] = [];
    let storageWorkTimedOut = false;
    try {
      const retentionStopped = retention.stop();
      stopDev();
      state.streams.closeAll();
      registry.abort();
      const draining = Promise.allSettled([registry.drain(CLOSE_TIMEOUT_MS), closeServer(server, connections), retentionStopped]);
      const storageWork = await Promise.allSettled([
        joinShutdownWork(sweepStopped, "orphan queue sweep"),
        joinShutdownWork(reconciliationStopped, "stop reconciliation"),
        joinShutdownWork(controlWritesStopped, "deployment stop work"),
        joinShutdownWork(controlTimersStopped, "control background work")
      ]);
      storageWorkTimedOut = storageWork.some((result) => result.status === "rejected");
      if (storageWorkTimedOut) outcomes = storageWork;
      else {
        outcomes = await draining;
        await calls.trace.flush(); // A run's last trace events reach their file before the store is let go.
      }
    } finally {
      // Release replica ownership after drains are accounted for; incomplete shutdown still stops renewal.
      unregister();
      const released = replica?.release();
      // Stop lease renewal, but after a storage timeout the release may be blocked on the same pool.
      if (!storageWorkTimedOut && released !== undefined) await joinShutdownWork(released, "replica lease release");
    }
    await recordStudioServerStopped(telemetry, startedAtMs); const errors = outcomes.filter((item) => item.status === "rejected").map((item) => item.reason);
    if (errors.length > 0) throw new AggregateError(errors, "Studio shutdown incomplete; external work or persistence may still be running");
    await controls.deploymentStop.close();
    controls.close();
    ownedStore?.close();
  };
  // Only worker-host mode isolates entry code from this token holder. In-process project/fixture
  // code can call core's public knownSecretValuesNow(), so registering here in those modes would hand
  // it the API token. Nothing sends this source (or this token) to the worker or its environment.
  // Register immediately before listening: setup failures above have no source to release, and no
  // request/model call can arrive yet. Retain it through the shutdown drain, even if that drain fails.
  const stopTokenSecrets = options.dev === undefined ? undefined : registerKnownSecretValuesSource(() => [tokenCheck.token]);
  try {
    let address: AddressInfo;
    try {
      // With a run store URL: this server's mask scope on the runs it executes and, with the key, the shared mask set, read once
      // before any request (a set that cannot be read fails the start).
      if (devStore.runStoreExternal) {
        runMasks = await startStudioRunMasks({ index: devStore.runStore.index, secrets, location: devStore.location, sessionOnly, serverId,
          heldLocally: (runId) => devStore.policies.get(runId) !== undefined,
          runtimeKey: runtimeKey(Object.hasOwn(options, "runtime") ? options.runtime : undefined),
          ...(Object.hasOwn(options, "sharedMasks") && options.sharedMasks !== undefined ? { shared: options.sharedMasks } : {}) });
        Object.assign(state, { masks: runMasks });
      }
      options.beforeListen?.(); await listen(server, bindHost, options.port ?? 0);
      const boundAddress = server.address();
      if (boundAddress === null || typeof boundAddress === "string") throw new Error("Studio server did not receive a TCP address");
      address = boundAddress;
    } catch (error) {
      try { await shutdown(); }
      catch (cleanupError) {
        const message = error instanceof Error ? error.message : "Studio listen failed";
        throw new AggregateError([error, cleanupError], message, { cause: error });
      }
      throw error;
    }
    await reconstruct().catch(() => undefined); // Listening: a refused takeover leaves the work accounted for the next tick.
    startedAtMs = recordStudioServerStarted(telemetry, { storeExternal: devStore.runStoreExternal, storeLocation: devStore.location, entryCount: state.project.entries.length, hasWorker: options.dev !== undefined, hasEmbedders: origins.embedders.length > 0 }); const port = address.port;
    const url = `http://${formatUrlHost(bindHost)}:${port}`;
    const stopSweep = scheduleOrphanedQueueSweep(sweepQueue, sweepInterval, true);
    let closePromise: Promise<void> | undefined;
    const handle: Omit<StudioServerHandle, "ownedQueuedRunCount" | "pendingRunCount" | "waitingRunCount" | "trackedRunCount"> = {
      server, host: bindHost, port, url,
      deploymentStop: controls.deploymentStop,
      get project() { return state.project; },
      manifest: state.legacy?.manifest, graph: state.legacy?.graph, recoveredRunIds,
      token: tokenCheck.token, pageUrl: studioPageLink(url, tokenCheck.token), allowedOrigins: origins.origins, embedOrigins: origins.embedders,
      retention: retention.first,
      threadCommandRuns: async (threadId) => (await studioThreadCommandRuns(state, threadId)).runIds,
      close: () => {
        if (closePromise !== undefined) return closePromise;
        let resolveClose!: (shutdown: Promise<void>) => void;
        closePromise = new Promise<void>((resolve) => { resolveClose = resolve; });
        resolveClose(shutdown(stopSweep).finally(stopTokenSecrets));
        return closePromise;
      }
    };
    // Live non-enumerable counts: dispatched queues are already tracked in completions, never counted twice.
    const queuedCount = () => existingStudioScheduler(state)?.ownedQueuedRunCount ?? 0;
    return Object.defineProperties(handle, {
      ownedQueuedRunCount: { get: queuedCount, enumerable: false },
      pendingRunCount: { get: () => registry.completions.size + queuedCount(), enumerable: false },
      waitingRunCount: { get: () => existingStudioScheduler(state)?.waitingRunCount ?? 0, enumerable: false },
      trackedRunCount: { get: () => registry.completions.size, enumerable: false }
    }) as StudioServerHandle;
  } catch (error) {
    stopTokenSecrets?.();
    throw error;
  }
}

function serverState(
  project: StudioProject, devStore: StudioDevStore, registry: StudioRunRegistry, serverId: string, options: StudioServerOptions,
  disabled: ReadonlySet<StudioRouteGroup>, maxBodyBytes: number, outputTruncationBytes: number | false, embedders: readonly string[], secrets: StudioSecretValues,
  controls: StudioControls, calls: StudioCallsState, replica?: StudioReplicaLease
): StudioServerState {
  const runEventsDisabledReason = Object.hasOwn(options, "runEventsDisabledReason") ? options.runEventsDisabledReason : undefined;
  const identity = options.identity ?? { mode: "dev" as const };
  const societyApprovers = (options.societyApprovers ?? (identity.mode === "dev" ? ["local"] : []))
    .map((approver) => approver.trim()).filter((approver) => approver.length > 0);
  const reads = {
    runs: devStore.runs, index: devStore.runStore.index, events: devStore.runStore.events, registry,
    ...(options.legacyRuns === undefined ? {} : { legacy: options.legacyRuns })
  };
  return {
    ...projectState(project, devStore, registry, serverId, options, secrets, controls, calls, replica), reads, controls, calls, secrets,
    ...(runEventsDisabledReason === undefined ? {} : { runEventsDisabledReason }),
    deploy: createStudioDeploy(options.identity?.mode === "serve" ? undefined : options.deploy, options.deployTarget),
    ...(options.configurableHeaders === undefined ? {} : { configurableHeaders: options.configurableHeaders }),
    ...(Object.hasOwn(options, "projectMemory") && options.projectMemory !== undefined ? { projectMemory: options.projectMemory } : {}),
    devStore, disabled, maxBodyBytes, ...(Object.hasOwn(options, "trustedRunBodyBytes") && options.trustedRunBodyBytes !== undefined ? { trustedRunBodyBytes: options.trustedRunBodyBytes } : {}), outputTruncationBytes, serverVersion: options.serverVersion ?? STUDIO_SERVER_VERSION,
    heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS, streams: new StudioOpenStreams(), dev: options.dev, embedders,
    ...(options.serveTokenSource === undefined ? {} : { serveTokenSource: options.serveTokenSource }),
    identity, societyApprovers, defaultMultitaskStrategy: options.defaultMultitaskStrategy,
    privateAskPrincipal: Object.hasOwn(options, "privateAskPrincipal") && options.privateAskPrincipal === true,
    ...(options.scriptApprovals === undefined ? {} : { scriptApprovals: { crossUserApprove: options.scriptApprovals.crossUserApprove === true } }),
    launchEnvironment: captureHostLaunchEnvironment()
  };
}

/** Everything in the server's state that comes from the project, rebuilt when a reload swaps the project. */
function projectState(
  project: StudioProject, devStore: StudioDevStore, registry: StudioRunRegistry, serverId: string, options: StudioServerOptions,
  secrets: StudioSecretValues, controls: StudioControls, calls?: StudioCallsState, replica?: StudioReplicaLease
) {
  const entries = new Map(project.entries.map((entry) => [entry.id, entry]));
  if (entries.size !== project.entries.length) throw new StudioProtocolError("invalid_manifest", "Two entries share one id");
  const fingerprints = new Map(project.entries.flatMap((entry) =>
    entry.body === undefined ? [] : [[entry.id, entryFingerprint(entry.kind, entry.body)] as const]));
  const executions = new Map<string, StudioExecutionContext>();
  for (const entry of project.entries) {
    if (entry.body?.fixture === undefined) continue;
    executions.set(entry.id, withReplicaIncarnation<StudioExecutionContext>({
      fixture: entry.body.fixture, childCheckpoints: devStore.childCheckpoints, ...(devStore.askedRuns === undefined ? {} : { askedRuns: devStore.askedRuns }), runs: devStore.runs, index: devStore.runStore.index, events: devStore.runStore.events, registry, server: serverId, secrets,
      breakpoints: controls.breakpoints, deploymentStop: controls.deploymentStop, askHandles: null, serve: options.identity?.mode === "serve",
      sessionDeleted: (workflowId, sessionId) => omegaAgentSessionDeleted(devStore.sqlite, workflowId, sessionId),
      toolApprovals: controls.toolApprovals,
      ...(Object.hasOwn(options, "runtime") && options.runtime !== undefined ? { runtime: options.runtime } : {}),
      ...(typeof options.outputTruncationBytes === "number" ? { outputTruncationBytes: options.outputTruncationBytes } : {}),
      ...(calls === undefined ? {} : { contentLane: calls.contentLane, localTrace: calls.trace, prices: calls.prices }),
      ...(calls?.contentLane !== "off" ? {} : {
        readReviewerNotes: (target) => new StudioReviewerNotesRead({ calls, devStore, reads: { runs: devStore.runs, registry,
          ...(options.legacyRuns === undefined ? {} : { legacy: options.legacyRuns }) }, controls }).read(target)
      }),
      ...(options.legacyRuns === undefined ? {} : { legacy: options.legacyRuns })
    }, replica));
  }
  const defaultEntry = defaultEntryOf(project);
  return {
    project, entries, fingerprints, defaultEntryId: defaultEntry?.id, executions,
    legacy: defaultEntry === undefined ? undefined : legacyView(defaultEntry.id, defaultEntry.body!.fixture!, options.fixture, devStore)
  } satisfies Partial<StudioServerState>;
}

/** Records the graph a new run started on (best effort: without it, drift compares the graph stored with the run). */
function recordRunGraph(state: StudioServerState, runId: string, entryId: string, generation: number): void {
  const entry = state.entries.get(entryId);
  if (entry?.body === undefined) return;
  try {
    const fingerprints = entryGraphFingerprints(entry.kind, entry.body);
    const hostEpoch = state.dev !== undefined && Object.hasOwn(state.dev, "hostEpoch") ? state.dev.hostEpoch : undefined;
    const graph = { runId, entryId, generation, fingerprints, recordedAt: new Date().toISOString(), ...(hostEpoch === undefined ? {} : { hostEpoch }) };
    // With a run store URL the graph is recorded in the run store, where every server reads it; otherwise in the local file, as before.
    if (state.devStore.runStoreExternal) void state.devStore.graphRecords.record(graph).catch(() => undefined);
    else state.devStore.runGraphs.record(graph);
  } catch { /* the run index row is missing (the run failed before it was written): nothing to attach it to */ }
}

function legacyView(entryId: string, fixture: StudioWorkflowFixture, given: StudioWorkflowFixture | undefined, devStore: StudioDevStore): StudioLegacyView {
  const workflow = fixture.workflow;
  const declared = createStudioManifest({
    workflowId: workflow.id,
    workflowName: workflow.name,
    ...(given?.manifest?.workflowVersion === undefined
      ? workflow.version === undefined ? {} : { workflowVersion: workflow.version }
      : { workflowVersion: given.manifest.workflowVersion }),
    ...(given?.manifest?.metadata === undefined ? {} : { metadata: given.manifest.metadata })
  });
  const resume = typeof devStore.runs.saveIf === "function";
  return { entryId, manifest: { ...declared, capabilities: { ...declared.capabilities, resume } }, graph: parseStudioGraph(graphFromWorkflow(workflow)) };
}

async function handleRequest(
  req: IncomingMessage, res: ServerResponse, state: StudioServerState, bindHost: string, redact: StudioRedactor, gate: StudioRequestGate,
  beforeRoutes: StudioServerOptions["beforeRoutes"], telemetry: StudioTelemetryController
): Promise<void> {
  // With a shared mask set every body and frame waits for a reload that started after it was written (http/reply.ts).
  const reply = createStudioReply(res, redact, state.masks?.shared === true ? state.masks.fresh : undefined);
  try {
    let url: URL | undefined;
    try { url = new URL(req.url ?? "/", `http://${formatUrlHost(bindHost)}`); } catch { url = undefined; }
    // Host, Origin and token are checked before anything else, an invalid URL included.
    try { if (gate.check(req, res, url?.pathname ?? "") === "answered") return; }
    catch (error) { req.resume(); reply.error(error); return; }
    if (url === undefined) { req.resume(); reply.error(new StudioProtocolError("invalid_request", "request URL is invalid")); return; }
    if (beforeRoutes !== undefined && await beforeRoutes(req, res, url.pathname, (value) => redactStudioValue(JSON.parse(JSON.stringify(value)), redact))) return; if (await telemetry.handleRequest(req, res, url.pathname, reply)) return;
    const found = matchStudioRoute(COMPILED_ROUTES, req.method ?? "", url.pathname, state.disabled);
    // With share links switched off their routes answer 404 share_disabled (the public read gives its own one 404).
    const match = found;
    // The caller holds a token here, so it is told why: sharing is off (never "route not found").
    if (match !== undefined && !runShareEnabled() && RUN_SHARE_PRIVATE_OPERATIONS.has(match.route.operationId ?? "")) {
      await drainRequest(req);
      throw new StudioProtocolError("share_disabled", "Sharing is turned off on this server.", 404);
    }
    if (match !== undefined) {
      admitServeKey(req.headers, state.identity.mode === "serve");
      // A pending audit append must not reject an unrelated write only after its handler has changed state: refuse
      // it here, before any effect. Only deletion, verify and the emergency stop are exempt (see PREFLIGHT_EXEMPT).
      if (match.route.group === "api" && match.route.method !== "GET" && !PREFLIGHT_EXEMPT.has(match.route.operationId ?? "")) state.controls.keys.deliverDeletion();
      const context = { req, res, url, params: match.params, reply, state, ...(gate.tokenAccepted(req) ? { tokenAccepted: true as const } : {}) };
      // A run store URL: a route on a run another mask scope executed is refused before it runs (runs/run-masks.ts).
      if (state.masks !== undefined) {
        try { await checkMaskedRoute(state, req.method ?? "", match.route.operationId, match.params); }
        catch (error) { await drainRequest(req); throw error; }
      }
      if (STUDIO_WORK_OPERATIONS.has(match.route.operationId ?? "")) {
        await state.controls.deploymentStop.withAdmission(() => match.route.handle(context));
      } else if ((req.method === "GET" && !match.route.path.endsWith("/stream"))
        || ["queryThreadHistory", "countThreads"].includes(match.route.operationId ?? "")) {
        await withReviewerNotesRead(state, () => match.route.handle(context));
      } else await match.route.handle(context);
      return;
    }
    await drainRequest(req);
    if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(req.method ?? "")) throw new StudioProtocolError("method_not_allowed", "method not allowed", 405);
    throw new StudioProtocolError("not_found", "route not found", 404);
  } catch (error) { reply.error(error); }
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

async function joinShutdownWork(work: Promise<unknown>, label: string): Promise<void> {
  // Use the same shutdown budget as the run and HTTP drains.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Studio ${label} did not settle within ${CLOSE_TIMEOUT_MS} ms`)), CLOSE_TIMEOUT_MS);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function closeServer(server: Server, connections: Set<ServerResponse>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { for (const res of connections) res.destroy(); server.closeAllConnections(); resolve(); }, CLOSE_TIMEOUT_MS);
    timer.unref();
    server.close((error) => {
      clearTimeout(timer);
      if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error); else resolve();
    });
  });
}

import { createStudioTelemetry, recordStudioServerStarted, recordStudioServerStopped, type StudioTelemetryController, type StudioTelemetryOptions } from "../telemetry/routes.js";
