import path from "node:path";
import { MASK_KEY_ENV, openPostgresRevisionLedger, revisionOverlapEnabled, StudioDevStore, type FloorAnchor, type ManagedStoreEvidence, type StudioDeploymentStop,
  type StudioStoreExclusion } from "@omega/studio";
import { servingDeploymentStop, startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { configureDispatch } from "./dispatch-credential.js";
import { deploymentStamp } from "./health.js";
import { createRevisionRuntime } from "./revision-runtime.js";
import { createAdmissionGate } from "./revision-staging.js";
import { ADMISSION_REFUSAL, copyRevisionReadyGrant, type RevisionActivationRequest, type RevisionActivationReceipt, type RevisionCompensationRequest, type RevisionControlRuntime,
  type RevisionReadyGrant } from "./revision-control.js";

export interface PreparedAgentServerRevision {
  /** Validates the existing live-WAL store only; no project code, listeners or writers start. */
  /** This boot's identity, known before preparation: its `incarnation` binds a per-boot grant (GET /revision/state reports it). */
  readonly runtime?: RevisionControlRuntime;
  /** With revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) a managed boot also loads its code here (`codeReady`), and starts nothing else until activate(). */
  ready(grant?: RevisionReadyGrant): Promise<{ readonly projectPath: string; readonly storePath: string; readonly runtime?: RevisionControlRuntime; readonly prepared?: ManagedStoreEvidence;
    readonly codeReady?: true }>;
  /** Acknowledges this boot and commits admission before starting serving writers. */
  activate(request: RevisionActivationRequest): Promise<RevisionActivationReceipt>;
  /** Read-only current/superseded standing of the activated boot; throws when unknown. Never activates. SQLite stores only: {@link standingAsync} answers for any store. */
  standing(): "current" | "superseded";
  /** {@link standing} for any store, including a Postgres run store. */
  standingAsync(): Promise<"current" | "superseded">;
  /** Re-elect this already-serving boot without restarting its serving lifecycle. */
  compensate(request: RevisionCompensationRequest): Promise<RevisionActivationReceipt>;
  /** Idempotent; also waits for and closes an activation already in progress. */
  close(): Promise<void>;
  /** Revision overlap routes: this boot's writable shared store once activation opened it; undefined before (a prepared candidate). */
  writableStore?(): Pick<StudioDevStore, "revisionLedger"> | undefined;
  /** The activated boot's own Studio deployment stop (the one its /health reads); throws before activation succeeded and once closed. Never opens a Studio or store. */
  deploymentStop?(): StudioDeploymentStop;
}

// A channel mount's own fixed refusal (its fault()), and the admission CAS's own fixed refusals (the cause a deploy prints when a
// cutover fails): the only startup failures the activation error carries on.
const CHANNEL_REFUSAL = /^(?:Gmail|Slack|Teams|Telegram|WhatsApp) channel operation failed$/;
const TICKETS_REFUSAL = "Revision admission refused: tickets";

export class RevisionActivationError extends Error {
  /**
   * `cause` is set only when activation stopped on a channel's or the admission CAS's own fixed refusal, as a fresh Error with that message and
   * nothing else, so the serving host can map it (exit 2 with the fields to check). Any other failure is dropped: its
   * message or stack could hold paths, URLs or provider text, and the host may print this error.
   */
  constructor(readonly committedAdmissionGeneration: number | undefined, cause?: unknown) {
    const refusal = cause instanceof Error && (CHANNEL_REFUSAL.test(cause.message) || ADMISSION_REFUSAL.test(cause.message)) ? new Error(cause.message) : undefined;
    super(committedAdmissionGeneration === undefined ? "Activation failed before admission commit" : "Admission committed but not serving",
      refusal === undefined ? undefined : { cause: refusal });
  }
}
function own(value: unknown, field: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
}

/** What the admission CAS runs on: a SQLite store opened for admission, or (with a run store URL) the ledger of the database that holds the runs. */
interface AdmissionAuthority {
  readonly store: Pick<StudioDevStore, "revisionLedger"> & Partial<Pick<StudioDevStore, "revisionOwnership" | "sqlite">>;
  /** Brings the SQLite store's schema up, only after the admission CAS committed. */
  migrate(): void;
  close(): void | Promise<void>;
}

/** Readiness is read-only schema evidence; only an exact acknowledgement can elect this boot. */
export function prepareAgentServerRevision(options: AgentServerOptions): PreparedAgentServerRevision {
  const projectPath = Object.hasOwn(options, "projectPath") ? options.projectPath : undefined;
  const storePath = Object.hasOwn(options, "storePath") ? options.storePath : undefined;
  const token = Object.hasOwn(options, "token") ? options.token : undefined;
  if (typeof projectPath !== "string" || projectPath.length === 0 ||
      typeof storePath !== "string" || storePath.length === 0 || storePath === ":memory:" ||
      typeof token !== "string" || token.length === 0) {
    throw new Error("Candidate requires own projectPath, file-backed storePath and token options");
  }
  // Capture own top-level options and resolve paths before any asynchronous lifecycle work.
  const config: AgentServerOptions = {
    ...options, projectPath: path.resolve(projectPath), storePath: path.resolve(storePath), token,
    env: Object.assign(Object.create(null), own(options, "env") ?? process.env)
  };
  // Reject malformed keys before electing this boot. Serve receives the same private environment snapshot.
  configureDispatch(config.env!);
  const stamp = deploymentStamp(config.env);
  // a candidate booted stopped (a redeploy of a stopped deployment starts it so) carries that stop into its admission, so the
  // stop does not refuse its takeover; it serves stopped (startAgentServer reads the same variable) and refuses new runs until a start.
  const bootStopped = config.env!.OMEGA_DEPLOYMENT_STOPPED, carriedStop = bootStopped === "1" || bootStopped === "true";
  // A managed revision on a run store URL shares its deployment's mask set: without the key it refuses before any admission write.
  const maskKey = config.env![MASK_KEY_ENV];
  if (config.runStoreUrl !== undefined && stamp !== null && (maskKey === undefined || maskKey === "")) {
    throw new Error(`A managed revision on a run store URL needs its deployment's mask key: set ${MASK_KEY_ENV}. Redeploy with omega deploy, which gives every revision the key.`);
  }
  const managed = stamp === null ? undefined : createRevisionRuntime(stamp, config.managedRuntime ?? { expectedAdmissionGeneration: 0 });
  const evidence = Object.freeze({ projectPath: config.projectPath, storePath: config.storePath, ...(managed === undefined ? {} : { runtime: managed.identity }) });
  // With revision overlap on, the managed start is staged at ready() and parks after its code loads; activate() enables admission.
  const gate = managed !== undefined && revisionOverlapEnabled() ? createAdmissionGate() : undefined;
  let serving: Promise<AgentServerHandle> | undefined;
  let candidate: Awaited<ReturnType<typeof StudioDevStore.openCandidate>> | undefined;
  let authority: AdmissionAuthority | undefined;
  let handle: AgentServerHandle | undefined;
  let acknowledgement: string | undefined;
  let readiness: Promise<typeof evidence & { readonly prepared?: ManagedStoreEvidence; readonly codeReady?: true }> | undefined;
  let taken: string | undefined; // the one grant this boot's readiness was (or is being) prepared with
  let activation: Promise<RevisionActivationReceipt> | undefined;
  let activated = false;
  let closing: Promise<void> | undefined;
  let closed = false;
  const openAuthority = async (): Promise<AdmissionAuthority> => {
    if (config.runStoreUrl === undefined) {
      const store = await StudioDevStore.openForAdmission({ location: config.storePath });
      return { store, migrate: () => store.migrate(), close: () => store.close() };
    }
    // A run store URL: the admission CAS is one transaction on the database that holds the runs; the SQLite file takes no part in it.
    // The schema is touched only where it does not exist yet (a first boot): a candidate that is refused leaves a shared database as the live revision has it.
    const ledger = await openPostgresRevisionLedger(config.runStoreUrl, { migrate: false });
    try {
      if (!await ledger.initialized()) await ledger.migrate();
    } catch (error) { await ledger.close().catch(() => undefined); throw error; }
    return { store: { revisionLedger: ledger }, migrate: () => undefined, close: () => ledger.close() };
  };
  const ensureOpen = () => {
    if (closed) throw new Error("Prepared agent server revision is closed");
  };
  const closeCandidate = () => {
    const current = candidate;
    candidate = undefined;
    current?.close();
  };
  const ready = async (grant?: RevisionReadyGrant): Promise<typeof evidence & { readonly prepared?: ManagedStoreEvidence; readonly codeReady?: true }> => {
    ensureOpen();
    const preparation = own(config.managedRuntime, "preparation");
    // Per-boot closed preparation (no exclusion pinned at create): readiness needs the host's fresh grant for THIS boot (its
    // incarnation), re-verified against the main file's actual stat. A boot without it refuses a grant rather than ignoring it.
    const perBoot = managed !== undefined && own(preparation, "mode") === "closed" && own(preparation, "exclusion") === undefined;
    if (grant !== undefined && !perBoot) throw new Error("This boot takes no per-boot preparation grant");
    if (grant !== undefined) {
      grant = copyRevisionReadyGrant(grant); // the wire's exact shape for direct callers too (decimal 64-bit dev/ino)
      if (grant.incarnation !== managed!.identity.incarnation) throw new Error("This preparation grant is for another boot");
      // Taken once: a different grant while an attempt is in flight, or after success, is refused (never the cached answer).
      const key = JSON.stringify([own(grant, "volume"), own(grant, "incarnation")]);
      if (readiness !== undefined && taken !== key) throw new Error("A different preparation grant was already taken");
      taken = key;
    }
    readiness ??= (async () => {
      // Versioned contract: one-shot exact-store evidence replaces, never follows, the legacy live-WAL candidate open.
      const exclusion: StudioStoreExclusion | undefined = perBoot ? (grant === undefined ? undefined : { kind: "writer-excluded", volume: grant.volume })
        : own(preparation, "exclusion") as StudioStoreExclusion | undefined;
      const prepared = preparation === undefined || managed === undefined ? undefined : await StudioDevStore.prepareExistingManaged({
        location: config.storePath, deploymentId: managed.identity.deploymentId, mode: own(preparation, "mode") as "live" | "closed",
        ...(exclusion === undefined ? {} : { exclusion })
      });
      if (prepared === undefined) candidate = await StudioDevStore.openCandidate({ location: config.storePath });
      if (closed) {
        closeCandidate();
        ensureOpen();
      }
      if (gate !== undefined) {
        serving ??= startAgentServer({ ...config, preparedRuntime: managed!, stage: gate.stage });
        serving.catch(() => undefined);
        await Promise.race([gate.code, serving]);
        ensureOpen();
      }
      return prepared === undefined && gate === undefined ? evidence
        : Object.freeze({ ...evidence, ...(prepared === undefined ? {} : { prepared }), ...(gate === undefined ? {} : { codeReady: true as const }) });
    })().catch((error: unknown) => {
      // A missing, stale or mismatched per-boot grant is unknown; the host may retry with a fresh one. Wrapped once, here.
      if (perBoot) { readiness = undefined; taken = undefined; }
      throw error;
    });
    return readiness;
  };
  const activate = async (request: RevisionActivationRequest): Promise<RevisionActivationReceipt> => {
    ensureOpen();
    const operationId = own(request, "operationId"), generation = own(request, "expectedAdmissionGeneration"), runtime = own(request, "runtime");
    if (typeof operationId !== "string" || operationId.length === 0 || operationId.length > 256 ||
        typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0 || generation >= Number.MAX_SAFE_INTEGER ||
        managed === undefined || !Object.entries(managed.identity).every(([field, value]) => own(runtime, field) === value)) {
      throw new Error("Invalid activation acknowledgement");
    }
    const key = JSON.stringify([operationId, generation]);
    if (acknowledgement !== undefined && acknowledgement !== key) throw new Error("Conflicting activation acknowledgement");
    acknowledgement = key;
    if (activation === undefined) {
      let current!: Promise<RevisionActivationReceipt>;
      current = (async () => {
        let committed: number | undefined;
        try {
          await ready();
          ensureOpen();
          closeCandidate();
          // Admission first: the CAS runs on a store opened without schema setup or core's records, so a candidate that is
          // never admitted leaves the shared store as the live revision has it. The schema is brought up only after the CAS
          // committed; startAgentServer then opens the store and core's records itself.
          authority = await openAuthority();
          ensureOpen();
          const binding = own(request, "binding"), owner = own(request, "expectedOwner"), ticket = own(request, "ticket"), anchor = own(request, "anchor");
          await managed.startAsync(authority.store, () => {}, generation, operationId, binding as string | undefined, {
            ...(owner === undefined ? {} : { expectedOwner: owner as RevisionControlRuntime | null }),
            ...(ticket === undefined ? {} : { ticket: ticket as string }), ...(anchor === undefined ? {} : { anchor: anchor as FloorAnchor }),
            ...(carriedStop ? { carriedStop: true as const } : {}) });
          committed = generation + 1;
          authority.migrate();
          await managed.verify();
          gate?.admit(); // Explicit admission enable: the staged start continues only after the admission commit above.
          handle = await (serving ?? startAgentServer({ ...config, preparedRuntime: managed }));
          await managed.verify();
          activated = true;
          return Object.freeze({ protocol: 1, phase: "active", operationId, runtime: managed.identity, committedAdmissionGeneration: committed });
        } catch (error) {
          // A pre-commit tickets refusal is transient while the predecessor finishes admitting in-flight requests:
          // keep the staged candidate parked so a retry can admit cleanly, and release the authority handle before clearing memoization.
          if (committed === undefined && !closed && error instanceof Error && error.message === TICKETS_REFUSAL) {
            const opened = authority;
            authority = undefined;
            try { await opened?.close(); } catch { /* best-effort authority cleanup before retry */ }
            if (activation === current && !closed) {
              activation = undefined;
              acknowledgement = undefined;
            }
            throw new RevisionActivationError(committed, error);
          }
          gate?.refuse();
          const started = handle ?? await serving?.catch(() => undefined);
          if (started !== undefined) await started.close().catch(() => undefined);
          managed.stop();
          throw new RevisionActivationError(committed, error);
        }
      })();
      activation = current;
    }
    const receipt = await activation;
    await managed.verify(); // Replays must still own this exact committed generation and live lease.
    return receipt;
  };
  const compensate = async (request: RevisionCompensationRequest): Promise<RevisionActivationReceipt> => {
    ensureOpen();
    if (!activated || managed === undefined) throw new Error("Revision has not activated successfully");
    // a boot that serves stopped re-elects stopped, so a stopped deployment's stop does not refuse its compensation.
    const servingStopped = handle !== undefined && servingDeploymentStop(handle)?.state().stopped != null;
    return managed.compensateAsync(request, servingStopped);
  };
  const close = (): Promise<void> => {
    closed = true;
    closing ??= (async () => {
      // Preparation errors belong to ready(); they must not prevent resource cleanup.
      gate?.refuse(); // An unadmitted staged start stops its code and starts nothing else.
      await readiness?.catch(() => undefined);
      closeCandidate();
      await activation?.catch(() => undefined);
      if (handle === undefined) await serving?.catch(() => undefined);
      try { await handle?.close(); }
      finally { managed?.stop(); await authority?.close(); }
    })();
    return closing;
  };
  const standing = () => {
    if (!activated || managed === undefined) throw new Error("Revision has not activated successfully");
    return managed.standing();
  };
  const standingAsync = async () => {
    if (!activated || managed === undefined) throw new Error("Revision has not activated successfully");
    return managed.standingAsync();
  };
  const writableStore = () => closed || authority === undefined ? undefined : authority.store;
  const deploymentStop = () => {
    const stop = closed || !activated || handle === undefined ? undefined : servingDeploymentStop(handle);
    if (stop === undefined) throw new Error("Revision is not serving");
    return stop;
  };
  return { ...(managed === undefined ? {} : { runtime: managed.identity }), ready, activate, compensate, standing, standingAsync, close, writableStore, deploymentStop };
}
