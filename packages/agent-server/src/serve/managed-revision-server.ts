import { openPostgresRevisionLedger, revisionOverlapEnabled, StudioDevStore } from "@omega/studio";
import { DEFAULT_SERVE_PORT, type AgentServerOptions } from "./agent-server.js";
import { prepareAgentServerRevision, RevisionActivationError } from "./agent-server-revision.js";
import { readRevisionAdmissionGeneration, readRevisionAdmissionGenerationFromUrl } from "./revision-runtime.js";
import { deploymentStamp } from "./health.js";
import { revisionControlActor, startRevisionControlServer, type RevisionActivationRequest, type RevisionActivationReceipt, type RevisionControlState, type DeploymentStopControl, type RevisionStopRequest } from "./revision-control.js";
import { createRevisionOverlapControl } from "./revision-overlap-control.js";
import { checkPlatformCredentialDigest, checkRevisionControlDigest, isServeTokenDigest, PLATFORM_CREDENTIAL_DIGEST_ENV, REVISION_CONTROL_DIGEST_ENV } from "./token.js";

const OWNERSHIP_LOST = "Revision ownership lost";

/** Options for `prepareManagedRevisionServer`: the `omega serve` options plus the revision mode (`bootstrap` for the first
 * revision, `candidate` for a replacement), the control endpoint's port (distinct from the serving port), the expected
 * admission generation, an optional deployment stop control and a callback once the revision is active. The control
 * credential's digest is read from the environment and removed from it; one equal to the serve token's digest or the
 * platform credential digest is refused, and so is a root serving user. */
export interface ManagedRevisionOptions extends AgentServerOptions {
  readonly revisionMode: "bootstrap" | "candidate";
  readonly revisionControlPort: number;
  readonly revisionAdmissionGeneration?: number;
  /** Own uid source for tests; defaults to process.getuid when available. */
  readonly getuid?: () => number;
  /** Host-only: opens POST /revision/stop and /revision/resume on the 127.0.0.1 control endpoint (control credential only; never
   * a public serve route). A call's actor is recorded as `revision-control:` + its `by`. Normally the server's own `deploymentStop`. */
  readonly deploymentStopControl?: DeploymentStopControl;
  readonly onActive?: (receipt: RevisionActivationReceipt) => void;
}
/** No asynchronous startup until ready(); close() can cancel even an unfinished preparation. */
export function prepareManagedRevisionServer(options: ManagedRevisionOptions) {
  const config = Object.assign(Object.create(null), options) as ManagedRevisionOptions;
  const env = Object.assign(Object.create(null), config.env ?? process.env) as NodeJS.ProcessEnv;
  const controlDigest = env[REVISION_CONTROL_DIGEST_ENV];
  delete env[REVISION_CONTROL_DIGEST_ENV];
  if (typeof controlDigest !== "string" || !isServeTokenDigest(controlDigest)) throw new Error("Managed revision requires a control credential digest");
  // The platform digest is read as the front reads it (the option, else the variable; empty is none). The front checks
  // it against the serve token's digest; only this step holds the control digest.
  const platform = Object.hasOwn(config, "platformCredentialDigest") && config.platformCredentialDigest !== undefined ? config.platformCredentialDigest
    : Object.hasOwn(env, PLATFORM_CREDENTIAL_DIGEST_ENV) ? env[PLATFORM_CREDENTIAL_DIGEST_ENV] : undefined;
  if (typeof platform === "string" && platform.trim() !== "") checkPlatformCredentialDigest(platform.trim().toLowerCase(), [controlDigest]);
  // Likewise the serve token's digest, before serving is prepared: the public bearer cannot pass for the control credential.
  // A missing or empty token is left to the serving step's own refusal.
  const serveToken = Object.hasOwn(config, "token") ? config.token : undefined;
  if (typeof serveToken === "string" && serveToken.length > 0) checkRevisionControlDigest(controlDigest, serveToken);
  const generation = config.revisionAdmissionGeneration;
  const stamp = deploymentStamp(env);
  const stopControl = config.deploymentStopControl;
  if (!["candidate", "bootstrap"].includes(config.revisionMode) || !Number.isInteger(config.revisionControlPort) ||
      config.revisionControlPort < 0 || config.revisionControlPort > 65535 || stamp === null ||
      (config.revisionControlPort !== 0 && config.revisionControlPort === (config.port ?? DEFAULT_SERVE_PORT)) ||
      (config.revisionMode === "bootstrap" && generation === undefined) ||
      (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 0 || generation >= Number.MAX_SAFE_INTEGER))) {
    throw new Error("Invalid managed revision configuration");
  }
  const getuid = config.getuid ?? process.getuid;
  if (typeof getuid === "function" && getuid() === 0) {
    throw new Error("Managed revision control requires a non-root serving user");
  }
  const candidate = prepareAgentServerRevision({ ...config, env, managedRuntime: { expectedAdmissionGeneration: generation ?? 0 } });
  let bootstrap: StudioDevStore | undefined;
  // With a run store URL the revision ledger is the Postgres database's, not the bootstrap SQLite file's.
  let bootstrapLedger: Awaited<ReturnType<typeof openPostgresRevisionLedger>> | undefined;
  let control: Awaited<ReturnType<typeof startRevisionControlServer>> | undefined;
  let current: RevisionControlState;
  let acknowledged: RevisionActivationRequest | undefined;
  let closed = false;
  let readiness: Promise<{ controlPort: number; phase: RevisionControlState["phase"] }> | undefined;
  let closing: Promise<void> | undefined;
  const activate = async (request: RevisionActivationRequest) => {
    if (closed) throw new Error("Managed revision is closed");
    const previous = current;
    if (current.phase === "prepared") current = { ...current, phase: "activating" };
    try {
      const receipt = await candidate.activate(request);
      current = receipt;
      if (acknowledged === undefined) {
        acknowledged = request; // Private callback: transport has validated and copied every own field.
        if (!closed) config.onActive?.(receipt);
      }
      return receipt;
    } catch (error) {
      if (error instanceof RevisionActivationError) {
        const retryableTickets = error.committedAdmissionGeneration === undefined &&
          error.cause instanceof Error && error.cause.message === "Revision admission refused: tickets";
        if (retryableTickets && previous.phase === "prepared" && current.phase === "activating") current = previous;
        else current = { ...current, phase: "failed",
          ...(error.committedAdmissionGeneration === undefined ? {} : { committedAdmissionGeneration: error.committedAdmissionGeneration }) };
      } else if (previous.phase === "prepared" && current.phase === "activating") current = previous;
      throw error;
    }
  };
  // The runtime's ownership gate refuses with exactly this message (revision-runtime.ts and the Studio ledgers; its renewal reads it so too).
  const superseded = async (error: unknown): Promise<boolean> => (error instanceof Error && error.message === OWNERSHIP_LOST) ||
    await candidate.standingAsync().then(standing => standing === "superseded", () => false);
  const ready = () => readiness ??= (async () => {
    if (closed) throw new Error("Managed revision is closed");
    const restartGeneration = config.runStoreUrl === undefined ? await readRevisionAdmissionGeneration(config.storePath, stamp)
      : await readRevisionAdmissionGenerationFromUrl(config.runStoreUrl, stamp);
    if (closed) throw new Error("Managed revision is closed");
    // Bootstrap and proven restarts restore live WAL after a clean shutdown; new candidates stay read-only.
    if (config.revisionMode === "bootstrap" || restartGeneration !== undefined) {
      bootstrap = await StudioDevStore.open({ location: config.storePath });
      if (config.runStoreUrl !== undefined) bootstrapLedger = await openPostgresRevisionLedger(config.runStoreUrl);
    }
    const evidence = await candidate.ready();
    if (evidence.runtime === undefined) throw new Error("Managed revision requires a deployment stamp");
    const prepared = { protocol: 1, phase: "prepared", runtime: evidence.runtime } as const;
    current = prepared;
    control = await startRevisionControlServer({ host: "127.0.0.1", port: config.revisionControlPort,
      tokenDigest: controlDigest.toLowerCase(),
      ...(stopControl === undefined ? {} : {
        // The recorded actor names the control path; the control has already refused one Studio would refuse once prefixed.
        stop: (request: RevisionStopRequest) => stopControl.stop({ by: revisionControlActor(request.by),
          ...(Object.hasOwn(request, "reason") ? { reason: request.reason! } : {}), ...(Object.hasOwn(request, "cancelInFlight") ? { cancelInFlight: request.cancelInFlight! } : {}) }),
        resume: (request: RevisionStopRequest) => stopControl.resume({ by: revisionControlActor(request.by) }),
        ...(typeof stopControl.state === "function" ? { stopState: () => stopControl.state!() } : {}) }),
      // Revision overlap routes, with revision overlap on: the shared-store operations over this boot's writable store (absent until it holds one).
      ...(revisionOverlapEnabled() ? { overlap: createRevisionOverlapControl(() => candidate.writableStore?.() ?? (bootstrapLedger === undefined ? bootstrap : { revisionLedger: bootstrapLedger })) } : {}),
      ready: async () => { if (current.phase !== "prepared") throw new Error("Revision is not prepared"); return prepared; }, activate,
      compensate: async (request) => { const receipt = await candidate.compensate(request); current = receipt; return receipt; },
      // GET state is observation only: it never calls activate, and an unknown read (thrown) leaves the cached receipt unchanged.
      state: async () => {
        if (acknowledged !== undefined && current.phase === "active" && await candidate.standingAsync() === "superseded") current = { ...current, phase: "ownership-lost" };
        return current;
      },
      // Mutating stop/resume keep their exact-acknowledgement replay recheck. Only a positive supersession latches ownership-lost:
      // the runtime gate's own refusal, or a read-only standing that answers superseded. Any other failure (a store or connection
      // error, an unknown standing) is rethrown, so that one call is refused before the control consumes its opSeq and nothing latches.
      authority: async () => {
        if (acknowledged !== undefined) {
          try { await candidate.activate(acknowledged); }
          catch (error) {
            if (!await superseded(error)) throw error;
            current = { ...current, phase: "ownership-lost" };
          }
        }
        return current;
      } });
    if (closed) throw new Error("Managed revision is closed");
    if (restartGeneration !== undefined) {
      try {
        await activate({ operationId: `restart-${prepared.runtime.incarnation}`,
          runtime: prepared.runtime, expectedAdmissionGeneration: restartGeneration });
      } catch (error) {
        // A competing admission won the CAS. Do not retry against its newer generation or serve.
        if (!(error instanceof RevisionActivationError) || error.committedAdmissionGeneration !== undefined) throw error;
        current = prepared;
      }
    } else if (config.revisionMode === "bootstrap") await activate({ operationId: `bootstrap-${prepared.runtime.incarnation}`,
      runtime: prepared.runtime, expectedAdmissionGeneration: generation! });
    return { controlPort: control.port, phase: current.phase };
  })();
  const close = (): Promise<void> => {
    closed = true;
    const stopped = candidate.close(); // Mark closed synchronously, before waiting for read-only readiness.
    return closing ??= (async () => {
      await readiness?.catch(() => undefined);
      try { await control?.close(0); await stopped; }
      finally { bootstrap?.close(); await bootstrapLedger?.close(); }
    })();
  };
  const serving = () => {
    if (closed || typeof candidate.deploymentStop !== "function") throw new Error("Managed revision is not serving");
    return candidate.deploymentStop();
  };
  /**
   * Host-only. This boot's own Studio deployment stop, once it serves: refused (thrown) before activation succeeded and after
   * close; it never opens a Studio or store of its own. The host passes it back as `deploymentStopControl`, which makes it
   * reachable only through the revision control endpoint's POST /revision/stop and /revision/resume (127.0.0.1 only, control
   * credential only); it is never exposed on the public serve routes.
   */
  const deploymentStop: DeploymentStopControl = Object.freeze({
    stop: async (request: { by: string; reason?: string; cancelInFlight?: boolean }) => (await serving().stop({ by: request.by,
      ...(request.reason === undefined ? {} : { reason: request.reason }), ...(request.cancelInFlight === undefined ? {} : { cancelInFlight: request.cancelInFlight }) })).stopped,
    // The host's resume (operator credential) lifts the stop row at the version it reads, whichever revision wrote it last.
    resume: async (request: { by: string }) => (await serving().resume({ by: request.by, current: true })).stopped,
    state: async () => serving().state().stopped
  });
  return { ready, close, deploymentStop };
}
/** A prepared managed revision. `ready()` prepares it and opens its loopback control endpoint: a candidate stays prepared
 * until an authenticated activation, while a bootstrap revision (or a proven restart) activates itself. `close()` stops it,
 * including a preparation that has not finished. `deploymentStop` is host-only: it acts on the activated boot's own Studio
 * deployment stop (the stop its /health shows) and refuses before activation and after close; it is reachable only through the
 * 127.0.0.1 revision control endpoint with the control credential (POST /revision/stop and /revision/resume, recorded as
 * `revision-control:` + the request's actor) when the host passes it as `deploymentStopControl`, and is never exposed on the
 * public serve routes. */
export type ManagedRevisionServer = ReturnType<typeof prepareManagedRevisionServer>;
