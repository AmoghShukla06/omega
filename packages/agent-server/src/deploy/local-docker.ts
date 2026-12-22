// `omega deploy --local-docker`: one concern, one deploy of a project to this machine's Docker. Check the
// project (its entries, its build settings and its dependencies, refused with the fix before anything is
// built), bundle it, make sure the runtime image exists (building it from the workspace when it does not),
// build or reuse the dependency image its lockfile keys, build revision N's image FROM it, then replace
// revision N-1: on a distinct port keep it serving through N's readiness and record CAS, then drain it.
// Same-port replacement retains stop/start behavior. Both share the run store volume; failed readiness
// restores N-1 only while this attempt still owns the captured record generation.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { createHash, createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { checkLocalDeploySecrets, localDeploySecretsPath, LocalDeploySecretsRefused, readLocalDeploySecrets, writeLocalDeploySecrets } from "./local-deploy-secrets.js";
import { checkImageUri, inspectServingImage } from "./local-image-source.js";
import { MASK_KEY_ENV } from "@omega/studio";
import { ensureLocalPostgres, localPostgresNames, recordedRunStore, resolveRunStore, runStoreProblem, runStoreRecordFields, runStoreServe, RUN_STORE_URL_ENV, type LocalRunStore } from "./local-run-store.js";

/** Managed revisions take a run store URL with OMEGA_RUN_STORE_MASK_KEY and open their revision ledger there (agent-server.ts). */
import { containerImageOf } from "./container-dockerfile.js";
import { recordedRevisionDigest, REVISION_DIGEST_ENV, revisionCodeDigest } from "./revision-digest.js";
import { STUDIO_PROJECT_MANIFEST_FILE, type StudioDeployPhase, type StudioEntryList } from "@omega/studio-protocol";
import { BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE } from "@omega/studio-adapter-bridge";
import { mintServeToken, SERVE_TOKEN_ENV, serveTokenDigest, writeServeTokenFile,
  mintRevisionControlCredential, PLATFORM_CREDENTIAL_DIGEST_ENV, REVISION_CONTROL_DIGEST_ENV, revisionControlDigest } from "../serve/token.js";
import { bundleProject, type ProjectBundle } from "./bundle.js";
import { dockerOk, spawnDocker, type DockerResult, type DockerRunner } from "./docker-runner.js";
import { RUN_STORE_COPY_DIR, runStoreCopy } from "./run-store-copy.js";
import { CONTAINER_STOP_TIMEOUT_S, MANAGED_REVISION_RUNTIME_CONTRACT, projectServeCommand, SERVE_CONTAINER_PORT, serveGraceMsFor } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";

function isTerminalHealthWaitError(error: unknown): boolean {
  return error instanceof Error && error.name === "HealthWaitError" && Object.hasOwn(error, "terminalEntryDiagnostics") && (error as { readonly terminalEntryDiagnostics?: unknown }).terminalEntryDiagnostics !== undefined;
}
import { buildProjectImage, ensureDependencyImage, readImageSbom, relabelImage, type DependencyImage } from "./local-images.js";
import { KEPT_REVISION_IMAGES, retentionWarning, revisionImageHistory, revisionList, rollbackTargetsSentence, sourceBuildRevision } from "./local-image-history.js";
import { assertLocalNamespaceOwner, containerAliveFirstTime, containerRunning, existingRevisions, gatedRuntimeStop, loopbackBearerGate, managedBootProven, pruneUntaggedImages, readTokenFile } from "./local-docker-ops.js";
import {
  assertLocalDeploymentEnvironment, DEFAULT_RESOURCE_PREFIX, DEPLOY_ENVIRONMENT_ENV, deploymentNameFrom, type LocalDeploymentEnvironment, LABELS, labelArgs, labelFilters, LocalDeployError, localNames, readLocalRecord, tokenFileOf, controlCredentialFileOf,
  claimImageNamespace, imageNamespaceClaimed, localRecordGeneration, localRecordOpSeq, removeRetiredStopMarker, writeCandidateFailure, writeCandidatePlaceholder, writeLocalRecord, writeRetiredStopMarker, withLocalLifecycle, type LocalDeploymentRecord, type LocalRevision,
  reservePendingCutover, commitPendingCutover, abandonPendingCutover, markFrontRetargeted, releaseHandedOffCutover, clearRetiring, type FrontCutoverTarget, type PendingCutover, reservePendingBootstrap, consumePendingBootstrap, markRemovedRevisionImages,
  removeControlCredential, readControlCredential, writeControlCredential, type ManagedRevision, drainTimeoutProblem, recordDrainTimeoutS, memoryProblem, cpusProblem, recordResources, revisionResources, limitsOf, type LocalLimits, type LocalRevisionResources, recordedEnvironment, revisionEnvironment, revisionEnvSetSettings, servedRevisionOf
} from "./local-record.js";
import { chooseRuntime, ensureRuntime } from "./local-runtime.js";
import { withBridgeRuntime } from "./image-build.js";
import type { BuildOverrides } from "./build-config.js";
import { checkDeployProject, type DeployProject } from "./project-check.js";
import { copyRevisionStopRequest, type StopState } from "../serve/revision-control.js";
import { prepareDeploymentFanout, resumeDeploymentReplicas, startStoppedEnv, stopDeploymentReplicas, type DeploymentFanoutOptions } from "./deployment-stop-fanout.js";
import { deployEnvNameProblem } from "./protocol.js";
import { keepRevisionLog, lastLogLine, maskRevisionOutput, releaseCommandSha256, removeRevisionLog } from "./local-docker-buildlog.js";
import { REVISION_CONTROL_PORT_IN_CONTAINER, controlField, readActiveStateForRefresh, readBootstrapReceipt, revisionCloseBarrierExec, revisionControlExec, revisionCompensateExec, revisionReleaseBarrierExec, RevisionControlError, type ActivationReceipt, type ControlReply } from "./revision-control-client.js"; // Never published on the host.
import { controlUnmanagedLocked } from "./local-docker-unmanaged.js";
import { copyActivationRequest } from "./revision-control-client.js";
import { recordedResumeStop, type LocalResumeConfirmation, type LocalResumeStop, type LocalStopFetch } from "./local-runtime-stop.js";
import { reconcilePendingCutover, type RevisionCutoverOutcome } from "./revision-cutover.js";
import { aimFront, applyFrontPlan, ensureFrontNetwork, ensureFrontStateVolume, finishCutoverCommand, frontTargetOf, observeFrontCutover, prepareFirstFront, readFrontTarget, removeIdleFirstFront, resolveImageId, revisionServePort,
  settledFrontOf, startFrontContainer, type FrontPlanSteps } from "./local-docker-front.js";
import { retargetFront } from "./front-proxy.js";
import type { SbomSummary } from "./sbom.js";

export { projectBuildArgs } from "./local-images.js";

// Exceeds the server-side Studio stop bound (10 s drain + 5 s cancel deadline); resume is shorter.
const PENDING_DELIVERY_QUIESCENCE_MS = 60_000;

export interface LocalDeploymentStopOptions extends Pick<DeploymentFanoutOptions, "request" | "deadlineMs" | "retries"> {
  readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner;
  /**
   * Resume only: called inside the lifecycle lock, after the record read and the boot proof and before anything is resumed or
   * started, with each stop the start would clear, so it may be called up to three times: first with the record's stop (when it
   * holds one, `readable` true), then (managed) in every case with the runtime's own (a Studio emergency stop included). Managed: the
   * runtime's stop is read again after the "state" exec and before any record write or dispatch; when that read differs from
   * the first (another at or by, a stop appearing or going, or a change in `readable`), this is called again with it. That
   * second read narrows the window for a Studio stop that does not take the lifecycle lock; a stop landing after it and
   * before the runtime applies the resume is cleared unnamed (a documented limit). The runtime's stop is read only through
   * the status path's gate (gatedRuntimeStop in local-docker-ops.ts): the managed boot running, a local Docker endpoint (unix
   * socket or named pipe), and its published port exactly 127.0.0.1:<the revision's serve port>; then
   * GET /studio/v1/deployment/stop on that port with the deployment's token. `readable` is false when any gate check fails
   * (the token is not read then) or the stop could not be read. The runtime
   * is read even when the record holds a stop: a Studio emergency stop made before our own stop is held only there (the
   * runtime keeps the first stop, the record ours). Any throw refuses the start; nothing is resumed then. Unmanaged: the
   * record's stop only. Unset: no stop is read and the start proceeds as before.
   */
  readonly confirmResume?: LocalResumeConfirmation;
  /** The fetch the runtime's stop is read with (default: the global fetch). */
  readonly fetch?: LocalStopFetch;
}
export const stopLocalDocker = (options: LocalDeploymentStopOptions) => controlLocalDeployment(options, "stop");
export const resumeLocalDocker = (options: LocalDeploymentStopOptions) => controlLocalDeployment(options, "resume");
async function controlLocalDeployment(options: LocalDeploymentStopOptions, verb: "stop" | "resume") {
  const config = Object.assign(Object.create(null), options) as LocalDeploymentStopOptions;
  return withLocalLifecycle(config.projectRoot, config.name, verb, async () => controlLocalLocked(config, verb));
}
async function controlLocalLocked(config: LocalDeploymentStopOptions, verb: "stop" | "resume") {
  const record = readLocalRecord(config.projectRoot, config.name), managed = controlField(record, "managed") as LocalDeploymentRecord["managed"];
  // No managed authority, so no fenced control path: stop and start the labelled container itself.
  if (!managed) return controlUnmanagedLocked(config, verb);
  if (verb === "resume") refusePendingDelivery(record);
  if (!record || controlField(record, "pendingCutover") !== undefined || record.current !== managed.receipt.runtime.revision ||
      record.name !== managed.receipt.runtime.deploymentId) throw new LocalDeployError("A settled managed deployment is required for stop/resume.");
  const generation = localRecordGeneration(record), docker = config.docker ?? spawnDocker();
  // Every step below execs the control client into record.managed.containerId, and a record can be copied or planted: its id can name
  // ANY container on this host (a database the user runs by hand, another deployment's boot). So before anything is exec'd there (or
  // stopped, or started) that id must be proven this deployment's live boot, as rotate-token proves it: a full id, an inspected .Id equal
  // to it, and the labels managed=local-docker, this prefix and name, this project's owner and the live revision. Refused otherwise with
  // fixed text that names nothing from the record; the CLI exits 2 (LiveRevisionUnproven). Nothing is written to the record either.
  const liveRevision = managed.receipt.runtime.revision;
  // The revision is the record's too: a planted string would otherwise be echoed into the refusal, so it must be a revision number first.
  if (!Number.isSafeInteger(liveRevision) || liveRevision < 1) throw new LocalDeployError("A settled managed deployment is required for stop/resume.");
  if (!await managedBootProven(docker, managed.containerId, createHash("sha256").update(realpathSync(config.projectRoot)).digest("hex"), record.prefix, config.name, liveRevision)) {
    throw await liveContainerGone(docker, managed.containerId, (Array.isArray(record.revisions) ? record.revisions.find((item) => controlField(item, "revision") === liveRevision) : undefined)?.container) ? new LiveContainerMissing(verb, config.name, liveRevision) : new LiveRevisionUnproven(`${verb === "stop" ? "Stopping" : "Starting"} ${config.name} is refused: the managed container recorded for live revision ${liveRevision} cannot be verified as this deployment's (its recorded id is not a full Docker id, or that container's id and labels do not name this project, deployment and revision), so nothing was run in it, stopped or started. If this project's deployment record was copied from elsewhere, remove .omega/deploy/local/${config.name} and deploy again.`, liveRevision);
  }
  let confirmedRuntimeStop: ManagedResumeStop | undefined;
  if (verb === "resume" && typeof config.confirmResume === "function") {
    // The stops this resume clears, confirmed here under the lock: the record's, then always the runtime's own as well. A Studio
    // stop changes only the runtime, and one made before our own stop stays there under it (the record holds only ours).
    const recorded = recordedResumeStop(controlField(record, "stopped"));
    if (recorded !== undefined) await config.confirmResume(recorded, true);
    confirmedRuntimeStop = await readManagedResumeStop(docker, config, record, managed.containerId);
    await config.confirmResume(confirmedRuntimeStop.stop, confirmedRuntimeStop.readable);
  }
  const credential = controlCredential(config.projectRoot, config.name, managed.receipt.runtime.revision);
  let receipt = managed.receipt;
  try {
    const current = await revisionControlExec(docker, managed.containerId, REVISION_CONTROL_PORT_IN_CONTAINER, credential, receipt.runtime, "state", {
      operationId: receipt.operationId, runtime: receipt.runtime, expectedAdmissionGeneration: receipt.committedAdmissionGeneration - 1 });
    if (current.phase !== "active") throw new RevisionControlError("rejected");
  } catch (error) {
    if (!(error instanceof RevisionControlError) || error.outcome !== "rejected" || controlField(error, "authorityMoved") !== true) throw error;
    receipt = await readActiveStateForRefresh(docker, managed.containerId, REVISION_CONTROL_PORT_IN_CONTAINER, credential,
      { deploymentId: record.name, revision: receipt.runtime.revision, minAdmissionGeneration: receipt.committedAdmissionGeneration });
  }
  const refreshed = { ...record, managed: { ...managed, receipt } };
  const fence = { runtime: receipt.runtime, expectedAdmissionGeneration: receipt.committedAdmissionGeneration };
  let opSeq = localRecordOpSeq(record), nextGeneration = generation + 2;
  const nextOpSeq = () => {
    if (opSeq === Number.MAX_SAFE_INTEGER) throw new LocalDeployError("Local operation sequence exhausted.");
    return opSeq + 1;
  };
  const request = copyRevisionStopRequest({ ...config.request, ...fence, opSeq: nextOpSeq() }, verb === "resume");
  const deliveries: Promise<unknown>[] = [];
  const fanoutOptions: DeploymentFanoutOptions = { ...config, request,
    allocateOpSeq: async () => {
      opSeq = nextOpSeq(); // Every dispatch, including retries, consumes a durable sequence under the lifecycle lock.
      pending = { ...pending, lastOpSeq: opSeq };
      writeLocalRecord(config.projectRoot, pending, nextGeneration);
      nextGeneration += 1;
      return opSeq;
    },
    replicas: [{ id: managed.containerId, fence }], control: (replica, action, body) => {
      const delivery = revisionControlExec(docker, replica.id, REVISION_CONTROL_PORT_IN_CONTAINER, credential, fence.runtime, action, body).then(reply => reply.stopped);
      deliveries.push(delivery); return delivery;
    } };
  prepareDeploymentFanout(fanoutOptions, verb);
  if (confirmedRuntimeStop !== undefined && typeof config.confirmResume === "function") {
    // A Studio emergency stop does not take this lock, so it can land after the first read. The runtime's stop is read again
    // here, as late as this side can, before any record write. A changed read (a stop appeared, another stop, or unreadable)
    // goes to the caller again; a throw refuses the start with nothing resumed and nothing written. The limit: a stop that
    // lands after this read and before the runtime applies the resume is cleared: the record writes, then the resume dispatch,
    // which may send a second `docker exec` attempt after an ambiguous first one (the fan-out's retries, within its deadline).
    const latest = await readManagedResumeStop(docker, config, record, managed.containerId);
    if (!sameManagedResumeStop(confirmedRuntimeStop, latest)) await config.confirmResume(latest.stop, latest.readable);
  }
  // Persist the guard before dispatch: a settled client promise is not proof of remote completion.
  const at = new Date().toISOString();
  const previousDelivery = controlField(record, "pendingDelivery") as LocalDeploymentRecord["pendingDelivery"];
  let pending: LocalDeploymentRecord = { ...refreshed, pendingDelivery: { op: verb, at },
    ...(verb === "stop" ? { stopped: record.stopped ?? { at, by: request.by, cancelInFlight: request.cancelInFlight ?? false,
      ...(Object.hasOwn(request, "reason") ? { reason: request.reason! } : {}) } } : {}) };
  writeLocalRecord(config.projectRoot, refreshed, generation);
  writeLocalRecord(config.projectRoot, pending, generation + 1);
  try {
    const result = await (verb === "stop" ? stopDeploymentReplicas : resumeDeploymentReplicas)(fanoutOptions);
    const previousAt = controlField(previousDelivery, "at");
    const quiescentStop = verb === "stop" && result.complete && typeof previousAt === "string" &&
      Date.now() - Date.parse(previousAt) >= PENDING_DELIVERY_QUIESCENCE_MS;
    const ambiguous = result.replicas.some(replica => controlField(replica, "ambiguous") === true);
    // A refused replica is the runtime's stale_operation (409; revision-control-client.ts maps only that to "rejected" for a stop or
    // resume): the server refuses before it consumes the opSeq or calls stop/resume (serve/revision-control.ts), so this operation was
    // NOT applied and the boot's stop state is what it was before. A stop wrote `stopped` into pending before dispatch; with no attempt
    // ambiguous (an earlier attempt that may have landed keeps the whole pending guard below) and every replica refused, the record goes
    // back to the stopped value it held before this stop: cleared when it was serving, the earlier stop when it was already stopped. The
    // state read above reports no stop state, so the record's own previous value is the best proof there is. A refused resume never
    // touched `stopped`, so a stopped deployment stays recorded stopped.
    const notApplied = verb === "stop" && result.replicas.length > 0 && result.replicas.every(replica => replica.outcome === "refused");
    if (!ambiguous && (result.complete || (!result.replicas.some(replica => replica.outcome === "unknown") && previousDelivery === undefined))) {
      writeLocalRecord(config.projectRoot, { ...pending, pendingDelivery: previousDelivery === undefined || quiescentStop ? null : previousDelivery,
        ...(verb === "resume" && result.complete ? { stopped: null } : {}), ...(notApplied ? { stopped: record.stopped ?? null } : {}) }, nextGeneration);
    }
    return result;
  } finally { await Promise.allSettled(deliveries); } // Unknown remote work remains fenced by pendingDelivery after unlock.
}
interface ManagedResumeStop { readonly readable: boolean; readonly stop: Parameters<LocalResumeConfirmation>[0] }
/**
 * The runtime's stop for a managed resume, read with a fresh {{.State.Status}} inspect and then only through the status path's
 * gate (gatedRuntimeStop): this boot running, a local Docker endpoint, and its published port exactly 127.0.0.1:<the revision's
 * own serve port>, not the front's. Any failure is unreadable (false), which the caller fails closed on; the token file is not
 * read and nothing is fetched then.
 */
async function readManagedResumeStop(docker: DockerRunner, config: LocalDeploymentStopOptions, record: LocalDeploymentRecord,
  containerId: string): Promise<ManagedResumeStop> {
  let state = "missing";
  try {
    const inspected = await docker(["container", "inspect", "--format", "{{.State.Status}}", containerId]);
    if (inspected.code === 0) state = inspected.stdout.trim();
  } catch { /* An unavailable daemon or a vanished boot leaves it not running: the runtime's stop is unreadable. */ }
  const runtime = await gatedRuntimeStop(docker, config.projectRoot, config.name, record, state, typeof config.fetch === "function" ? config.fetch : undefined);
  return runtime.readable ? { readable: true, stop: runtime.stop } : { readable: false, stop: undefined };
}
/** the runtime's own stop as the record holds a stop: its masked at, by and reason, and whether it was an emergency stop. */
function carriedRuntimeStop(stop: LocalResumeStop): NonNullable<StopState> {
  const field = (key: "at" | "by" | "reason") => typeof stop[key] === "string" && stop[key] !== "" ? stop[key] as string : undefined;
  const reason = field("reason");
  return { at: field("at") ?? new Date().toISOString(), by: field("by") ?? "deployment", ...(reason === undefined ? {} : { reason }), cancelInFlight: stop.cancelInFlight === true };
}
/** Two runtime-stop reads name the same stop: both readable or both not, and the same at and by (or no stop in both). */
function sameManagedResumeStop(a: ManagedResumeStop, b: ManagedResumeStop): boolean {
  if (a.readable !== b.readable || (a.stop === undefined) !== (b.stop === undefined)) return false;
  return a.stop === undefined || b.stop === undefined || (a.stop.at === b.stop.at && a.stop.by === b.stop.by);
}
function refusePendingDelivery(record: LocalDeploymentRecord | undefined): void {
  if (controlField(record, "pendingDelivery") !== undefined) throw new LocalDeployError("Previous stop/resume delivery unresolved; run stop again.");
}

async function withKeptDeploySecrets<T>(options: LocalDockerDeployOptions, projectRoot: string, name: string,
  secrets: Readonly<Record<string, string>> | undefined, deploy: () => Promise<T>, target?: number, plain = false): Promise<T> {
  if (!Object.hasOwn(options, "keepSecretValues") || options.keepSecretValues !== true) return deploy();
  const scope = { projectRoot, name, prefix: options.prefix ?? DEFAULT_RESOURCE_PREFIX };
  const kept = Object.hasOwn(options, "keptSecretNames") ? options.keptSecretNames ?? [] : [];
  if (kept.length > 0) {
    const record = readLocalRecord(projectRoot, name);
    const entry = record?.revisions.find((item) => item.revision === (target ?? record.current));
    const names = entry === undefined ? [] : revisionEnvironment(entry)?.secrets ?? [];
    const refused = (reason: string) => new LocalDeploySecretsRefused(localDeploySecretsPath(scope), reason);
    if (record?.prefix !== scope.prefix || entry === undefined || !kept.every((key) => names.includes(key)) ||
      !await revisionNamesProvenHere({ projectRoot, name, record, revision: entry.revision, ...(plain ? { missingLiveContainer: true } : {}), ...(options.docker === undefined ? {} : { docker: options.docker }) })) { // a plain redeploy: a removed live container's image proves it
      throw refused("the source revision could not be proven for secret reuse; repeat the command or pass the secret values explicitly");
    }
    const stored = readLocalDeploySecrets(scope);
    if (!kept.every((key) => Object.hasOwn(stored, key) && stored[key] === secrets?.[key])) {
      throw refused("the kept values changed during this command; repeat the command");
    }
  } else checkLocalDeploySecrets(scope);
  const result = await deploy();
  writeLocalDeploySecrets(scope, secrets ?? {});
  return result;
}

export interface LocalDockerDeployOptions {
  readonly projectPath: string;
  /** Identity for a named environment. `name` is its effective key. */
  readonly deploymentEnvironment?: LocalDeploymentEnvironment;
  /** Default: the manifest's name, made a valid deployment name. */
  readonly name?: string;
  /** What every Docker resource's name starts with (default `omega-deploy`). */
  readonly prefix?: string;
  /** The host port on 127.0.0.1 (default: the deployment's port, else a free one). */
  readonly port?: number;
  /** Plain settings, passed as container environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** Secret values by name: they reach the container's environment through docker's own, never an argument. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** Keep the effective secret values in the per-user deployment store after a successful change. */
  readonly keepSecretValues?: boolean;
  /** Names resolved from the store, checked again inside the lifecycle lock before use. */
  readonly keptSecretNames?: readonly string[];
  /** Serve the Studio page in the container (default true: a local deploy prints an Open in Studio link). */
  readonly studio?: boolean;
  readonly runtimeImage?: string;
  readonly baseImage?: string;
  /** `--install-command` / `--build-command`: replace the project's build.install and build.command for this deploy only. */
  readonly buildOverrides?: BuildOverrides;
  /** Build the runtime image even when it exists. */
  readonly rebuildRuntime?: boolean;
  /** Distinct source builds kept for rollback (2 to 100; default 5), for this project deploy only. */
  readonly keepImages?: number;
  readonly workspaceRoot?: string;
  readonly docker?: DockerRunner;
  readonly healthTimeoutMs?: number;
  /** How long a redeploy waits for the deployment's port to be released before it fails closed (default 30 s). */
  readonly portReleaseMs?: number;
  /**
   * `--drain-timeout`: the container stop timeout in seconds (1..3600) for this deployment, persisted in its record so
   * later redeploys use it; `omega serve` inside gets a grace below it (serveGraceMsFor). Default: the record's, else 30.
   */
  readonly drainTimeoutS?: number;
  /**
   * `--memory`: the container's memory limit (`docker run --memory`), a whole number with b, k, m or g (`512m`, `2g`).
   * Persisted on the revision so later redeploys keep it; a rollback serves the limits its revision recorded. Not with `imageUri`.
   */
  readonly memory?: string;
  /** `--cpus`: the container's CPU limit (`docker run --cpus`), a decimal above 0 and at most 1000. Persisted like `memory`. */
  readonly cpus?: number;
  /** A scale only (`--memory none`, `--cpus none`): the limits the new revision does not set, so it runs with no limit for each. */
  readonly clearLimits?: readonly ("memory" | "cpus")[];
  /** `--release-command` and `--release-timeout` (local-docker-release.ts): a one-off command run in the new image before it takes traffic, and its bound in seconds (1..3600; default 300); recorded and repeated by later deploys, env changes and scales; null clears it. */ readonly releaseCommand?: string | null; readonly releaseTimeoutS?: number;
  /** An env set or unset only (`--skip-release-command`): this change does not run the recorded release command; the record keeps it. */
  readonly skipReleaseCommand?: boolean;
  /**
   * `--reset-settings`, a plain deploy only: drop the settings the served revision recorded as set with env set (envSetSettings) instead
   * of keeping them. Without it a plain deploy keeps their values, as it keeps the limits; a name this deploy passes itself wins either way.
   */
  readonly resetSettings?: boolean;
  /** For a reset requiring confirmation: inspect its effect under the lifecycle lock, before recovery. Throw to refuse. */
  readonly beforeResetSettings?: (preview: LocalResetSettingsPreview | undefined) => void | Promise<void>;
  /**
   * `--run-store`: where the deployment keeps its runs. `postgres` starts one Postgres container for the deployment
   * (`<prefix>-<name>-pg`, volume `<prefix>-<name>-pgdata`, on the deployment's network) and gives serve its URL as
   * OMEGA_STUDIO_RUN_STORE_URL. Absent: the deployment's recorded store, else sqlite on the run store volume. An existing
   * deployment cannot change store.
   */
  readonly runStore?: LocalRunStore;
  readonly log?: (line: string) => void;
  readonly onPhase?: (phase: StudioDeployPhase) => void; readonly signal?: AbortSignal;
  /** Internal opt-in; the cutover coordinator supplies the durable admission generation. */
  readonly managedRevision?: {
    readonly expectedAdmissionGeneration: number;
    /**
     * Never stop a live revision in place: refuse, before any side effect, to adopt a live revision deployed without managed
     * authority (the bootstrap path would stop it), and send a same-port redeploy of a live managed revision behind a front, as
     * `frontCutover` does. One exception, once per deployment: the redeploy that adds the first front must stop the old container
     * to free the port for the front, a one-time gap (see the first-front branch in deployLocalLocked for its bound).
     */
    readonly refuseInPlaceReplace?: boolean;
    /**
     * A same-port redeploy of a live managed revision goes behind the deployment's front (local-docker-front.ts): the new revision
     * runs on its own loopback port beside the old one, and the front moves the user's port to it once it is active and healthy.
     * `omega deploy --local-docker` sets it. Without it, such a redeploy stops the old revision first, then starts the new one. A
     * deployment that already has a front always uses it.
     */
    readonly frontCutover?: boolean;
  };
}


function managedRevisionOf(options: LocalDockerDeployOptions) {
  if (!Object.hasOwn(options, "managedRevision")) return undefined;
  const value = options.managedRevision;
  const generation = value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "expectedAdmissionGeneration")
    ? value.expectedAdmissionGeneration : undefined;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
    throw new LocalDeployError("managedRevision requires an own, non-negative safe integer expectedAdmissionGeneration.");
  }
  // Read once: the guard uses this snapshot, so a value that changes between reads cannot open it.
  const refuse = Object.hasOwn(value!, "refuseInPlaceReplace") ? value!.refuseInPlaceReplace : undefined;
  if (refuse !== undefined && typeof refuse !== "boolean") throw new LocalDeployError("managedRevision.refuseInPlaceReplace must be a boolean when set.");
  // `frontCutover: true` sends a same-port redeploy of a live managed revision behind a front (local-docker-front.ts) instead of
  // stop/start; read once, like the guard above.
  const front = Object.hasOwn(value!, "frontCutover") ? (value as { readonly frontCutover?: unknown }).frontCutover : undefined;
  if (front !== undefined && typeof front !== "boolean") throw new LocalDeployError("managedRevision.frontCutover must be a boolean when set.");
  const env = Object.hasOwn(options, "env") ? { ...options.env } : {};
  const secrets = Object.hasOwn(options, "secrets") ? { ...options.secrets } : {};
  return { expectedAdmissionGeneration: generation, refuseInPlaceReplace: refuse === true, frontCutover: front === true, env, secrets };
}

const CONTAINER_ID_FORMAT = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';

/** The container's immutable id, or undefined when Docker cannot say (the name is then the only handle). */
async function readContainerId(docker: DockerRunner, container: string): Promise<string | undefined> {
  const result = await docker(["container", "inspect", "--format", CONTAINER_ID_FORMAT, container]);
  if (result.code !== 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    const id = parsed !== null && typeof parsed === "object" && Object.hasOwn(parsed, "id") ? (parsed as Record<string, unknown>).id : undefined;
    return typeof id === "string" && /^[0-9a-f]{64}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export interface LocalDeployment {
  readonly name: string;
  readonly revision: number; /** Set when a release command ran before this revision took traffic: how long it took. */ readonly release?: { readonly seconds: number; readonly exitCode: 0 }; /** Set when the live revision recorded secret names this revision does not have and those names are proven this machine's (revisionNamesProvenHere): those names, in record order (a warning naming them was logged before it started). Unproven: absent, and the warning withheld them. */ readonly droppedSecrets?: readonly string[];
  /** Set when this plain deploy kept settings set with env set on `fromRevision` (names, never values; it logged a Keeping line naming them). */
  readonly carriedSettings?: LocalSettingsCarry;
  /** Set when `resetSettings` dropped such settings (it logged a Dropping line naming them). */
  readonly resetSettings?: LocalSettingsCarry;
  /** Set when the revision a plain deploy takes its limits from recorded settings set with env set but is not proven to be this machine's (revisionNamesProvenHere): nothing was carried (or named), and one line said so. */
  readonly settingsNotCarried?: { readonly fromRevision: number };
  /** Set when a proven revision's settings set with env set include loader, runtime or connection names (isUncarriedSettingName): those names, left out (a Not carrying line named them). */
  readonly uncarriedSettings?: LocalSettingsCarry;
  readonly previousRevision: number | null;
  readonly url: string;
  readonly port: number;
  readonly container: string;
  readonly image: string;
  readonly volume: string;
  readonly tokenFile: string;
  /**
   * The Studio page, when the deployment serves it: the bare page, never the token. The page asks for its key, which is
   * the token file's contents.
   */
  readonly studioUrl: string | null;
  readonly runtimeImage: string;
  readonly runtimeBuilt: boolean;
  readonly bundle: Pick<ProjectBundle, "sha256" | "contentSha256" | "excluded"> & { readonly files: number };
  /** The dependency image the revision was built FROM; null when the project installs nothing. */
  readonly dependencies: (Pick<DependencyImage, "image" | "key" | "reused" | "installSeconds" | "summaries">) | null;
  readonly sbom: SbomSummary;
  readonly entries: ReadonlyArray<{ readonly id: string; readonly status: string; readonly error: string | null;
    readonly framework?: string | null; readonly state?: "native" | "save" | "replay";
    readonly requiredEnv?: readonly string[]; readonly optionalEnv?: readonly string[] }>;
}

/**
 * The line a resetSettings deploy prints for the settings set with env set that it drops (names only). The memory and cpu limits are not
 * settings: the deploy keeps the recorded ones whatever resetSettings says (resources below), so the line says so, naming only the limits
 * this deploy does not replace itself with --memory or --cpus.
 */
export function resetSettingsDroppedLine(settings: { readonly names: readonly string[]; readonly fromRevision: number; readonly damaged?: true | undefined },
  given: { readonly memory: boolean; readonly cpus: boolean }): string {
  return `Dropping ${resetSettingsDescription(settings)} because of --reset-settings${resetSettingsKeptLimits(given)}.`;
}

function resetSettingsDescription(settings: { readonly names: readonly string[]; readonly fromRevision: number; readonly damaged?: true | undefined }): string {
  return settings.damaged === true ? (settings.names.length === 0
    ? `every setting recorded as set with env set on revision ${settings.fromRevision} (the list was damaged, so none is named)`
    : `${settings.names.join(", ")} (recorded as set with env set on revision ${settings.fromRevision}, in a damaged list)`)
    : `${settings.names.join(", ")} (set with env set on revision ${settings.fromRevision})`;
}

function resetSettingsKeptLimits(given: { readonly memory: boolean; readonly cpus: boolean }): string {
  return given.memory ? (given.cpus ? "" : "; the cpu limit is kept") : given.cpus ? "; the memory limit is kept" : "; the memory and cpu limits are kept";
}

/** What a `--reset-settings` deploy would drop: the settings by name and value, a damaged or unproven list, or `pending` when a recovery is unsettled. */
export type LocalResetSettingsPreview = { readonly kind: "pending" } | ({ readonly keptLimits: string } & (
  | { readonly kind: "settings"; readonly fromRevision: number; readonly settings: ReadonlyArray<readonly [string, string]> }
  | { readonly kind: "damaged"; readonly description: string }
  | { readonly kind: "unproven"; readonly fromRevision: number }
));

/** The deploy's own settings, secrets and limits, and the deployment to preview, for previewLocalResetSettings. */
export type LocalResetSettingsPreviewOptions = Pick<LocalDockerDeployOptions, "env" | "secrets" | "memory" | "cpus" | "docker"> & {
  readonly projectRoot: string;
  readonly name: string;
};

/** Read-only preview of the settings a project reset would drop. Values are returned only from a proven record. */
export async function previewLocalResetSettings(options: LocalResetSettingsPreviewOptions): Promise<LocalResetSettingsPreview | undefined> {
  const { projectRoot, name } = options;
  localNames(DEFAULT_RESOURCE_PREFIX, name);
  return resetSettingsPreviewOf(readLocalRecord(projectRoot, name), options);
}

async function resetSettingsPreviewOf(record: LocalDeploymentRecord | undefined, options: LocalResetSettingsPreviewOptions): Promise<LocalResetSettingsPreview | undefined> {
  const bootstrap = controlField(record, "pendingBootstrap"), cutover = controlField(record, "pendingCutover");
  if (bootstrap !== undefined || cutover !== undefined) {
    // Recovery can select a different revision. Let a no-op through only if none of its possible sources records settings.
    const bootRevision = controlField(bootstrap, "revision"), cutoverRevision = controlField(controlField(cutover, "runtime"), "revision");
    const hasSettings = envSetSettingsField(servedRevisionOf(record)) !== undefined || record?.revisions.some((entry) =>
      (entry.revision === bootRevision || entry.revision === cutoverRevision) && envSetSettingsField(entry) !== undefined);
    return hasSettings ? { kind: "pending" } : undefined;
  }
  const carried = await envSetCarry(record, options.projectRoot, options.name,
    Object.hasOwn(options, "env") ? options.env ?? {} : {}, Object.hasOwn(options, "secrets") ? options.secrets ?? {} : {}, true,
    (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker());
  if (carried === undefined) return undefined;
  const keptLimits = resetSettingsKeptLimits({ memory: controlField(options, "memory") !== undefined, cpus: controlField(options, "cpus") !== undefined });
  if ("notProven" in carried) return { kind: "unproven", fromRevision: carried.notProven, keptLimits };
  if (carried.damaged) return { kind: "damaged", description: resetSettingsDescription(carried), keptLimits };
  return { kind: "settings", fromRevision: carried.fromRevision, settings: carried.names.map((name) => [name, carried.values[name]!]), keptLimits };
}

/** Settings set with `omega deploy env set` on revision `fromRevision` that a plain deploy kept or, with resetSettings, dropped: names only. */
export interface LocalSettingsCarry {
  readonly names: readonly string[]; readonly fromRevision: number;
  /**
   * Set when resetSettings dropped a damaged list: `names` are its entries when each is a NAME (sorted, once; a name the deploy passes
   * itself left out), else empty, and every setting recorded as set with env set on `fromRevision` was dropped.
   */
  readonly damaged?: true;
}

/** The result of deploying a caller-owned, prebuilt image with `deployLocalDocker`. */
export type LocalImageDeployment = Omit<LocalDeployment, "bundle" | "sbom" | "dependencies" | "runtimeImage" | "runtimeBuilt"> & {
  readonly source: "image"; readonly imageOwnership: "caller";
};
function refuseDeploymentEnvironmentVariable(values: Readonly<Record<string, string>> | undefined): void {
  if (values !== undefined && Object.hasOwn(values, DEPLOY_ENVIRONMENT_ENV)) {
    throw new LocalDeployError(`${DEPLOY_ENVIRONMENT_ENV} is owned by the local deployment. Remove it from settings and secrets; use --env-name to select an environment.`);
  }
}

export function deployLocalDocker(options: LocalDockerDeployOptions & { readonly imageUri: string }): Promise<LocalImageDeployment>;
export function deployLocalDocker(options: LocalDockerDeployOptions & { readonly imageUri?: undefined }): Promise<LocalDeployment>;
export function deployLocalDocker(options: LocalDockerDeployOptions & { readonly imageUri?: string | undefined }): Promise<LocalDeployment | LocalImageDeployment>;
export async function deployLocalDocker(options: LocalDockerDeployOptions & { readonly imageUri?: string | undefined }): Promise<LocalDeployment | LocalImageDeployment> {
  const environment = { env: Object.hasOwn(options, "env") ? { ...options.env } : {},
    secrets: Object.hasOwn(options, "secrets") ? { ...options.secrets } : {} };
  for (const values of Object.values(environment)) {
    refuseDeploymentEnvironmentVariable(values);
    if (Object.hasOwn(values, REVISION_CONTROL_DIGEST_ENV)) throw new LocalDeployError("The revision control digest is reserved for deployment.");
  }
  // Refused before any Docker call or record read.
  const drainProblem = Object.hasOwn(options, "drainTimeoutS") && options.drainTimeoutS !== undefined ? drainTimeoutProblem(options.drainTimeoutS) : undefined;
  if (drainProblem !== undefined) throw new LocalDeployError(drainProblem);
  const memoryBad = Object.hasOwn(options, "memory") && options.memory !== undefined ? memoryProblem(options.memory) : undefined;
  if (memoryBad !== undefined) throw new LocalDeployError(memoryBad);
  const cpusBad = Object.hasOwn(options, "cpus") && options.cpus !== undefined ? cpusProblem(options.cpus) : undefined;
  if (cpusBad !== undefined) throw new LocalDeployError(cpusBad); const releaseBad = releaseOptionsProblem(Object.hasOwn(options, "releaseCommand") ? options.releaseCommand : undefined, Object.hasOwn(options, "releaseTimeoutS") ? options.releaseTimeoutS : undefined); if (releaseBad !== undefined) throw new LocalDeployError(releaseBad);
  const runStoreBad = Object.hasOwn(options, "runStore") ? runStoreProblem(options.runStore) : undefined;
  if (runStoreBad !== undefined) throw new LocalDeployError(runStoreBad);
  const reset = Object.hasOwn(options, "resetSettings") ? options.resetSettings : undefined;
  if (reset !== undefined && (typeof reset !== "boolean" || (reset && options.imageUri !== undefined))) throw new LocalDeployError("resetSettings must be a boolean, and is for a project deploy (an --image-uri deployment has no settings set with env set).");
  const keepImages = Object.hasOwn(options, "keepImages") ? options.keepImages : undefined;
  if (keepImages !== undefined) {
    if (options.imageUri !== undefined) throw new LocalDeployError("keepImages is for a deploy that builds the project, not --image-uri.");
    if (!Number.isInteger(keepImages) || keepImages < 2 || keepImages > 100) throw new LocalDeployError("keepImages must be a whole number from 2 to 100.");
  }
  const config = Object.assign(Object.create(null), options, environment) as typeof options;
  const resolved = path.resolve(config.projectPath);
  const inputRoot = path.basename(resolved) === STUDIO_PROJECT_MANIFEST_FILE ? path.dirname(resolved) : resolved;
  // Preserve the manifest-free image namespace refusal before project validation.
  if (config.name !== undefined) {
    const record = readLocalRecord(inputRoot, config.name);
    assertLocalDeploymentEnvironment(config.name, record, config.deploymentEnvironment);
    if (config.imageUri === undefined) refuseImageUpdate(record, inputRoot, config.name);
  }
  const project = config.imageUri === undefined ? checkDeployProject(resolved, config.buildOverrides) : undefined;
  const root = project?.root ?? inputRoot, name = config.name ?? (project === undefined ? undefined : deploymentNameFrom(project.name));
  if (name === undefined) throw new LocalDeployError("--image-uri requires explicit --name."); localNames(DEFAULT_RESOURCE_PREFIX, name); // the lifecycle lock's own name check, first as there
  const selected = config.deploymentEnvironment, bundled = project === undefined ? undefined : bundleProject(project.root); // A project the bundle refuses is refused here, in its words (those omega deploy build and dockerfile print), before any Docker call or write.
  const deploymentEnvironment = selected === undefined ? undefined : { environment: selected.environment, environmentOf: selected.environmentOf };
  const effective = Object.assign(config, { projectPath: root, name }, deploymentEnvironment === undefined ? {} : { deploymentEnvironment });
  return withLocalLifecycle(root, name, "deploy", async () => {
    const record = readLocalRecord(root, name);
    assertLocalDeploymentEnvironment(name, record, deploymentEnvironment);
    if (reset === true) {
      const beforeReset = effective.beforeResetSettings;
      if (beforeReset !== undefined) await beforeReset(await resetSettingsPreviewOf(record, { ...effective, projectRoot: root, name }));
    }
    refusePendingDelivery(record);
    if (controlField(record, "stopped") != null && managedRevisionOf(effective) === undefined) {
      throw new LocalDeployError("Redeploying a stopped deployment requires an explicit valid managedRevision opt-in; resume the original deployment first otherwise.");
    }
    return withKeptDeploySecrets<LocalDeployment | LocalImageDeployment>(effective, root, name, effective.secrets,
      () => project === undefined ? deployImage(effective, config.imageUri!) : deployLocalLocked(effective, project, undefined, false, undefined, "scale", [], bundled), undefined, true);
  });
}
/**
 * A limit a rollback or scale serves that differs from the one the revision it replaced was serving: `serves` is the new
 * revision's value, `was` the replaced revision's (null for either: no limit).
 */
export interface LocalLimitChange {
  readonly limit: "memory" | "cpus";
  readonly serves: string | number | null;
  readonly was: string | number | null;
  readonly wasRevision: number;
}
/**
 * The result of `rollbackLocalDocker` (and of a scale or environment change): a revision serving a recorded image, with no
 * bundle, build or SBOM of its own. `limits` are the ones it serves. `limitChanges` is present on a rollback or a scale
 * when those differ from the replaced revision's.
 */
export type LocalRollback = Omit<LocalDeployment, "bundle" | "sbom" | "dependencies" | "runtimeImage" | "runtimeBuilt"> & {
  readonly limits?: LocalLimits;
  readonly limitChanges?: readonly LocalLimitChange[];
  /** On a rollback: the revision rolled back to and its recorded image, which the new revision (`revision`) serves re-tagged, and whether
   * that is a roll forward (rollsForward: the target's content is newer than the content the replaced revision served). */
  readonly rollbackTarget?: { readonly revision: number; readonly image: string; readonly forward: boolean };
};

/**
 * Whether a rollback to `target` rolls FORWARD from `live`. The rule: a revision made by a rollback (`change: "rollback"`) serves the content
 * of the revision it rolled back to, followed through earlier rollbacks (r15, a rollback to r11, serves r11's content); every other revision
 * (a build, an env set, a scale) serves its own. The target rolls forward when its content's revision number is higher than the live
 * revision's content's: undoing a rollback (r15 serving r11, back to r14) rolls forward; rolling back to r11 from r14 does not. A loop in a
 * damaged record stops where it closes.
 */
export function rollsForward(revisions: readonly LocalRevision[], target: number, live: number | null): boolean {
  const contentOf = (revision: number): number => {
    const seen = new Set<number>();
    let at = revision;
    for (;;) {
      const item = revisions.find((candidate) => candidate.revision === at);
      const from = item !== undefined && Object.hasOwn(item, "change") && item.change === "rollback" && Object.hasOwn(item, "imageOf") &&
        Number.isSafeInteger(item.imageOf) ? item.imageOf! : undefined;
      if (from === undefined || seen.has(from)) return at;
      seen.add(at);
      at = from;
    }
  };
  return live !== null && contentOf(target) > contentOf(live);
}

/** The limits a rollback or scale serves that differ from the live revision's; none when its record is unreadable. */
function limitChangesFrom(live: LocalRevision | undefined, serves: LocalRevisionResources | undefined): LocalLimitChange[] {
  if (live === undefined) return [];
  let was: LocalLimits;
  try { was = limitsOf(revisionResources(live)); } catch { return []; }
  const now = limitsOf(serves);
  return (["memory", "cpus"] as const).flatMap((limit) =>
    now[limit] === was[limit] ? [] : [{ limit, serves: now[limit], was: was[limit], wasRevision: live.revision }]);
}

/**
 * `omega deploy rollback <n> --local-docker`: serve revision n's recorded image again through the ordinary deploy path
 * (same-port stop/start, or the managed parallel cutover), without a bundle or a build. Refused before Docker runs when
 * nothing is live, n is current, unknown or never served; refused before anything stops when n's image is missing or
 * its labels differ from the record. A failed rollback restores the live revision as a failed redeploy does.
 */
export async function rollbackLocalDocker(options: LocalDockerDeployOptions & { readonly revision: number }): Promise<LocalRollback> {
  const config = Object.assign(Object.create(null), options) as typeof options, n = config.revision;
  for (const key of ["runtimeImage", "baseImage", "rebuildRuntime", "workspaceRoot", "drainTimeoutS", "memory", "cpus", "imageUri", "releaseCommand", "releaseTimeoutS", "resetSettings", "keepImages"] as const) {
    if (Object.hasOwn(config, key) && (config as unknown as Record<string, unknown>)[key] !== undefined) throw new LocalDeployError(`A rollback cannot use ${key}; it serves revision ${n}'s recorded image.`);
  }
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new LocalDeployError("A rollback takes a revision number (a whole number from 1).");
  if (typeof config.name !== "string") throw new LocalDeployError("A rollback needs the deployment's name.");
  for (const field of ["env", "secrets"] as const) {
    refuseDeploymentEnvironmentVariable(config[field]);
    if (Object.hasOwn(config, field) && Object.hasOwn(config[field] ?? {}, REVISION_CONTROL_DIGEST_ENV)) throw new LocalDeployError("The revision control digest is reserved for deployment.");
  }
  const resolved = path.resolve(config.projectPath), name = config.name;
  const root = path.basename(resolved) === STUDIO_PROJECT_MANIFEST_FILE ? path.dirname(resolved) : resolved;
  return withLocalLifecycle(root, name, "deploy", () => rollbackLocked(config, root, name));
}

/**
 * The rollback, under the caller's deploy lock. `same` (rotate-token, local-docker-rotate-token.ts) serves the LIVE
 * revision again in a new container, so a fresh `docker run` carries the current token's digest.
 */
export async function rollbackLocked(config: LocalDockerDeployOptions & { readonly revision: number; readonly carriedPlatformCredentialDigest?: string }, root: string, name: string, same = false): Promise<LocalRollback> {
    const n = config.revision;
    const record = readLocalRecord(root, name), chosen = record?.revisions.find((item) => item.revision === n);
    if (record === undefined || record.current === null) throw new LocalDeployError(`${name} has no live revision to roll back from; deploy it again.`);
    if (record.current !== n && same) throw new LocalDeployError(`Revision ${n} of ${name} is no longer live; run the command again.`);
    if (record.current === n && !same) throw new LocalDeployError(`Revision ${n} of ${name} is already live; there is nothing to roll back.`);
    if (chosen === undefined) throw new LocalDeployError(`${name} has no revision ${n}. List its revisions with omega deploy revisions --local-docker.`);
    if (chosen.status === "failed") throw new LocalDeployError(`Revision ${n} of ${name} never served (it is failed); only a revision that went live before can be rolled back to. ` + rollbackTargetsSentence(record));
    if (Object.hasOwn(chosen, "drainTimeoutS") && drainTimeoutProblem(chosen.drainTimeoutS!) !== undefined) throw new LocalDeployError("Invalid drain timeout in the local deployment record.");
    revisionResources(chosen); // a corrupt recorded limit fails closed before anything stops
    refusePendingDelivery(record);
    refuseImageUpdate(record, root, name);
    const docker = config.docker ?? spawnDocker(), redeploy = "redeploy instead: omega deploy --local-docker.";
    const inspectChosen = () => docker(["image", "inspect", "--format", "{{json .Config.Labels}}", chosen.image]);
    const missingImage = (inspected: Awaited<ReturnType<DockerRunner>>): LocalDeployError => {
      // A deploy removed it (it fell out of the kept history): say which revisions can still be rolled back to.
      const removedByDeploy = Object.hasOwn(chosen, "imageRemoved") && chosen.imageRemoved === true;
      return new LocalDeployError(!/no such image/i.test(inspected.stderr) ? `Docker could not inspect revision ${n}'s image ${chosen.image}: ${inspected.stderr.trim()}`
        : removedByDeploy ? `Revision ${n}'s image was removed by a later deploy (a deploy keeps the ${KEPT_REVISION_IMAGES} most recent distinct images by default). ` + rollbackTargetsSentence(record)
        : `Revision ${n}'s image ${chosen.image} is missing; ${redeploy}`);
    };
    // A revision a deploy marked as having lost its image is refused for that before its secrets are asked for: they would not help.
    if (Object.hasOwn(chosen, "imageRemoved") && chosen.imageRemoved === true) {
      const early = await inspectChosen();
      if (early.code !== 0) throw missingImage(early);
    }
    // Revision n's image is checked before anything about its secrets: it exists, and it carries this deployment's labels AND this
    // project's owner label (the sha256 of the project's real path), so an image a record merely names is refused before a name is read.
    if (record.prefix !== (config.prefix ?? DEFAULT_RESOURCE_PREFIX)) throw new LocalDeployError(`${name} was deployed with prefix ${record.prefix}; pass --prefix ${record.prefix}.`);
    // A deploy names revision n's image <prefix>-<name>:r<n>; a record naming any other image is not one this deployment built.
    if (chosen.image !== localNames(record.prefix, name).image(n)) throw new LocalDeployError(`Revision ${n}'s recorded image ${JSON.stringify(chosen.image)} is not this deployment's (${localNames(record.prefix, name).image(n)}); ${redeploy}`);
    const inspected = await inspectChosen();
    if (inspected.code !== 0) throw missingImage(inspected);
    let labels: unknown;
    try { labels = JSON.parse(inspected.stdout); } catch { labels = undefined; }
    const expected = { [LABELS.bundle]: chosen.bundleSha256, [LABELS.revision]: String(n), [LABELS.name]: name, [LABELS.prefix]: record.prefix,
      [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex") };
    const differs = Object.entries(expected).find(([key, value]) => controlField(labels, key) !== value)?.[0];
    if (differs !== undefined) {
      throw new LocalDeployError(differs === LABELS.owner ? `Revision ${n}'s image ${chosen.image} was not built for this project (its owner label differs); ${redeploy}`
        : `Revision ${n}'s image ${chosen.image} does not match its record (its ${differs === LABELS.bundle ? "bundle digest" : `label ${differs}`} differs); ${redeploy}`);
    }
    // Revision n serves with its own recorded settings; its recorded secret names must be supplied again (values are never recorded).
    // Its recorded settings AND names run only when its secrets MAC verifies (written by this machine), whatever the number of names:
    // a cloned record can plant settings (NODE_OPTIONS, DATABASE_URL) beside zero names. For the live revision (rotate-token) Docker must
    // also hold it as this project's own. Otherwise refused with a fixed sentence: nothing from the record is named, read or run.
    const recorded = revisionEnvironment(chosen), supplied = Object.hasOwn(config, "secrets") ? config.secrets! : {};
    const proven = recorded === undefined || (revisionSecretsProven({ projectRoot: root, name, revision: chosen }) &&
      (!same || await revisionNamesProvenHere({ projectRoot: root, name, revision: n, docker })));
    if (!proven) {
      throw new LiveRevisionUnproven(`Revision ${n} of ${name} cannot be verified as written on this machine (its record's signature is missing or does not match), so its recorded settings are not run and nothing was changed. Revision ${record.current} keeps serving. Deploy again with omega deploy --local-docker.`, n);
    }
    const missing = (recorded?.secrets ?? []).filter((key) => !Object.hasOwn(supplied, key));
    if (missing.length > 0) throw same ? new LocalDeployError(`Revision ${n} of ${name} needs its secrets again (their values are not stored): ${missing.join(", ")}.`) : new LocalSecretsNeededError(`Revision ${n} of ${name} needs its secrets again`, missing, recorded!.secrets, { verb: ["rollback", String(n)], name, prefix: record.prefix }, {}, n);
    if (recorded !== undefined && Object.keys(Object.hasOwn(config, "env") ? config.env ?? {} : {}).length > 0) {
      throw new LocalDeployError(`Revision ${n} serves its recorded settings, so a rollback takes no --env; change them afterwards with omega deploy env set --local-docker.`);
    }
    if (recorded === undefined) (config.log ?? (() => undefined))(`revision ${n} recorded no environment (deployed before this version); its settings were not recorded, so it runs with only the settings given now`);
    if (controlField(record, "stopped") != null && managedRevisionOf(config) === undefined) {
      throw new LocalDeployError("Rolling back a stopped deployment requires an explicit valid managedRevision opt-in; resume the original deployment first otherwise.");
    }
    // A rollback runs a new revision (the next number) with its own container and control credential, so nothing of revision n's is reused.
    // Only the project root is read on this path: nothing is checked, bundled or built. The container runs with this
    // invocation's settings, so n's configuration fingerprint no longer describes it. `kept` is what the deploy records
    // for n on success and on failure alike, so both paths drop the fingerprint from n's entry.
    // n's image was just inspected, so a mark that a deploy removed it no longer holds.
    const { imageConfigSha256: _stale, imageRemoved: _present, ...kept } = chosen;
    // The settings set with env set on revision n stay so on the new revision (a malformed list fails closed here, before anything stops).
    const envSet = same ? [] : revisionEnvSetSettings(chosen, name);
    const secrets = recorded === undefined ? supplied : Object.fromEntries(recorded.secrets.map((key) => [key, supplied[key]!]));
    const bridge = detectBridgeProjectRoot(root);
    const { bundle: _b, sbom: _s, dependencies: _d, runtimeImage: _r, runtimeBuilt: _rb, ...served } =
      await withKeptDeploySecrets(config, root, name, secrets, () => deployLocalLocked({ ...config, secrets, ...(recorded === undefined ? {} : { env: recorded.env }),
        projectPath: root, name, docker }, { root, ...(bridge === true ? { bridge: true as const } : {}) } as DeployProject, kept as LocalRevision, same, undefined, "scale", envSet), n);
    return served;
}

/** Detect whether `root` is a bridge project for reuse operations (rollback, scale, env) without failing on stub/edited working trees. */
function detectBridgeProjectRoot(root: string): true | undefined {
  try {
    const checked = checkDeployProject(root, undefined, { bundleOnly: true });
    if (checked.bridge === true) return true;
  } catch { /* fall back to manifest inspection */ }
  try {
    const manifestPath = path.join(root, STUDIO_PROJECT_MANIFEST_FILE);
    if (!existsSync(manifestPath)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (parsed !== null && typeof parsed === "object" && Object.hasOwn(parsed, "bridge")) {
      const bridge = (parsed as { readonly bridge?: unknown }).bridge;
      if (bridge !== undefined && bridge !== null) return true;
    }
  } catch { /* unreadable manifest */ }
  return undefined;
}

/** omega deploy scale --local-docker: a new revision from the live image (a `FROM` relabel, nothing bundled) with new limits; one alone keeps the other. */
export async function scaleLocalDocker(options: LocalDockerDeployOptions): Promise<LocalRollback> {
  const config = Object.assign(Object.create(null), options) as typeof options;
  for (const key of ["runtimeImage", "baseImage", "rebuildRuntime", "workspaceRoot", "drainTimeoutS", "imageUri", "resetSettings", "keepImages"] as const) {
    if (Object.hasOwn(config, key) && (config as unknown as Record<string, unknown>)[key] !== undefined) throw new LocalDeployError(`A scale cannot use ${key}; it serves the live revision's image with new limits.`);
  }
  const memory = Object.hasOwn(config, "memory") ? config.memory : undefined, cpus = Object.hasOwn(config, "cpus") ? config.cpus : undefined;
  const cleared = Object.hasOwn(config, "clearLimits") ? [...config.clearLimits ?? []] : [];
  if (cleared.some((limit) => limit !== "memory" && limit !== "cpus")) throw new LocalDeployError("clearLimits names memory or cpus only.");
  const both = cleared.find((limit) => (limit === "memory" ? memory : cpus) !== undefined);
  if (both !== undefined) throw new LocalDeployError(`--${both} is both set and cleared; give a value or none, not both.`);
  if (memory === undefined && cpus === undefined && cleared.length === 0) throw new LocalDeployError("A scale needs --memory or --cpus (a limit not given is kept from the live revision).");
  const problem = (memory === undefined ? undefined : memoryProblem(memory)) ?? (cpus === undefined ? undefined : cpusProblem(cpus));
  if (problem !== undefined) throw new LocalDeployError(problem);
  if (typeof config.name !== "string") throw new LocalDeployError("A scale needs the deployment's name.");
  for (const field of ["env", "secrets"] as const) {
    refuseDeploymentEnvironmentVariable(config[field]);
    if (Object.hasOwn(config, field) && Object.hasOwn(config[field] ?? {}, REVISION_CONTROL_DIGEST_ENV)) throw new LocalDeployError("The revision control digest is reserved for deployment.");
  }
  const resolved = path.resolve(config.projectPath), name = config.name;
  const root = path.basename(resolved) === STUDIO_PROJECT_MANIFEST_FILE ? path.dirname(resolved) : resolved;
  return withLocalLifecycle(root, name, "deploy", async () => {
    const record = readLocalRecord(root, name), live = record?.revisions.find((item) => item.revision === record.current);
    if (record === undefined || live === undefined || live.status !== "live") throw new LocalDeployError(`${name} has no live revision to scale; deploy it first with omega deploy --local-docker.`);
    revisionResources(live); // a corrupt recorded limit fails closed before anything stops
    refusePendingDelivery(record);
    refuseImageUpdate(record, root, name);
    if (live.source === "image") throw new LocalDeployError("An image-source deployment cannot be scaled; redeploy it with omega deploy --local-docker --image-uri.");
    if (controlField(record, "stopped") != null) throw new LocalDeployError(`${name} is stopped; start it with omega deploy start --local-docker, then scale it.`);
    if (record.prefix !== (config.prefix ?? DEFAULT_RESOURCE_PREFIX)) throw new LocalDeployError(`${name} was deployed with prefix ${record.prefix}; pass --prefix ${record.prefix}.`);
    const docker = config.docker ?? spawnDocker();
    await refuseUnprovenReuse(docker, root, name, record.prefix, live, "scale"); // before its settings or secret names are read
    // The new revision keeps the live revision's recorded settings and needs values for its recorded secret names.
    const recorded = revisionEnvironment(live), supplied = Object.hasOwn(config, "secrets") ? config.secrets! : {};
    const missing = (recorded?.secrets ?? []).filter((key) => !Object.hasOwn(supplied, key));
    if (missing.length > 0) throw new LocalSecretsNeededError(`Scaling ${name} starts a new revision, which needs its secrets again`, missing, recorded!.secrets, { verb: ["scale"], name, prefix: record.prefix, args: [...(memory === undefined ? cleared.includes("memory") ? ["--memory", "none"] : [] : ["--memory", memory]), ...(cpus === undefined ? cleared.includes("cpus") ? ["--cpus", "none"] : [] : ["--cpus", String(cpus)]), ...Object.entries(Object.hasOwn(config, "env") ? config.env ?? {} : {}).flatMap(([key, value]) => ["--env", `${key}=${value}`])] }, revisionSecretsProven({ projectRoot: root, name, revision: live }) ? {} : { recordNotProven: true }, live.revision);
    const env = { ...recorded?.env, ...(Object.hasOwn(config, "env") ? config.env : {}) };
    const clash = Object.keys(supplied).find((key) => Object.hasOwn(env, key));
    if (clash !== undefined) throw new LocalDeployError(`${clash} is both a setting and a secret; unset it first or drop --secret ${clash}.`);
    if (recorded === undefined) (config.log ?? (() => undefined))(`revision ${live.revision} recorded no environment (deployed before this version); the new revision runs with only the settings given now`);
    // The settings set with env set stay so on the new revision (a malformed record fails closed here, before anything stops), and those
    // this scale is given with --env join them: set by hand as env set's are, so a plain deploy keeps them too (envSetSettings in local-record.ts).
    const given = Object.keys(Object.hasOwn(config, "env") ? config.env ?? {} : {});
    const envSet = [...new Set([...revisionEnvSetSettings(live, name), ...given])].filter((key) => Object.hasOwn(env, key)).sort();
    const bridge = detectBridgeProjectRoot(root);
    const { bundle: _b, sbom: _s, dependencies: _d, runtimeImage: _r, runtimeBuilt: _rb, ...served } =
      await withKeptDeploySecrets(config, root, name, supplied, () => deployLocalLocked({ ...config, env, projectPath: root, name, docker }, { root, ...(bridge === true ? { bridge: true as const } : {}) } as DeployProject, undefined, false, live, "scale", envSet));
    return served;
  });
}

/**
 * omega deploy env set|unset --local-docker: a new revision from the live image (the scale path, nothing rebuilt) whose environment is the
 * live revision's recorded settings with `set` applied and `unset` removed. Each recorded secret that
 * stays must be supplied again in `secrets`; a secret name is never set with a value.
 */
export async function changeLocalDockerEnv(options: LocalDockerDeployOptions & { readonly set?: Readonly<Record<string, string>>; readonly unset?: readonly string[] }): Promise<LocalRollback> {
  const config = Object.assign(Object.create(null), options) as typeof options;
  const set = Object.hasOwn(config, "set") ? { ...config.set } : {}, unset = Object.hasOwn(config, "unset") ? [...config.unset!] : [];
  const supplied = Object.hasOwn(config, "secrets") ? { ...config.secrets } : {};
  const empty = Object.keys(set).length + unset.length + Object.keys(supplied).length === 0;
  const emptyChange = () => new LocalDeployError("env set or unset needs something to change: a NAME=value, a NAME to unset, or a --secret NAME.");
  if (empty && (!Object.hasOwn(config, "keepSecretValues") || config.keepSecretValues !== true)) throw emptyChange();
  for (const key of [...Object.keys(set), ...unset, ...Object.keys(supplied)]) {
    const problem = deployEnvNameProblem(key);
    if (problem !== undefined) throw new LocalDeployError(problem);
  }
  refuseDeploymentEnvironmentVariable({ ...set, ...supplied });
  const both = unset.find((key) => Object.hasOwn(set, key));
  if (both !== undefined) throw new LocalDeployError(`${both} is both set and unset; do one or the other.`);
  if (Object.hasOwn(config, "resetSettings") && config.resetSettings !== undefined) throw new LocalDeployError("An environment change cannot use resetSettings; unset the settings instead.");
  if (Object.hasOwn(config, "keepImages") && config.keepImages !== undefined) throw new LocalDeployError("An environment change cannot use keepImages; it serves the live revision's image.");
  if (typeof config.name !== "string") throw new LocalDeployError("An environment change needs the deployment's name.");
  const resolved = path.resolve(config.projectPath), name = config.name;
  const root = path.basename(resolved) === STUDIO_PROJECT_MANIFEST_FILE ? path.dirname(resolved) : resolved;
  return withLocalLifecycle(root, name, "deploy", async () => {
    const record = readLocalRecord(root, name), live = record?.revisions.find((item) => item.revision === record.current);
    if (record === undefined || live === undefined || live.status !== "live") throw new LocalDeployError(`${name} has no live revision whose environment could change; deploy it first with omega deploy --local-docker.`);
    refusePendingDelivery(record);
    refuseImageUpdate(record, root, name);
    if (live.source === "image") throw new LocalDeployError("An image-source deployment has no recorded environment to change; redeploy it with omega deploy --local-docker --image-uri.");
    if (controlField(record, "stopped") != null) throw new LocalDeployError(`${name} is stopped; start it with omega deploy start --local-docker, then change its environment.`);
    if (record.prefix !== (config.prefix ?? DEFAULT_RESOURCE_PREFIX)) throw new LocalDeployError(`${name} was deployed with prefix ${record.prefix}; pass --prefix ${record.prefix}.`);
    const docker = config.docker ?? spawnDocker();
    await refuseUnprovenReuse(docker, root, name, record.prefix, live, "env"); // before its settings or secret names are read
    const recorded = revisionEnvironment(live);
    if (recorded === undefined) throw new LocalDeployError(`Revision ${live.revision} of ${name} has no recorded environment; redeploy once with omega deploy --local-docker, then env set works.`);
    if (empty && recorded.secrets.length === 0) throw emptyChange();
    const unknown = unset.find((key) => !Object.hasOwn(recorded.env, key) && !recorded.secrets.includes(key));
    if (unknown !== undefined) throw new LocalDeployError(`${unknown} is neither a recorded setting nor a recorded secret of ${name}; there is nothing to unset.`);
    for (const key of Object.keys(set)) if (recorded.secrets.includes(key)) throw new LocalDeployError(`${key} is a secret of ${name}; supply it with --secret ${key}, never as NAME=value.`);
    const kept = recorded.secrets.filter((key) => !unset.includes(key)), missing = kept.filter((key) => !Object.hasOwn(supplied, key));
    if (missing.length > 0) throw new LocalSecretsNeededError(`Changing the settings of ${name} starts a new revision, which needs its secrets again`, missing, kept, { verb: ["env", Object.keys(set).length === 0 && unset.length > 0 ? "unset" : "set"], name, prefix: record.prefix, args: Object.keys(set).length === 0 && unset.length > 0 ? unset : Object.entries(set).map(([key, value]) => `${key}=${value}`) }, revisionSecretsProven({ projectRoot: root, name, revision: live }) ? {} : { recordNotProven: true }, live.revision);
    const env: Record<string, string> = { ...recorded.env, ...set };
    for (const key of unset) delete env[key];
    const secrets = Object.fromEntries(Object.keys(supplied).filter((key) => !unset.includes(key)).map((key) => [key, supplied[key]!]));
    const clash = Object.keys(secrets).find((key) => Object.hasOwn(env, key));
    if (clash !== undefined) throw new LocalDeployError(`${clash} is both a setting and a secret; unset it first or drop --secret ${clash}.`);
    // A managed deployment's change must be managed, with or without a front (its managed store refuses an unmanaged stop-then-start):
    // it cuts over at the generation the record last committed, as a default managed redeploy does. An unmanaged one is unchanged.
    const managedRevision = frontEnvRevision(record);
    // The names set with env set, now and before (unset ones leave): a plain deploy keeps them (envSetSettings in local-record.ts).
    const envSet = [...new Set([...revisionEnvSetSettings(live, name), ...Object.keys(set)])].filter((key) => Object.hasOwn(env, key)).sort();
    const bridge = detectBridgeProjectRoot(root);
    const { bundle: _b, sbom: _s, dependencies: _d, runtimeImage: _r, runtimeBuilt: _rb, ...served } =
      await withKeptDeploySecrets(config, root, name, secrets, () => deployLocalLocked({ ...config, env, secrets, ...(managedRevision === undefined ? {} : { managedRevision }), projectPath: root, name,
        docker }, { root, ...(bridge === true ? { bridge: true as const } : {}) } as DeployProject, undefined, false, live, "env", envSet));
    return served;
  });
}

/**
 * The managed front cutover an env change of a managed deployment takes (a committed managed receipt), with or without a front:
 * the first one adds the front. Undefined for an unmanaged record. Read as own data: an inherited or getter field gives none.
 */
export function frontEnvRevision(record: LocalDeploymentRecord): { readonly expectedAdmissionGeneration: number; readonly frontCutover: true } | undefined {
  const field = (value: unknown, key: string): unknown => {
    const descriptor = value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  const generation = field(field(field(record, "managed"), "receipt"), "committedAdmissionGeneration");
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return undefined;
  return { expectedAdmissionGeneration: generation, frontCutover: true };
}

/** omega deploy sizes --local-docker: the Docker host's CPUs and memory (`docker info`, so a DOCKER_CONTEXT host), and the live revision's limits. */
export interface LocalDockerSizes {
  readonly host: { readonly cpus: number; readonly memoryBytes: number };
  readonly deployment: { readonly name: string; readonly revision: number; readonly memory?: string; readonly cpus?: number } | null;
}
/** Reads the Docker host's CPUs and memory and the live revision's limits for a local Docker deployment. */
export async function localDockerSizes(options: { readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner }): Promise<LocalDockerSizes> {
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const [cpus, memory] = (await dockerOk(docker, ["info", "--format", "{{.NCPU}}\t{{.MemTotal}}"])).trim().split("\t").map(Number);
  if (!Number.isSafeInteger(cpus) || cpus! < 1 || !Number.isSafeInteger(memory) || memory! < 1) throw new LocalDeployError("Docker did not report this host's CPUs and memory.");
  const record = readLocalRecord(options.projectRoot, options.name), live = record?.revisions.find((item) => item.revision === record.current);
  return { host: { cpus: cpus!, memoryBytes: memory! }, deployment: live === undefined ? null : { name: options.name, revision: live.revision, ...revisionResources(live) } };
}

/** A scale, env change, managed restart or resume refused because the live revision is not proven this machine's own (refuseUnprovenReuse); the CLI exits 2. */
export class LiveRevisionUnproven extends LocalDeployError {
  constructor(message: string, readonly revision: number) {
    super(message);
    this.name = "LiveRevisionUnproven";
  }
}

/**
 * A scale or an env change serves the live revision's recorded image with its recorded settings (and the secrets given now), so both are
 * used only when that entry is proven this machine's own (revisionNamesProvenHere: its secrets MAC, which binds its image name and
 * settings, verifies under this user's key, and Docker holds the live revision as this project's), and its image is the one a deploy of
 * this deployment names (<prefix>-<name>:r<n>) carrying this deployment's labels and this project's owner label, as a rollback checks it.
 * Refused before any secret is asked for or used, anything is built FROM the image, or any container starts or stops. The refusal is
 * fixed text: it names the revision and the deployment, never a value the record holds (its image, a setting, a secret name).
 * `parkedContainerId` (a resume only) is the full id of a live managed boot found PARKED under <container>-retired-<8 hex>: Docker's
 * proof then inspects that id, which must be the record's managed containerId, instead of the recorded container name that no longer
 * exists (revisionNamesProvenHere); the image name, MAC and image-label proofs are unchanged. `record`, when given, is the read `live`
 * came from: the proof judges that read rather than reading the file again (revisionNamesProvenHere).
 */
export async function refuseUnprovenReuse(docker: DockerRunner, root: string, name: string, prefix: string, live: LocalRevision, change: "scale" | "env" | "restart" | "resume" | "rotate", parkedContainerId?: string, record?: LocalDeploymentRecord): Promise<void> {
  const n = live.revision, what = { scale: "A scale", env: "An environment change", restart: "A restart", resume: "Resuming the stopped live revision", rotate: "A token rotation" }[change];
  // A restart is refused before the live boot is stopped; a resume before the stopped boot's image is started with the volume and its environment.
  const after = change === "resume"
    ? `Revision ${n} is not started again and nothing was built or started; if this project's deployment record was copied from elsewhere, remove .omega/deploy/local/${name} and deploy again.`
    : change === "restart" || change === "rotate"
      ? `Revision ${n} keeps serving and was not stopped; if this project's deployment record was copied from elsewhere, remove .omega/deploy/local/${name} and deploy again.`
      : `Revision ${n} keeps serving; a fresh omega deploy --local-docker (with --secret NAME and --env NAME=value as needed) writes a proven revision.`;
  const refuse = (why: string): never => {
    throw new LiveRevisionUnproven(`${what} of ${name} is refused: revision ${n}'s record ${why}, so neither its image nor its recorded settings are used. ${after}`, n);
  };
  // The image name first, with no Docker call: a recorded name that is not this deployment's own is never handed to Docker, even to inspect.
  if (live.image !== localNames(prefix, name).image(n)) refuse(`names an image that is not this deployment's own (${localNames(prefix, name).image(n)})`);
  if (!await revisionNamesProvenHere({ projectRoot: root, name, revision: n, docker, ...(parkedContainerId === undefined ? {} : { parkedContainerId }), ...(record === undefined ? {} : { record }) })) {
    refuse("is not proven written on this machine (its secrets MAC does not verify under this machine's key, or Docker does not hold it as this project's)");
  }
  const inspected = await docker(["image", "inspect", "--format", "{{json .Config.Labels}}", localNames(prefix, name).image(n)]);
  if (inspected.code !== 0) refuse("names an image Docker could not inspect");
  let labels: unknown;
  try { labels = JSON.parse(inspected.stdout); } catch { labels = undefined; }
  const expected = { [LABELS.bundle]: live.bundleSha256, [LABELS.revision]: String(n), [LABELS.name]: name, [LABELS.prefix]: prefix,
    [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex") };
  const differs = Object.entries(expected).find(([key, value]) => controlField(labels, key) !== value)?.[0];
  if (differs !== undefined) refuse(differs === LABELS.owner ? "names an image that was not built for this project (its owner label differs)" : "does not match its image's labels");
}

/** An env set or scale revision's provenance: the revision whose image it was given (the one its progress line names: "serves
 * revision <n>'s image") and which change made it. Recorded on success and on a failed release command alike. */
function reuseProvenance(reuse: LocalRevision, change: "scale" | "env"): Pick<LocalRevision, "imageOf" | "change"> {
  return { imageOf: reuse.revision, change };
}

/** A postgres run store's secret values as a failed revision's output is masked for: each value (the URL and the mask key), and the URL's password on its own, as written and decoded. */
function runStoreSecretValues(secrets: Readonly<Record<string, string>>): string[] {
  const values = Object.values(secrets);
  const url = Object.hasOwn(secrets, RUN_STORE_URL_ENV) ? secrets[RUN_STORE_URL_ENV] : undefined;
  if (url === undefined) return values;
  let password = "";
  try { password = new URL(url).password; } catch { /* not a URL: its value alone is masked */ }
  if (password === "") return values;
  let decoded = password;
  try { decoded = decodeURIComponent(password); } catch { /* kept as written */ }
  return [...values, password, decoded];
}

/** A deploy refused because the record-named live container is not this deployment's (refuseForeignLiveContainer); the CLI exits 2. */
/** A LiveRevisionUnproven, so every command that maps that refusal to exit 2 (deploy, rollback, scale, env set/unset, rotate-token) maps this one too. */
export class LocalLiveContainerForeign extends LiveRevisionUnproven {
  constructor(message: string, revision: number) {
    super(message, revision);
    this.name = "LocalLiveContainerForeign";
  }
}

/**
 * A deploy, rollback, scale, env change, restart or token rotation refused because the retired boot its record names is not this
 * deployment's own container (reclaimRetiredBoot): a record can be copied or planted, and its retiring entry can name ANY container. Like
 * LocalLiveContainerForeign it is a LiveRevisionUnproven (a record this machine cannot prove its own, refused before anything is stopped or
 * removed), so every command that maps that refusal to exit 2 maps this one too. Its revision is the retired revision the record names,
 * the one the refusal's text names.
 */
export class LocalRetiredContainerForeign extends LiveRevisionUnproven {
  constructor(message: string, revision: number) {
    super(message, revision);
    this.name = "LocalRetiredContainerForeign";
  }
}

/**
 * The record-named live container a deploy stops, parks or removes is checked the way a rollback checks its target, before anything is
 * built, started or stopped: a project's record can be cloned or planted, and its live entry can name ANY container (a database the user
 * runs by hand). One that Docker holds but whose labels do not name this deployment (managed by local-docker, this prefix and name, this
 * project's owner as assertLocalNamespaceOwner derives it, the live revision) is refused with fixed text: neither the recorded container name nor anything else from the record is
 * printed. A container Docker does not hold (already gone) passes, as before. Returns the verified container's id, when there is one.
 */
async function refuseForeignLiveContainer(docker: DockerRunner, owner: string, prefix: string, name: string, record: LocalDeploymentRecord | undefined): Promise<string | undefined> {
  const live = record?.current ?? null;
  if (record === undefined || live === null) return undefined;
  const container = record.revisions.find((item) => item.revision === live)?.container;
  if (typeof container !== "string") return undefined;
  const inspected = await docker(["container", "inspect", "--format", CONTAINER_ID_FORMAT, container]);
  if (controlField(inspected, "code") !== 0) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(String(controlField(inspected, "stdout") ?? "")); } catch { parsed = undefined; }
  const labels = controlField(parsed, "labels"), id = controlField(parsed, "id");
  const expected = { [LABELS.managed]: "local-docker", [LABELS.prefix]: prefix, [LABELS.name]: name,
    [LABELS.owner]: owner, [LABELS.revision]: String(live) };
  // A legacy container (from before owner labels) passes without one only under this deployment's own container name for that revision,
  // as the namespace owner check (assertLocalNamespaceOwner) admits it; every other label still has to match.
  const legacy = controlField(labels, LABELS.owner) === undefined && container === localNames(prefix, name).container(live);
  const ours = Object.entries(expected).every(([key, value]) => (legacy && key === LABELS.owner) || controlField(labels, key) === value);
  if (!ours || typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
    throw new LocalLiveContainerForeign(`This deploy of ${name} is refused: the container recorded for live revision ${live} is not this deployment's (its labels do not name this project, deployment and revision), so it is not stopped, replaced or removed, and nothing was built or started. Revision ${live} keeps serving. If this project's deployment record was copied from elsewhere, remove .omega/deploy/local/${name} and deploy again.`, live);
  }
  return id;
}

async function deployLocalLocked(options: LocalDockerDeployOptions & { readonly name: string }, project: DeployProject, back?: LocalRevision, same = false,
  reuse?: LocalRevision & { readonly source?: "project"; readonly bundleSha256: string; readonly contentSha256: string }, change: "scale" | "env" = "scale",
  reuseEnvSet: readonly string[] = [], bundled?: ProjectBundle): Promise<LocalDeployment> {
  let managed = managedRevisionOf(options);
  if (options.name !== undefined) refuseImageUpdate(readLocalRecord(options.projectPath, options.name), options.projectPath, options.name);
  const requestedPort = Object.hasOwn(options, "port") ? options.port : undefined;
  const log = options.log ?? (() => undefined);
  const docker = options.docker ?? spawnDocker();
  const customerImage = back === undefined && reuse === undefined ? containerImageOf(project.root) : undefined;
  for (const key of [...Object.keys(managed?.env ?? options.env ?? {}), ...Object.keys(managed?.secrets ?? options.secrets ?? {})]) {
    const problem = deployEnvNameProblem(key);
    if (problem !== undefined) throw new LocalDeployError(problem);
  }
  const name = options.name;
  const prefix = options.prefix ?? DEFAULT_RESOURCE_PREFIX;
  const names = localNames(prefix, name);
  let record = readLocalRecord(project.root, name);
  const environmentIdentity = record?.environment === undefined ? options.deploymentEnvironment : { environment: record.environment, environmentOf: record.environmentOf! };
  recordDrainTimeoutS(record); recordRelease(record); // a corrupt recorded drain timeout or release command fails closed here, before recovery, reclaim or ensureRuntime
  const aloneBad = releaseTimeoutAloneProblem(options, record); if (aloneBad !== undefined) throw new LocalDeployError(aloneBad); // a --release-timeout with no command to run it.
  // A RECORDED release command (none given with this invocation) runs again only when the live revision is proven this machine's own for it
  // (its MAC binds the command; Docker holds it as this project's): a planted or edited record is refused before anything starts or stops.
  const plannedRelease = nextRelease(options, record), repeatsRecorded = plannedRelease.repeated && back === undefined && !(reuse !== undefined && change === "scale") &&
    !(reuse !== undefined && change === "env" && Object.hasOwn(options, "skipReleaseCommand") && options.skipReleaseCommand === true);
  if (repeatsRecorded && !await recordedReleaseProvenHere({ projectRoot: project.root, name, docker })) {
    throw new ReleaseCommandUnproven(plannedRelease.kept!.command, Object.values(managed?.secrets ?? options.secrets ?? {}), reuse !== undefined && change === "env");
  }
  const provenRelease = repeatsRecorded ? plannedRelease.kept!.command : undefined;
  // A new entry's MAC binds the release command it names (withReleaseBinding), so that command must be one this invocation gave
  // (--release-command), the proven one above, or one a revision this machine signed already binds: the revision this scale, env set,
  // rollback or rotate-token derives from, or the live one. Re-signing the record's command as it is NOW would launder an edited one.
  const givenRelease = plannedRelease.repeated ? undefined : plannedRelease.kept?.command;
  const releaseBoundHere = (command: string): boolean => {
    const sha = releaseCommandSha256(command), live = record?.revisions.find((item) => item.revision === record?.current);
    return [back, reuse, live].some((item) => item !== undefined && Object.hasOwn(item, "releaseCommandSha256") &&
      (item as { readonly releaseCommandSha256?: unknown }).releaseCommandSha256 === sha && revisionSecretsProven({ projectRoot: project.root, name, revision: item }));
  };
  const releaseSignable = (command: string | undefined): boolean => command === undefined || command === givenRelease || command === provenRelease || releaseBoundHere(command);
  // A scale, env set --skip-release-command, rollback or rotate-token carries the recorded command onto a new entry it would SIGN (its source
  // is proven): refused before anything starts when no proven revision binds that command. An unproven source's entry is written unsigned anyway.
  const releaseSource = back ?? reuse;
  if (plannedRelease.repeated && provenRelease === undefined && releaseSource !== undefined && revisionSecretsProven({ projectRoot: project.root, name, revision: releaseSource }) &&
    !releaseSignable(plannedRelease.kept!.command)) {
    throw new ReleaseCommandUnproven(plannedRelease.kept!.command, Object.values(managed?.secrets ?? options.secrets ?? {}), reuse !== undefined && change === "env" ? true
      : back === undefined ? "scale" : same ? "rotate-token" : "rollback");
  }
  let generation = localRecordGeneration(record);
  const bootstrap = record !== undefined && Object.hasOwn(record, "pendingBootstrap") ? record.pendingBootstrap : undefined;
  if (bootstrap !== undefined) {
    const id = bootstrap.candidateContainerId;
    try {
      if (id === undefined) throw new RevisionControlError("unknown");
      let receipt, stuckAt: VolumeAdmission | undefined;
      try { receipt = await readBootstrapReceipt(docker, id, bootstrap.controlPort, controlCredential(project.root, name, bootstrap.revision),
        { deploymentId: name, revision: bootstrap.revision }, bootstrap.expectedAdmissionGeneration, 3_000, true); }
      catch (error) {
        if (!await provenDeadContainer(docker, id)) {
          // A boot Docker keeps restarting after failed startups, reserved below the run store's own row (restarts committed later
          // generations the record never learned): it holds no authority and never can (the runtime commits only when the volume's
          // generation equals the one it was given, and generations only rise), so it is stopped by id and proven dead instead of
          // blocking every later deploy. Any other unread boot keeps the reservation, as before; nothing else is started to look.
          if (!await startupLooping(docker, id)) throw error;
          stuckAt = await probeVolumeAdmission(docker, recordedImageOf(record!, bootstrap.revision), names.volume, name);
          if (!bootstrapCannotCommit(bootstrap, stuckAt)) throw error;
          log(`The run store is at admission generation ${stuckAt!.generation}, above the ${bootstrap.expectedAdmissionGeneration} revision ${bootstrap.revision} was started with; stopping that boot, which cannot commit`);
          await docker(["stop", id]);
          if (!await provenDeadContainer(docker, id)) throw error;
        }
      }
      let notServing: unknown;
      if (receipt !== undefined) {
        const bootPort = revisionServePort(record!, bootstrap.revision), base = `http://127.0.0.1:${bootPort}`;
        try {
          await waitForHealth(base, { revision: bootstrap.revision, timeoutMs: options.healthTimeoutMs ?? 120_000 });
          // A load failure names its entry and cause (assertEntriesLoaded); the strict read then requires every entry ready.
          await assertEntriesLoaded({ docker, container: id, port: bootPort }, ensureToken(tokenFileOf(project.root, name)));
          await entriesOf({ docker, container: id, port: bootPort }, ensureToken(tokenFileOf(project.root, name)), true);
        } catch (error) {
          // A first deploy's boot (no revision was live before it) whose receipt was read has a known outcome: it committed and did not
          // come up. Stopped by id and proven dead, its reservation is released at the generation it committed and this deploy goes on,
          // so one broken entry no longer holds every later deploy, env set, rollback and stop. Anything else keeps the reservation.
          if (record!.current != null) throw error;
          await docker(["stop", id]);
          if (!await provenDeadContainer(docker, id)) throw error;
          notServing = error;
        }
      }
      if (receipt !== undefined && notServing === undefined) {
        consumePendingBootstrap(project.root, name, generation, receipt);
        if (managed !== undefined) managed = { ...managed, expectedAdmissionGeneration: receipt.committedAdmissionGeneration };
      } else if (receipt !== undefined) {
        log(`Revision ${bootstrap.revision} from an earlier deploy did not start (${notServing instanceof Error ? notServing.message : String(notServing)}); it was stopped and its reservation released`);
        consumePendingBootstrap(project.root, name, generation, undefined, id, false, receipt.committedAdmissionGeneration);
        if (controlField(await docker(["rm", "--force", id]), "code") === 0) removeRetiredControlCredential(project.root, name, bootstrap.revision);
      } else {
        consumePendingBootstrap(project.root, name, generation, undefined, id, false, stuckAt?.generation);
        if (controlField(await docker(["rm", "--force", id]), "code") === 0) removeRetiredControlCredential(project.root, name, bootstrap.revision);
      }
    } catch { throw new LocalDeployError("Bootstrap outcome unknown; container retained for reconciliation."); }
    record = readLocalRecord(project.root, name);
    generation = localRecordGeneration(record);
  }
  const pending = record !== undefined && Object.hasOwn(record, "pendingCutover") ? record.pendingCutover : undefined;
  if (pending !== undefined) recovery: {
    let dead = await provenDeadContainer(docker, pending.candidateContainerId);
    // A front reservation (and only one) gets the real front observation; `seen.probe` keeps the last one for the plan's steps.
    const frontTarget = controlField(pending, "frontTarget") as FrontCutoverTarget | undefined;
    const token = frontTarget === undefined ? undefined : ensureToken(tokenFileOf(project.root, name));
    const seen: { probe?: Awaited<ReturnType<typeof observeFrontCutover>>; failure?: unknown } = {};
    const reconcile = () => reconcilePendingCutover(project.root, name, generation, "", dead ? pending.candidateContainerId : undefined, {
      candidate: (action, ack) => revisionControlExec(docker, pending.candidateContainerId, REVISION_CONTROL_PORT_IN_CONTAINER,
        controlCredential(project.root, name, ack.runtime.revision), ack.runtime, action, ack),
      compensate: (ack, candidate) => revisionCompensateExec(docker, pending.previous.containerId, REVISION_CONTROL_PORT_IN_CONTAINER,
        controlCredential(project.root, name, ack.runtime.revision), ack, candidate),
      previousState: previousBootState(docker, project.root, name, pending.previous.containerId, REVISION_CONTROL_PORT_IN_CONTAINER),
      retire: (id) => removeContainerById(docker, id),
      ...(frontTarget === undefined ? {} : {
        observeFront: async () => {
          try {
            const probe = seen.probe = await observeFrontCutover(docker, record!, pending, () => candidateServes(docker, pending.candidateContainerId, controlField(pending, "candidatePort"), frontTarget.toRevision, token!, options.healthTimeoutMs));
            return probe.observation;
          } catch (error) { seen.failure = error; throw error; }
        },
        // A candidate Docker restarted under its policy reports its own restart receipt (revision-cutover.ts candidateRestart).
        candidateRestart: () => readActiveStateForRefresh(docker, pending.candidateContainerId, REVISION_CONTROL_PORT_IN_CONTAINER,
          controlCredential(project.root, name, pending.runtime.revision),
          { deploymentId: name, revision: pending.runtime.revision, minAdmissionGeneration: pending.expectedAdmissionGeneration + 2 })
      })
    });
    let outcome: RevisionCutoverOutcome = await reconcile();
    // Under a front, reconcile never activates a prepared candidate (it cannot serve before activation, so it never reads as
    // healthy), and a candidate that is not healthy cannot take the front. Stop it: once it is proven dead, reconcile returns
    // authority to the previous boot (abandon or compensate) and the plan aims the front back at it. Only on an observation that
    // was read and said so (an unreadable front is never a reason), and only while the previous boot can take authority back: its
    // container runs AND its control endpoint answers active, at its captured receipt or a later restart of its own revision. A
    // container that runs as another incarnation (or not at all) cannot; the candidate may then be the only boot that holds
    // authority, and stopping it would leave nothing that can serve.
    let previousActive: boolean | undefined;
    const previousCanServe = async (): Promise<boolean> => previousActive ??= seen.probe?.observation.oldRunning === true &&
      await previousBootState(docker, project.root, name, pending.previous.containerId, REVISION_CONTROL_PORT_IN_CONTAINER)(pending.previous.receipt)
        .then((reply) => controlField(reply, "phase") === "active", () => false);
    if (frontTarget !== undefined && outcome.phase === "unknown" && !dead && seen.probe !== undefined && !seen.probe.observation.candidateHealthy &&
        await previousCanServe()) {
      await docker(["stop", pending.candidateContainerId]);
      dead = await provenDeadContainer(docker, pending.candidateContainerId);
      if (dead) outcome = await reconcile();
    }
    // A previous boot Docker holds under neither its recorded id nor its container name (removed by hand) can neither take authority
    // back nor compensate, so reconcile cannot settle a candidate that did not take over. Before the deployment's first front only: the
    // candidate is stopped, proven dead and removed, and the reservation released; the deploy below then boots in the missing boot's
    // place (liveGone), from the run store's own admission generation, which also covers a candidate that committed before it died.
    const previousRevision = pending.previous.receipt.runtime.revision;
    if (outcome.phase === "unknown" && (frontTarget === undefined || frontTarget.fromGeneration === 0) && controlField(record, "front") === undefined &&
        await liveContainerGone(docker, pending.previous.containerId, record!.revisions.find((item) => item.revision === previousRevision)?.container, true)) {
      if (!dead) { await docker(["stop", pending.candidateContainerId]); dead = await provenDeadContainer(docker, pending.candidateContainerId); }
      if (dead && await removeContainerById(docker, pending.candidateContainerId)) {
        abandonPendingCutover(project.root, name, generation, copyActivationRequest(pending));
        removeRetiredControlCredential(project.root, name, pending.runtime.revision);
        log(`Revision ${pending.runtime.revision} did not take over and revision ${previousRevision}'s container is missing; revision ${pending.runtime.revision}'s container was removed`);
        record = readLocalRecord(project.root, name);
        generation = localRecordGeneration(record);
        break recovery;
      }
    }
    if (outcome.phase === "unknown") {
      // A front that cannot be read says how to reset it; a candidate that alone can serve is left running, and the line says so.
      if (frontTarget !== undefined && seen.failure instanceof LocalDeployError) throw new LocalDeployError(seen.failure.message);
      if (frontTarget !== undefined && seen.probe !== undefined && seen.probe.observation.candidateRunning && !await previousCanServe()) {
        const finish = finishCutoverCommand(record!.prefix, name);
        // A running previous container whose control read failed is not proof of an outage: say only what could not be confirmed.
        if (seen.probe.observation.oldRunning) {
          throw new LocalDeployError(`Pending cutover: revision ${frontTarget.toRevision} of ${name} holds authority but did not answer its health check, and ` +
            `Omega could not confirm revision ${frontTarget.fromRevision} can take authority back: its container runs, but its control endpoint did not answer ` +
            `as the active revision. Both were left running. Once revision ${frontTarget.toRevision} answers (docker logs ${pending.candidateContainerId}), ` +
            `finish the cutover with: ${finish}.`);
        }
        throw new LocalDeployError(`Pending cutover: revision ${frontTarget.toRevision} of ${name} holds authority but did not answer its health check, and ` +
          `revision ${frontTarget.fromRevision} is not running, so port ${record!.port} is not serving. It was left running; ` +
          `once it answers (docker logs ${pending.candidateContainerId}), finish the cutover with: ${finish}.`);
      }
      const why = outcome.frontPlan?.failure;
      throw new LocalDeployError(`Pending cutover is ${outcome.phase}; ${why === undefined ? "reconcile its endpoint before another deploy." : why}`);
    }
    const steps = frontTarget === undefined ? undefined
      : pendingFrontSteps(docker, record!, pending, await assertLocalNamespaceOwner(docker, project.root, prefix, name, record), options.portReleaseMs ?? PORT_RELEASE_MS, seen.probe?.frontId);
    if (outcome.phase === "active") {
      const port = controlField(pending, "candidatePort"), revision = outcome.receipt.runtime.revision;
      const candidate = record!.revisions.find(item => item.revision === revision);
      try {
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || !candidate) throw new Error("Missing candidate metadata");
        const base = `http://127.0.0.1:${port}`;
        await waitForHealth(base, { revision, timeoutMs: options.healthTimeoutMs ?? 120_000 });
        await entriesOf({ docker, container: pending.candidateContainerId, port }, ensureToken(tokenFileOf(project.root, name)), true);
        // Behind a front the plan runs first (aim the front at the candidate, stop the old revision), and the commit records the
        // front it settled; the deployment keeps the user's port, and the candidate keeps its own port on its entry.
        let front: LocalDeploymentRecord["front"] | undefined;
        if (frontTarget !== undefined) {
          const applied = await applyFrontPlan(outcome.frontPlan!, seen.probe?.frontId, steps!);
          const settled = settledFrontOf(applied.settle, applied.frontId);
          if (applied.settle.serving !== "new" || settled === undefined) throw new Error("The front plan did not settle on the candidate");
          front = { ...settled, network: names.network };
        }
        commitPendingCutover(project.root, { ...record!, port: frontTarget === undefined ? port : record!.port, current: revision,
          revisions: record!.revisions.map((item): LocalRevision => ({ ...item, status: item.revision === revision ? "live" : item.status === "live" ? "replaced" : item.status,
            // Behind a front the candidate's entry takes the port its container publishes (a rollback's entry may still name an older one).
            ...(frontTarget !== undefined && item.revision === revision ? { port } : {}) })),
          ...(front === undefined ? {} : { front })
        }, generation, outcome.receipt);
      } catch { throw new LocalDeployError("Pending cutover is active; reconcile its endpoint before another deploy."); }
      await adoptCommittedRestartPolicy(docker, pending.candidateContainerId, revision, log);
    } else {
      if (outcome.frontPlan !== undefined) {
        // Under a front the reservation is still held: run the plan, then release it with the front it settled, in one write.
        if (outcome.settleFront === undefined) throw new LocalDeployError(`Pending cutover returned to revision ${pending.previous.receipt.runtime.revision}, but ${outcome.frontPlan.failure ?? "its front cannot be settled"}`);
        try {
          const applied = await applyFrontPlan(outcome.frontPlan, seen.probe?.frontId, steps!);
          outcome.settleFront(settledFrontOf(applied.settle, applied.frontId));
        } catch (error) {
          throw new LocalDeployError(`Pending cutover returned to revision ${pending.previous.receipt.runtime.revision}, but its front could not be settled (${(error instanceof Error ? error.message : String(error)).replace(/\.$/, "")}); deploy again to retry.`);
        }
      }
      if (outcome.candidateRemoved === true || controlField(await docker(["rm", "--force", outcome.cleanupCandidateId]), "code") === 0) {
        removeRetiredControlCredential(project.root, name, pending.runtime.revision);
      }
    }
    record = readLocalRecord(project.root, name);
    generation = localRecordGeneration(record);
    if (managed !== undefined) managed = { ...managed, expectedAdmissionGeneration: outcome.receipt.committedAdmissionGeneration };
  }
  // A plain deploy keeps the settings set with env set on the revision it takes its limits from, as it keeps those limits; a name it
  // passes itself (project map, --env or a secret) wins. Read after recovery, so the revision is the one that now serves; joined into
  // options.env (and managed.env), so the container, the recorded environment and the identical-repeat fingerprint all carry them.
  const carried = back === undefined && reuse === undefined ? await envSetCarry(record, project.root, name, managed?.env ?? options.env ?? {}, managed?.secrets ?? options.secrets ?? {},
    Object.hasOwn(options, "resetSettings") && options.resetSettings === true, docker) : undefined;
  // An unproven record (a clone can carry a planted one) carries nothing, and its names are not printed: one line says so.
  const notCarried = carried !== undefined && "notProven" in carried ? carried.notProven : undefined;
  const settings = carried !== undefined && "notProven" in carried ? undefined : carried;
  if (notCarried !== undefined) log(`Settings set with env set on revision ${notCarried} were not carried: the record is not proven to be this machine's${
    Object.hasOwn(options, "resetSettings") && options.resetSettings === true ? "." : "; pass them with --env NAME=value."}`);
  if (settings !== undefined && !settings.reset) {
    options = { ...options, env: { ...settings.values, ...options.env } };
    if (managed !== undefined) managed = { ...managed, env: { ...settings.values, ...managed.env } };
  }
  if (settings !== undefined && (settings.names.length > 0 || settings.damaged === true)) log(settings.damaged === true || settings.reset
    ? resetSettingsDroppedLine(settings, { memory: Object.hasOwn(options, "memory") && options.memory !== undefined, cpus: Object.hasOwn(options, "cpus") && options.cpus !== undefined })
    : `Keeping ${settings.names.join(", ")} from revision ${settings.fromRevision} (set with omega deploy env set); --reset-settings drops ${settings.names.length === 1 ? "it" : "them"}.`);
  if (carried === undefined && Object.hasOwn(options, "resetSettings") && options.resetSettings === true) {
    log("--reset-settings: nothing to drop (no setting set with env set would be dropped).");
  }
  // Names only, from a proven record: the steering settings left out, and how to pass one that is meant.
  if (settings !== undefined && settings.leftOut.length > 0) { const one = settings.leftOut.length === 1; log(`Not carrying ${settings.leftOut.join(", ")} from revision ${settings.fromRevision} (set with omega deploy env set): ${one ? "it steers" : "they steer"} how the server loads code or where it connects; pass ${one ? "it" : "them"} with --env NAME=value if meant.`); }
  const carry = settings === undefined || (settings.names.length === 0 && settings.damaged !== true) ? undefined : { names: settings.names, fromRevision: settings.fromRevision, ...(settings.damaged === true ? { damaged: true as const } : {}) };
  const settingsResult: Pick<LocalDeployment, "carriedSettings" | "resetSettings" | "settingsNotCarried" | "uncarriedSettings"> = notCarried !== undefined ? { settingsNotCarried: { fromRevision: notCarried } }
    : { ...(carry === undefined ? {} : settings!.reset ? { resetSettings: carry } : { carriedSettings: carry }),
      ...(settings === undefined || settings.leftOut.length === 0 ? {} : { uncarriedSettings: { names: settings.leftOut, fromRevision: settings.fromRevision } }) };
  // What the new revision records as set with env set: an env change's names, a scale's kept ones, a plain deploy's kept ones (a rollback's entry is its own).
  const envSetSettings = reuse !== undefined || (back !== undefined && !same) ? reuseEnvSet : settings !== undefined && !settings.reset ? settings.names : [];
  let previousManaged = record !== undefined && Object.hasOwn(record, "managed") ? record.managed : undefined;
  // A deployer that died between a cutover commit and its `docker update` left the live revision on `--restart no`.
  if (previousManaged !== undefined && record?.current != null) await repairLiveRestartPolicy(docker, previousManaged.containerId, record.current, log);
  refuseImageUpdate(record, project.root, name);
  if (record !== undefined && record.prefix !== prefix) throw new LocalDeployError(`${name} was deployed with prefix ${record.prefix}; pass --prefix ${record.prefix}.`);
  // The deployment's run store: asked for, else its own. A switch is refused here, before any Docker change.
  const runStoreKind = resolveRunStore(options.runStore, record, name);
  const runStoreFields = runStoreRecordFields(runStoreKind, prefix, name);
  if (runStoreKind === "postgres") {
    for (const key of [...Object.keys(managed?.env ?? options.env ?? {}), ...Object.keys(managed?.secrets ?? options.secrets ?? {})]) {
      if (key === RUN_STORE_URL_ENV || key === MASK_KEY_ENV) throw new LocalDeployError(`${key} is set by --run-store postgres; remove it from the settings and secrets.`);
    }
  }
  // The previous boot of a committed cutover (this deploy's recovery above, or a deployer killed after its commit).
  if (controlField(record, "retiring") !== undefined) {
    await reclaimRetiredBoot(docker, project.root, name, log);
    record = readLocalRecord(project.root, name);
    generation = localRecordGeneration(record);
  }
  // After this deploy's own recovery: a caller that opted out of in-place replacement never stops a live revision in place. A live
  // managed revision on the same port is replaced behind a front (frontMode below); recovery may have moved it onto that port.
  const refuseInPlace = managed?.refuseInPlaceReplace === true;
  // A live revision with no managed authority is an unmanaged deployment: the bootstrap path would stop it.
  if (refuseInPlace && record !== undefined && record.current !== null && controlField(record, "managed") === undefined) {
    throw new LocalDeployError(`Revision ${record.current} of ${name} is live and was not deployed with --managed. Deploy without --managed or tear it down first.`);
  }
  // A deployment behind a front: the front owns the user's port, so only a managed redeploy on that port, aimed from the revision
  // the front serves, can replace anything; refused here, before anything is built or started.
  const behindFront = controlField(record, "front") as LocalDeploymentRecord["front"] | undefined;
  if (record !== undefined && behindFront !== undefined) {
    if (managed === undefined) throw new LocalDeployError(`${name} is served behind a front on port ${record.port}; redeploy it as a managed deployment.`);
    if ((requestedPort ?? record.port) !== record.port) throw new LocalDeployError(`${name} is served behind a front on port ${record.port}; a redeploy keeps that port (tear the deployment down to move it).`);
    if (previousManaged === undefined || record.current === null || behindFront.targetRevision !== record.current) {
      throw new LocalDeployError(`${name} is served behind a front aimed at revision ${behindFront.targetRevision}, which is not its live managed revision; tear it down and deploy again.`);
    }
  }
  const owner = await assertLocalNamespaceOwner(docker, project.root, prefix, name, record, log);
  // The record-named live container is checked before anything is built, started or stopped (a cloned record can name any container).
  const liveContainerId = await refuseForeignLiveContainer(docker, owner, prefix, name, record);
  // A live managed boot Docker holds under neither its recorded id nor its container name (removed by hand) holds no authority and
  // cannot take part in a cutover: it can neither hand over nor take authority back. A front-less deployment's redeploy boots the
  // new revision in its place as a bootstrap on the deployment's own port, from the run store's own admission generation (below),
  // and keeps the record's stop, so it comes back stopped. Behind a front the front keeps the port, so the cutover path stays.
  const liveEntry = record?.current == null ? undefined : record.revisions.find((item) => item.revision === record!.current);
  const liveGone = liveContainerId === undefined && managed !== undefined && previousManaged !== undefined && record !== undefined && liveEntry !== undefined &&
    controlField(record, "front") === undefined && controlField(record, "pendingCutover") === undefined && controlField(record, "pendingBootstrap") === undefined &&
    (requestedPort ?? record.port) === record.port && await liveContainerGone(docker, previousManaged.containerId, liveEntry.container, true); // a container under the parked name is not gone: the resume proves it below
  if (liveGone) {
    log(`Revision ${record!.current}'s container is missing (removed outside Omega); the new revision starts in its place on port ${record!.port}`);
    previousManaged = undefined;
  }
  // Resume: a managed boot that is recorded as current but not running, with nothing pending and not stopped, is a rollback that
  // died after its candidate was cleared (or a boot that died). Restore it before anything else builds or stops.
  if (managed !== undefined && record !== undefined && previousManaged !== undefined && record.current != null && controlField(record, "stopped") == null &&
    (requestedPort ?? record.port) === record.port) {
    const live = record.current;
    const old = record.revisions.find(item => item.revision === live);
    const named = old === undefined ? undefined : await readContainerId(docker, old.container);
    const oldId = old === undefined ? undefined : named ?? await readContainerId(docker, parkedName(old.container, previousManaged.containerId));
    const state = oldId === undefined ? undefined : await docker(["container", "inspect", "--format", "{{.State.Running}}", named === undefined ? oldId : old!.container]);
    // Only an explicit "not running" answer resumes; a missing or unreadable one never starts anything.
    if (oldId !== undefined && state !== undefined && controlField(state, "code") === 0 && String(controlField(state, "stdout") ?? "").trim() === "false") {
      // The stopped boot's recorded image would start with the volume and the live container's whole environment: proven first, as scale and env are.
      // A boot found only under its parked name (a same-port rollback renamed it and died before restoring it) has no container under the
      // recorded name for the proof to inspect, so it is proven by the id the parked name resolved to: that full id must be the record's
      // managed containerId and carry this deployment's labels, so a parked name holding any other container (the name abbreviates the id to
      // 8 hex) is refused like any unproven resume, and the container restored below is the one proven.
      await refuseUnprovenReuse(docker, project.root, name, record.prefix, old!, "resume", named === undefined ? oldId : undefined);
      const progress = { generation };
      const boot = await restorePreviousBoot(docker, project.root, name, oldId, owner, ensureToken(tokenFileOf(project.root, name)),
        previousManaged.receipt.committedAdmissionGeneration, options.portReleaseMs ?? PORT_RELEASE_MS, options.healthTimeoutMs ?? 60_000, progress)
        .catch((error: unknown) => { throw new LocalDeployError(`Revision ${record!.current} of ${name} was not running and could not be restarted (${(error instanceof Error ? error.message : String(error)).replace(/\.$/, "")}). Deploy again once the port is free.`); });
      record = readLocalRecord(project.root, name);
      generation = progress.generation;
      previousManaged = boot;
      managed = { ...managed, expectedAdmissionGeneration: boot.receipt.committedAdmissionGeneration };
    }
  }
  // when Docker's restart policy restarted the live container (crash or OOM kill), the container
  // self-activated at a higher admission generation than the record still holds. Sync the record to the live
  // container's current active receipt before starting a candidate so env set / scale / cutover do not fail
  // with "Revision ownership lost".
  if (managed !== undefined && record !== undefined && previousManaged !== undefined && record.current != null &&
      controlField(record, "pendingCutover") === undefined && controlField(record, "pendingBootstrap") === undefined) {
    const liveCred = readControlCredential(project.root, name, record.current);
    if (liveCred !== undefined) {
      const refreshed = await readActiveStateForRefresh(
        docker,
        previousManaged.containerId,
        REVISION_CONTROL_PORT_IN_CONTAINER,
        liveCred,
        { deploymentId: name, revision: record.current, minAdmissionGeneration: previousManaged.receipt.committedAdmissionGeneration }
      ).catch(() => undefined);
      if (refreshed !== undefined && refreshed.committedAdmissionGeneration > previousManaged.receipt.committedAdmissionGeneration) {
        log(`Revision ${record.current} was restarted by Docker (admission generation ${refreshed.committedAdmissionGeneration}, record had ${previousManaged.receipt.committedAdmissionGeneration}); syncing record before cutover`);
        const updatedManaged: ManagedRevision = { ...previousManaged, receipt: refreshed };
        writeLocalRecord(project.root, { ...record, managed: updatedManaged }, generation);
        record = readLocalRecord(project.root, name)!;
        generation = localRecordGeneration(record);
        previousManaged = updatedManaged;
        managed = { ...managed, expectedAdmissionGeneration: Math.max(managed.expectedAdmissionGeneration, refreshed.committedAdmissionGeneration) };
      }
    }
  }
  // a stop made on the running deployment itself (a token or Studio stop through POST /studio/v1/deployment/stop, an emergency
  // stop included) is held by its runtime only, not in the record. A managed redeploy carries it as it carries the record's own: the
  // record takes it (masked fields only), so the new revision boots stopped, takes over stopped and comes back stopped, and the start
  // that clears it reviews it. Read through the same gate status and start use; unreadable or no stop changes nothing.
  if (managed !== undefined && record !== undefined && previousManaged !== undefined && record.current != null && controlField(record, "stopped") == null &&
      controlField(record, "pendingCutover") === undefined && controlField(record, "pendingBootstrap") === undefined) {
    const held = await readManagedResumeStop(docker, { projectRoot: project.root, name } as LocalDeploymentStopOptions, record, previousManaged.containerId)
      .catch((): ManagedResumeStop => ({ readable: false, stop: undefined }));
    if (held.readable && held.stop !== undefined) record = { ...record, stopped: carriedRuntimeStop(held.stop) };
  }
  // A boot parked by an earlier same-port rollback and never removed (a crash after its replacement was consumed) goes before anything boots.
  if (record !== undefined) {
    const kept = new Set([previousManaged?.containerId, record.managed?.containerId, record.pendingBootstrap?.candidateContainerId].filter((id): id is string => id !== undefined));
    await removeStrayParked(docker, prefix, name, names.repository, owner, kept, log);
  }
  // A managed deploy with no record starts at generation 0 and adopts a leftover run-store volume (an earlier deploy that failed before
  // it was recorded) when its labels name this project and deployment. The booting runtime commits only if the volume's admission
  // floor equals that generation, so a volume that once held another one fails the candidate closed; unreadable or foreign labels refuse here.
  if (managed !== undefined && record === undefined &&
    (await dockerOk(docker, ["volume", "ls", "--filter", `name=${names.volume}`, "--format", "{{.Name}}"])).split("\n").some(line => line.trim() === names.volume)) {
    const labels = await volumeLabelsOf(docker, names.volume);
    if (labels === undefined) throw new LocalDeployError(`The labels of the run-store volume ${names.volume} could not be read, so it cannot be adopted. Run omega deploy teardown --local-docker --name ${name}, or deploy without --managed.`);
    if (labels[LABELS.prefix] !== prefix || labels[LABELS.name] !== name || labels[LABELS.owner] !== owner) {
      throw new LocalDeployError(`The labels of the run-store volume ${names.volume} do not match this project and name, so it cannot be adopted. Run omega deploy teardown --local-docker --name ${name}, or deploy without --managed.`);
    }
    log(`Adopting the run-store volume ${names.volume} left with no deployment record`);
  }
  // The record's admission generation belongs to the volume it was recorded against. A volume removed or replaced by hand
  // (its CreatedAt differs) would fail the boot's generation check later and less clearly, so refuse here, before any boot.
  const recordedVolume = managed === undefined ? undefined : controlField(controlField(record, "admission"), "volumeCreatedAt");
  if (typeof recordedVolume === "string" && await volumeCreatedAtOf(docker, names.volume) !== recordedVolume) {
    throw new LocalDeployError(`The run-store volume ${names.volume} was removed or replaced since this deployment's admission generation was recorded, so the generation no longer describes it. Run omega deploy teardown --local-docker --name ${name}, then deploy again.`);
  }
  // A bootstrap (no managed boot holds authority) starts from the run store's own admission generation when the record fell behind it:
  // restarts and restores commit generations that a failed or killed deployer never wrote back. Only ever raised, never lowered, and
  // only here, where no managed revision is live to admit concurrently; the booting runtime still commits only at an exact match.
  if (managed !== undefined && previousManaged === undefined && record !== undefined) {
    const kept = controlField(controlField(record, "admission"), "generation");
    const volumeAt = await probeVolumeAdmission(docker, recordedImageOf(record), names.volume, name);
    const floor = bootstrapAdmissionFloor(managed.expectedAdmissionGeneration, typeof kept === "number" ? kept : undefined, volumeAt?.generation);
    if (floor > managed.expectedAdmissionGeneration) {
      log(`The run store is at admission generation ${floor}; the deployment record had ${managed.expectedAdmissionGeneration}. Starting from ${floor}`);
      managed = { ...managed, expectedAdmissionGeneration: floor };
    }
  }
  if (back !== undefined && record?.current === back.revision && !same) throw new LocalDeployError(`Revision ${back.revision} of ${name} is already live; there is nothing to roll back.`);
  let bundle: ProjectBundle | undefined, runtime: Awaited<ReturnType<typeof ensureRuntime>> | undefined;
  if (back === undefined && reuse === undefined) { // A rollback serves revision n's recorded image, a scale the live one's: nothing is bundled or built.
    if (project.source === "init") log(`No omega.studio.json: serving the omega init entries ${project.entries.map((entry) => entry.id).join(", ")}, as omega dev does`);
    options.onPhase?.("bundling");
    bundle = bundled ?? bundleProject(project.root); // a project deploy's, made before its lifecycle lock (deployLocalDocker)
    log(`Bundled ${bundle.files.length} files (sha256 ${bundle.sha256.slice(0, 12)}); left out ${bundle.excluded.length}: ` +
      `${bundle.excluded.map((item) => item.path).join(", ") || "nothing"}`);
    options.onPhase?.("building");
    const choice = withBridgeRuntime(chooseRuntime({ ...options, usesBuildKey: project.buildKey, ...(project.build.node === undefined ? {} : { node: project.build.node }) }), project);
    runtime = await ensureRuntime({
      docker, log, choice: managed === undefined ? choice : { ...choice, contract: MANAGED_REVISION_RUNTIME_CONTRACT },
      ...(options.rebuildRuntime === undefined ? {} : { rebuild: options.rebuildRuntime }),
      ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot })
    });
  }
  const runtimeImage = runtime?.image ?? "";
  const runtimeBuilt = runtime?.built ?? false;
  const studio = options.studio ?? record?.studio ?? true;
  // The running revision drains for the window it was started with; the new one gets the flag's, else the deployment's
  // (a rollback: revision n's own).
  const previousStopS = recordDrainTimeoutS(record) ?? CONTAINER_STOP_TIMEOUT_S;
  const drainTimeoutS = back !== undefined ? (Object.hasOwn(back, "drainTimeoutS") ? back.drainTimeoutS : undefined)
    : Object.hasOwn(options, "drainTimeoutS") && options.drainTimeoutS !== undefined ? options.drainTimeoutS : recordDrainTimeoutS(record);
  // The limits follow the drain timeout's rule: a rollback serves its revision's own, else the flag's, else the deployment's.
  const own = (key: "memory" | "cpus") => Object.hasOwn(options, key) && options[key] !== undefined;
  const recorded = back !== undefined ? revisionResources(back) : reuse !== undefined ? revisionResources(reuse) : recordResources(record);
  const merged: LocalRevisionResources | undefined = back !== undefined ? recorded
    : own("memory") || own("cpus") || recorded !== undefined ? { ...recorded, ...(own("memory") ? { memory: options.memory! } : {}), ...(own("cpus") ? { cpus: options.cpus! } : {}) } : undefined;
  // A scale given clearLimits (`--memory none`, `--cpus none`) drops those limits: the new revision runs with none for each.
  const clearLimits = back === undefined && reuse !== undefined && change === "scale" && Object.hasOwn(options, "clearLimits") ? options.clearLimits ?? [] : [];
  const resources: LocalRevisionResources | undefined = merged === undefined || clearLimits.length === 0 ? merged
    : Object.fromEntries(Object.entries(merged).filter(([key]) => !clearLimits.includes(key as "memory" | "cpus"))) as LocalRevisionResources;
  const imagePort = customerImage === undefined ? undefined : requestedPort ?? record?.port ?? await freePort();
  const imageToken = customerImage === undefined ? undefined : ensureToken(tokenFileOf(project.root, name));
  // The run's --install-command / --build-command change the image, so they join the fingerprint (only when given: a
  // deploy without them keeps the fingerprint it always had), in a fixed order whatever order the flags came in.
  const buildOverrides = Object.hasOwn(options, "buildOverrides") ? options.buildOverrides : undefined;
  const imageConfigSha256 = customerImage === undefined ? undefined : createHmac("sha256", imageToken!).update(JSON.stringify([
    customerImage, bundle!.contentSha256, runtime!.id, studio, imagePort, ...(drainTimeoutS === undefined ? [] : [drainTimeoutS]), ...(resources === undefined ? [] : [resources]),
    ...(buildOverrides === undefined ? [] : [{ buildOverrides: [buildOverrides.install ?? null, buildOverrides.command ?? null] }]),
    Object.entries({ ...(options.env ?? {}), ...(options.secrets ?? {}) }).sort()
  ])).digest("hex");
  const current = record?.revisions.find((item) => item.revision === record?.current);
  // The fingerprint compares effective values. Reclassifying a key requires a revision even when its value matches.
  const recordedSecrets = current === undefined ? [] : revisionEnvironment(current)?.secrets ?? [];
  const requestedSecrets = Object.hasOwn(options, "secrets") ? options.secrets ?? {} : {};
  const sameSecrets = recordedSecrets.length === Object.keys(requestedSecrets).length && recordedSecrets.every((key) => Object.hasOwn(requestedSecrets, key));
  // A rollback serves the limits its revision recorded, a scale the ones it was given (above): the user is told when they
  // differ from the live revision's.
  const limitChanges = (back !== undefined && !same) || (back === undefined && reuse !== undefined && change === "scale") ? limitChangesFrom(current, resources) : [];
  // An identical repeat is a no-op for an unmanaged deployment and, with deploys managed by default, for a deployment that is
  // already managed on the same port with no cutover or bootstrap pending. A never-managed live deployment is still adopted.
  const identicalNoop = managed === undefined || (previousManaged !== undefined && (requestedPort ?? record?.port) === record?.port &&
    controlField(record, "pendingCutover") === undefined && controlField(record, "pendingBootstrap") === undefined);
  if (identicalNoop && sameSecrets && record !== undefined && controlField(record, "stopped") == null && current?.status === "live" && current.sbom !== undefined && !runtimeBuilt &&
    imageConfigSha256 !== undefined && current.imageConfigSha256 === imageConfigSha256 && await containerRunning(docker, current.container)) {
    const ownPort = revisionServePort(record, current.revision);
    const url = `http://127.0.0.1:${record.port}`, own = `http://127.0.0.1:${ownPort}`;
    // A stopped/unhealthy revision is repaired through the existing replacement path, never reported as a no-op.
    const entries = await waitForHealth(own, { revision: current.revision, timeoutMs: options.healthTimeoutMs ?? 120_000 })
      .then(() => entriesOf({ docker, container: current.container, port: ownPort }, imageToken!, true)).catch(() => null);
    if (entries !== null) return {
      name, revision: current.revision, previousRevision: null, url, port: record.port, container: current.container,
      image: current.image, volume: record.volume, tokenFile: tokenFileOf(project.root, name), studioUrl: studio ? `${url}/` : null,
      runtimeImage, runtimeBuilt, sbom: current.sbom, entries,
      bundle: { sha256: bundle!.sha256, contentSha256: bundle!.contentSha256, excluded: bundle!.excluded, files: bundle!.files.length },
      dependencies: current.dependencies === undefined ? null
        : { ...current.dependencies, reused: true, installSeconds: null, summaries: project.stages.map((stage) => stage.summary) }, ...settingsResult
    };
  }
  // A bridge project's revisions cannot share its `/data` directory, so its redeploy stops the live revision before the
  // candidate starts (exclusiveBridgeData below). That is an in-place replace, which refuseInPlaceReplace forbids. Behind
  // an existing front, the candidate instead uses an ephemeral loopback port on the deployment network and retargets the
  // existing front after sequential handover. Refused once an identical repeat (a no-op) has returned, before anything stops.
  if (project.bridge === true && managed !== undefined && record !== undefined && record.current !== null && refuseInPlace) {
    throw new LocalDeployError(`${name} is a bridge project: its revisions cannot share their data directory, so revision ${record.current} would have to stop before the new one starts, and this deploy refuses to stop a live revision in place. Deploy without refusing an in-place replace, or tear it down first.`);
  }
  const previous = record?.current ?? null;
  // A rollback allocates a new revision; a token rotation serves the live revision in place.
  const inPlace = back !== undefined && same;
  let rollbackTarget: LocalRollback["rollbackTarget"];
  const revision = inPlace ? back.revision : Math.max(0, ...(record?.revisions ?? []).map((item) => item.revision),
    ...(await existingRevisions(docker, prefix, name))) + 1;
  const image = inPlace ? back.image : names.image(revision);
  const keepImages = options.keepImages ?? KEPT_REVISION_IMAGES;
  const history = back === undefined && reuse === undefined
    ? revisionImageHistory(record?.revisions ?? [], revision, image, previous, names.repository, keepImages) : undefined;
  const warning = history === undefined ? undefined : retentionWarning(revision, history, keepImages);
  if (warning !== undefined) log(warning);
  // Claim the shared run-store namespace before building project images. Docker's create-if-absent
  // preserves an existing volume's labels, so check again if another root won creation in between.
  await dockerOk(docker, ["volume", "create", ...labelArgs(prefix, name, { [LABELS.owner]: owner }), names.volume]);
  await assertLocalNamespaceOwner(docker, project.root, prefix, name, record);
  const volumeCreatedAt = managed === undefined ? undefined : await volumeCreatedAtOf(docker, names.volume);
  // A postgres deployment's database is up and healthy before anything builds or stops; a redeploy finds it as it left it.
  if (runStoreKind === "postgres") {
    await ensureLocalPostgres({ docker, root: project.root, prefix, name, owner, timeoutMs: options.healthTimeoutMs ?? 120_000, log });
    await assertLocalNamespaceOwner(docker, project.root, prefix, name, record);
  }
  const serveStore = runStoreServe(runStoreKind, project.root, prefix, name);
  const serveNetwork = Object.hasOwn(serveStore, "network") ? serveStore.network : undefined;
  const ref = { root: project.root, prefix, name };
  const dependencies = back !== undefined || reuse !== undefined || project.stages.length === 0 ? null
    : await ensureDependencyImage({ docker, ref, runtimeImage, runtimeId: runtime!.id, plans: project.stages, log });
  const droppedSecrets = back === undefined ? droppedSecretNames(record, managed?.secrets ?? options.secrets) : []; const namesProven = droppedSecrets.length > 0 && await revisionNamesProvenHere({ projectRoot: project.root, name, revision: record!.current!, docker }); const dropped: Pick<LocalDeployment, "droppedSecrets"> = droppedSecrets.length === 0 || !namesProven ? {} : { droppedSecrets }; if (droppedSecrets.length > 0) log(droppedSecretsWarning(droppedSecrets, record!.current!, revision, reuse !== undefined && change === "env", namesProven)); // before anything is built, stopped or started; the live revision's names only when this machine wrote them
  // The code this revision runs: a build's own, else the one its record holds (a rollback serves revision n's image, a scale the live one's).
  const codeDigest = back !== undefined ? recordedRevisionDigest(back) : reuse !== undefined ? recordedRevisionDigest(reuse)
    : revisionCodeDigest({ contentSha256: bundle!.contentSha256, runtimeId: runtime!.id, dependencyKey: dependencies?.key, buildCommand: project.build.command, customerImage });
  let sbom = back?.sbom;
  if (reuse !== undefined) {
    if (reuse.image !== localNames(prefix, name).image(reuse.revision)) throw new LocalDeployError(`Revision ${reuse.revision}'s recorded image is not this deployment's own (${localNames(prefix, name).image(reuse.revision)}), so it is not used. Revision ${reuse.revision} keeps serving; redeploy instead: omega deploy --local-docker.`);
    const byRevision = new Map(record?.revisions.map((item) => [item.revision, item]));
    const served = `the image built by r${sourceBuildRevision(reuse, byRevision)} (tagged ${image})`;
    log(change === "env" ? `Changing settings: revision ${revision} serves ${served} with the new environment`
      : `Scaling: revision ${revision} serves ${served} with new limits`);
    await relabelImage(docker, ref, reuse.image, { image, revision, bundleSha256: reuse.bundleSha256 });
    sbom = await readImageSbom(docker, ref, image, revision);
  } else if (back === undefined) {
    log(`Building ${image} FROM ${dependencies?.image ?? runtimeImage}`);
    await buildProjectImage(docker, project.root, bundle!, {
      image, from: dependencies?.image ?? runtimeImage, name, revision, studio, prefix,
      ...(project.build.command === undefined ? {} : { buildCommand: project.build.command })
    }, log);
    // The SBOM summary is in the result (`sbom`) and `omega deploy sbom`; the progress does not repeat it.
    sbom = await readImageSbom(docker, ref, image, revision);
  } else {
    const limits = limitChanges.map((item) => `${item.limit}: ${item.serves ?? "no limit"}, was ${item.was ?? "no limit"} on r${item.wasRevision}`).join("; ");
    const withLimits = limits === "" ? "" : ` and its recorded limits (${limits})`;
    if (inPlace) log(`Rolling back to revision ${revision}: serving its recorded image ${image}${withLimits}`);
    else {
      // The new revision's tag is a re-tag of revision n's image (a FROM relabel, as env set and scale make), so it carries its own revision.
      rollbackTarget = { revision: back.revision, image: back.image, forward: rollsForward(record?.revisions ?? [], back.revision, record?.current ?? null) };
      log(`Rolling ${rollbackTarget.forward ? "forward" : "back"} to revision ${back.revision}: revision ${revision} serves its recorded image ${back.image}${withLimits}`);
      if (typeof back.bundleSha256 !== "string") throw new LocalDeployError(`Revision ${back.revision} has no recorded bundle digest; redeploy instead: omega deploy --local-docker.`);
      await relabelImage(docker, ref, back.image, { image, revision, bundleSha256: back.bundleSha256 });
      sbom = await readImageSbom(docker, ref, image, revision);
    }
  }
  const tokenFile = tokenFileOf(project.root, name);
  const token = imageToken ?? ensureToken(tokenFile);
  const port = imagePort ?? requestedPort ?? record?.port ?? await freePort();
  // An entry is signed (local-revision-mac.ts) only when its names and settings are this invocation's own or come from a revision this
  // machine is proven to have written: a rollback (or rotate-token) serves revision n's recorded entry, and a scale or env set takes the live
  // revision's recorded names and settings, so when THAT revision's MAC is missing or does not verify (a cloned, planted or edited record)
  // the entry is written with no MAC at all, whatever its secret count (the caller typing every name back changes nothing: a fresh MAC
  // would turn a record-sourced entry into a proven one). The old MAC a rollback's `{ ...back }` carries is dropped too, never kept. A
  // build deploy derives nothing from a record, so it is always signed. A failed release (env set) and the served entry follow the same rule.
  const derivedFrom = back ?? reuse, derivedUnproven = derivedFrom !== undefined && !revisionSecretsProven({ projectRoot: project.root, name, revision: derivedFrom });
  // Each signed entry binds the release command the record holds once it is written (withReleaseBinding): the served entry the command
  // this deploy leaves recorded, a failed release's entry the record's unchanged one. An entry whose command is not signable (releaseSignable:
  // neither given now, proven, nor bound by a proven revision) is written with no MAC, never signed over that command.
  const signedUnlessDerivedUnproven = (item: LocalRevision, releaseCommand: string | undefined): LocalRevision => { const bound = withReleaseBinding(item, releaseCommand); return derivedUnproven || !releaseSignable(releaseCommand) ? Object.fromEntries(Object.entries(bound).filter(([key]) => key !== "secretsMac")) as LocalRevision : withSecretsMac(bound, project.root, name, log); };
  const release = nextRelease(options, record); if (release.repeated && back === undefined && release.kept !== undefined && provenRelease !== release.kept.command && !(reuse !== undefined && change === "scale") && !(reuse !== undefined && change === "env" && Object.hasOwn(options, "skipReleaseCommand") && options.skipReleaseCommand === true)) throw new ReleaseCommandUnproven(release.kept.command, Object.values(managed?.secrets ?? options.secrets ?? {}), reuse !== undefined && change === "env"); // the record changed since it was proven
  const scaling = back === undefined && reuse !== undefined && change === "scale", skipped = back === undefined && reuse !== undefined && change === "env" && Object.hasOwn(options, "skipReleaseCommand") && options.skipReleaseCommand === true, run = back === undefined && !scaling && !skipped ? release.kept : undefined; if (release.cleared !== undefined) log(`Cleared the recorded release command (was: ${shortReleaseCommand(release.cleared.command, Object.values(managed?.secrets ?? options.secrets ?? {}))}); none ran.`); if (release.kept !== undefined && back !== undefined) log("Release command not run on rollback."); if (release.kept !== undefined && scaling) log("Release command not run (scale changes only limits)."); if (release.kept !== undefined && skipped) log(skippedReleaseLine(project.root, name, release.kept.command)); const ran = run === undefined ? undefined : await runReleaseCommand(docker, { command: run.command, timeoutS: run.timeoutS, ...(release.repeated ? { ...(release.limitOnly === true ? { limitOnly: true as const } : { recordedAt: run.recordedAt }), ...(reuse !== undefined && change === "env" ? { because: "environment" as const } : {}) } : { recorded: recordRelease(record)?.command ?? null }), keep: { root: project.root, name },
    ...(environmentIdentity === undefined ? {} : { deploymentEnvironment: environmentIdentity }),
    container: `${names.container(revision)}-release`, image, network: names.network, revision, live: previous, env: managed?.env ?? options.env ?? {}, secrets: managed?.secrets ?? options.secrets ?? {}, memory: resources?.memory, cpus: resources?.cpus, log, stream: options.log !== undefined }).catch((error: unknown) => { if (error instanceof ReleaseCommandFailed) recordReleaseFailure(project.root, record, generation, { name, prefix, port, volume: names.volume, studio, ...runStoreFields, ...environmentIdentity }, signedUnlessDerivedUnproven({ revision, image, container: names.container(revision), bundleSha256: bundle?.sha256 ?? reuse!.bundleSha256, contentSha256: bundle?.contentSha256 ?? reuse!.contentSha256, createdAt: new Date().toISOString(), status: "failed", failure: error.reason, environment: recordedEnvironment(managed?.env ?? options.env, managed?.secrets ?? options.secrets), ...(sbom === undefined ? {} : { sbom }), ...(reuse === undefined ? {} : reuseProvenance(reuse, change)) } as LocalRevision, recordRelease(record)?.command)); throw error; }); // before anything starts or stops
  const previousContainer = previous === null ? undefined : record!.revisions.find((item) => item.revision === previous)?.container;
  const previousId = previousContainer === undefined ? undefined : await readContainerId(docker, previousContainer);
  // Docker holds a different container under the name than the one checked above (a restored boot, or one put there since): check it again before it is stopped, parked or removed.
  if (previousId !== undefined && previousId !== liveContainerId) await refuseForeignLiveContainer(docker, owner, prefix, name, record);
  // Bridge projects (e.g. Python LangGraph) hold a lifetime-exclusive OS file lock on the shared `/data` bridge
  // directory, so two revisions cannot mount the same volume simultaneously. Hand over sequentially (drain and
  // stop the live revision to release the lock, then boot the candidate and restore the prior revision on failure).
  const exclusiveBridgeData = project.bridge === true;
  // Behind a front (or, with frontCutover or refuseInPlaceReplace, its first one) a same-port managed redeploy is a parallel cutover too: the
  // candidate publishes an ephemeral loopback port beside the old revision, and the front, not a revision, owns the user's port.
  const frontMode = !exclusiveBridgeData && managed !== undefined && previousManaged !== undefined && previous !== null && record !== undefined && port === record.port &&
    (behindFront !== undefined || managed.frontCutover || managed.refuseInPlaceReplace);
  // A bridge project already served behind an existing front hands over sequentially (stopping the live revision first to release
  // exclusive /data locks) while keeping the front on the user's port: the new candidate publishes an ephemeral loopback port on
  // the deployment network, then the existing front is retargeted to it.
  const bridgeBehindFront = exclusiveBridgeData && managed !== undefined && previousManaged !== undefined && previous !== null && record !== undefined && port === record.port &&
    behindFront !== undefined;
  const usesFront = frontMode || bridgeBehindFront;
  const servePort = usesFront ? await freePort() : port;
  const parallel = !exclusiveBridgeData && managed !== undefined && previousManaged !== undefined && previous !== null && record !== undefined && (port !== record.port || frontMode);
  // The live revision served again (rotate-token): the new container takes its name, so the old one moves aside by id
  // once stopped, and back if the new one fails.
  const parked = same && previousContainer !== undefined && previousId !== undefined ? parkedName(previousContainer, previousId) : undefined;
  if (same && (parked === undefined || managed !== undefined)) throw new LocalDeployError(`Revision ${previous} of ${name} has no container to replace; deploy it again.`);
  // Validate/prepare the existing front infrastructure BEFORE stopping the live bridge container so a preflight failure never causes an outage.
  let bridgeFrontNetwork: string | undefined;
  let bridgeFrontId = behindFront?.containerId;
  if (bridgeBehindFront) {
    bridgeFrontNetwork = await ensureFrontNetwork(docker, prefix, name, owner);
    await ensureFrontStateVolume(docker, prefix, name, owner, false);
    if (!await containerRunning(docker, behindFront!.containerId)) {
      const liveImage = record!.revisions.find((item) => item.revision === previous)?.image ?? image;
      const restarted = await startFrontContainer(docker, { prefix, name, owner, image: liveImage, port, existingId: behindFront!.containerId,
        publish: (attempt, cleanup) => whilePortHeld(docker, port, options.portReleaseMs ?? PORT_RELEASE_MS, attempt, cleanup) });
      bridgeFrontId = restarted;
      try { await aimFront(docker, restarted, prefix, name, behindFront!.generation, previous!); }
      catch (error) { if (await frontHolds(docker, restarted, prefix, name, behindFront!.generation, previous!) === undefined) throw error; }
    }
  }
  if (!parallel && previousContainer !== undefined && await containerRunning(docker, previousContainer)) {
    log(`Stopping revision ${previous} (it drains: in-flight runs get ${previousStopS} s)`);
    await dockerOk(docker, ["stop", "--time", String(previousStopS), previousContainer]);
  }
  const container = names.container(revision);
  // `base` is the revision's own endpoint (health, entries); `url` is what the user is given. They differ only behind a front.
  const base = `http://127.0.0.1:${servePort}`, url = `http://127.0.0.1:${port}`;
  // The container runs with this invocation's settings, so that is what the revision records (secrets as names only).
  const environment = recordedEnvironment(managed?.env ?? options.env, managed?.secrets ?? options.secrets);
  // A token rotation serves the live revision again in place. A rollback is a new revision recording revision n as the one whose image it
  // serves (`change: "rollback"`), with n's recorded limits, drain timeout, settings and dependencies; an env set or scale, the live one.
  const source = reuse ?? back as (LocalRevision & { readonly bundleSha256: string; readonly contentSha256: string }) | undefined;
  const served: LocalRevision = inPlace ? { ...back, status: "live", environment } : {
    revision, image, container, bundleSha256: bundle?.sha256 ?? source!.bundleSha256, contentSha256: bundle?.contentSha256 ?? source!.contentSha256, createdAt: new Date().toISOString(), status: "live",
    ...(reuse === undefined ? {} : reuseProvenance(reuse, change)), ...(back === undefined ? {} : { imageOf: back.revision, change: "rollback" as const }),
    ...(imageConfigSha256 === undefined ? {} : { imageConfigSha256 }), ...(drainTimeoutS === undefined ? {} : { drainTimeoutS }),
    ...(resources === undefined ? {} : { resources }), environment, ...(envSetSettings.length === 0 ? {} : { envSetSettings: [...envSetSettings] }), ...(codeDigest === undefined ? {} : { codeDigest }),
    ...(source?.dependencies === undefined ? {} : { dependencies: source.dependencies }),
    ...(dependencies === null ? {} : { dependencies: { image: dependencies.image, key: dependencies.key, reused: dependencies.reused, installSeconds: dependencies.installSeconds } }),
    sbom: sbom!
  };
  // The served entry is signed by the rule above (signedUnlessDerivedUnproven): a build's always, so a later rollback, scale or env change
  // may act on its names; a rollback's, rotate-token's, scale's or env set's only when the revision it derives from is proven. A proven
  // rollback target's old MAC is replaced by one for the entry as it is now, never kept.
  const signed = signedUnlessDerivedUnproven(served, release.kept?.command);
  // Behind a front the entry names the revision's own port (a rollback's entry takes this run's, never the one it last had).
  const entry: LocalRevision = usesFront ? { ...signed, port: servePort } : signed;
  let candidateId: string | undefined;
  // Where this revision's token-bearing loopback reads go: its own container (by id once captured) on its serve port.
  const ownRead = (): LoopbackRead => ({ docker, container: candidateId ?? container, port: servePort });
  let created = false;
  let runId: string | undefined;
  let liveManaged: ManagedRevision | undefined;
  let activationSent = false, bootstrapReserved = false, placeholderUnreserved = false;
  let settled: LocalDeployError | undefined, candidateRetired = false;
  // the admission CAS's own fixed refusal the candidate's activate answered with, said in the cutover's error (never other text).
  let activationRefusal: string | undefined;
  const refusedBecause = () => activationRefusal === undefined ? "" :
    activationRefusal === "Revision admission refused: tickets"
      ? ` The candidate's activation was refused: ${activationRefusal}. In-flight requests were still being admitted; retry shortly.`
      : ` The candidate's activation was refused: ${activationRefusal}.`;
  const controlPort = REVISION_CONTROL_PORT_IN_CONTAINER;
  const controlUrl = `http://127.0.0.1:${controlPort}`;
  // A managed record names the volume its admission generation was read from (the record keeps the first one it was given).
  // Behind a front, the committed record also names the front at the generation and revision this cutover wrote.
  let frontRecord: LocalDeploymentRecord["front"] | undefined = bridgeBehindFront && bridgeFrontId !== undefined && bridgeFrontId !== behindFront!.containerId
    ? { ...behindFront!, containerId: bridgeFrontId } : undefined;
  const removedImages = new Set([...history?.removed ?? [], ...history?.removedFailed ?? []]);
  const nextRecord = () => ({ ...recordWith(record, { name, prefix, port, volume: names.volume, studio, ...runStoreFields, ...environmentIdentity }, entry, revision, release),
    ...(managed === undefined || volumeCreatedAt === undefined ? {} : { admission: { generation: managed.expectedAdmissionGeneration, volumeCreatedAt } }),
    ...(frontRecord === undefined ? {} : { front: frontRecord }) });
  const releaseMs = options.portReleaseMs ?? PORT_RELEASE_MS;
  // A managed adoption of a live never-managed deployment boots in place (bootstrap), and a bootstrap migrates the shared
  // store before it is admitted. The old revision is stopped by now: copy its store, so a failed adoption restarts it on the
  // store it had, not on one a newer revision migrated. A Postgres run store is never copied: its runs and ledger stay where they are, and
  // the SQLite file beside it holds none of them.
  const adoption = managed !== undefined && previousManaged === undefined && previousContainer !== undefined && !parallel && runStoreKind !== "postgres" && !liveGone;
  let storeCopied = false;
  // The front target this cutover writes: from the live revision at the front's generation to this revision one above it (a
  // first front starts from generation 0). Reserved with the cutover, before the front is touched.
  const frontTarget: FrontCutoverTarget | undefined = frontMode ? { fromGeneration: behindFront?.generation ?? 0,
    toGeneration: (behindFront?.generation ?? 0) + 1, fromRevision: previous!, toRevision: revision } : undefined;
  let cutoverRequest: Parameters<typeof markFrontRetargeted>[3] | undefined;
  let frontProbeId: string | undefined, retargetAttempted = false, bridgeRetargetAttempted = false, portHandedOff = false, liveFrontId = bridgeFrontId ?? behindFront?.containerId, firstFrontId: string | undefined, firstSeeded = false;
  // The real front observation for this cutover's reconcile; nothing at all for a front-less one.
  const frontObserver = () => frontTarget === undefined ? {} : { observeFront: async () => {
    const now = readLocalRecord(project.root, name)!;
    const probe = await observeFrontCutover(docker, now, now.pendingCutover!, () => candidateServes(docker, candidateId, servePort, revision, token, options.healthTimeoutMs));
    frontProbeId = probe.frontId;
    return probe.observation;
  } };
  // A restored outcome under a front still holds its reservation: run its plan, then release it with the front the plan settled.
  const settleRestored = async (outcome: Extract<RevisionCutoverOutcome, { readonly phase: "restored" }>): Promise<void> => {
    if (outcome.frontPlan === undefined) return;
    if (outcome.settleFront === undefined) throw new LocalDeployError(outcome.frontPlan.failure ?? "no front target can serve");
    const frontId = frontProbeId ?? liveFrontId;
    const applied = await applyFrontPlan(outcome.frontPlan, frontId, frontSteps(docker, { prefix, name, owner, image, userPort: port, releaseMs,
      previousId: previousManaged!.containerId, candidateId: candidateId!, drainS: previousStopS, frontId }));
    outcome.settleFront(settledFrontOf(applied.settle, applied.frontId));
  };
  // A failed revision's last output: kept beside the record (its container is removed), and the error's cause and next step.
  // No secret value reaches the disk or the error: the deploy's own secret values and the serve token, the run store's (its URL,
  // that URL's password on its own, and the mask key), and known shapes.
  const failedRevisionValues = (): string[] => [...Object.values(managed?.secrets ?? options.secrets ?? {}), token, ...runStoreSecretValues(serveStore.secrets)];
  const failedRevisionNote = (logs: string): string => {
    if (logs.trim() === "") return "";
    const values = failedRevisionValues();
    const masked = maskRevisionOutput(logs, values);
    const last = lastLogLine(masked), kept = keepRevisionLog(project.root, name, revision, masked, values);
    return (last === undefined ? "" : ` Its last log line: "${last}".`) + (kept ? ` See omega deploy logs --local-docker --name ${name} --revision ${revision}.` : "");
  };
  /**
   * A front cutover that failed after activation and before its commit (health, entries, the first front's start, the retarget or
   * its mark) goes back to the previous revision: the front is put back first (a retarget that may have landed is overwritten for
   * the old revision one generation above the new target), then the candidate is stopped and proven dead, and only then does
   * reconcile return authority to the previous boot (compensation), whose plan and settled front release the reservation in one
   * write. Any step that cannot be proven keeps the reservation and reports the cutover as needing reconciliation. A first front
   * past the old container's stop is the exception (below). Returns the error to throw; sets `settled`.
   */
  const abortFrontCutover = async (cause: unknown, expectedGeneration: number): Promise<LocalDeployError> => {
    const why = (cause instanceof Error ? cause.message : String(cause)).replace(/\.$/, "");
    const retained = (detail: string) => (settled = new LocalDeployError(`Revision ${revision} of ${name} did not take over (${why}); the cutover needs reconciliation: ${detail}.`));
    // A first front past the old container's stop cannot go back: the old boot is stopped (its control endpoint with it), so it
    // can neither report nor compensate, and the active, healthy candidate is the only boot that can serve. Leave it running with
    // the reservation; the next deploy's reconcile finds it active and finishes the front (start, aim, commit) from the record.
    // A first front created before the hand-off and never started holds no port: it is removed, so nothing names it.
    if (!portHandedOff && firstFrontId !== undefined) { await docker(["rm", "--force", firstFrontId]).catch(() => undefined); firstFrontId = undefined; }
    if (portHandedOff) {
      // A managed change (env set or unset, scale, rollback) goes back to the revision it changed: restore it, never an outage.
      if (back !== undefined || reuse !== undefined) { const restored = await restoreHandedOff(why, expectedGeneration); if (restored !== undefined) return restored; }
      // Plain about the outage, and names the finisher: the next deploy of this project reconciles the reservation first.
      settled = new LocalDeployError(`Revision ${revision} of ${name} is active, but port ${port} is not serving: the deployment's front ` +
        `did not confirm revision ${revision} as its target, and revision ${previous} has stopped. Finish the cutover with: ` +
        `${finishCutoverCommand(prefix, name)} (run it in this project; it completes the front, then deploys).`);
      return settled;
    }
    // The same holds whenever the previous boot is not running (it died during the cutover): it cannot take authority back, so the
    // candidate, the reservation and the front are kept as they are, and the next deploy finishes. Checked before anything moves.
    if (!await containerRunning(docker, previousManaged!.containerId).catch(() => true)) {
      settled = new LocalDeployError(`Revision ${revision} of ${name} is active, but port ${port} is not serving: revision ${previous} ` +
        `is not running and the front was not confirmed on revision ${revision} (${why}). It was left running; finish the cutover with: ` +
        `${finishCutoverCommand(prefix, name)} (run it in this project; it completes the front, then deploys).`);
      return settled;
    }
    try {
      if (retargetAttempted && liveFrontId !== undefined) {
        await aimFront(docker, liveFrontId, prefix, name, frontTarget!.toGeneration + 1, previous!)
          .catch(() => { throw retained(`the front could not be aimed back at revision ${previous}`); });
      }
      await docker(["stop", candidateId!]);
      if (!await provenDeadContainer(docker, candidateId!)) return retained(`revision ${revision}'s container ${candidateId} could not be proven stopped`);
      const logged = await docker(["logs", "--tail", "40", candidateId!]).catch(() => undefined);
      const note = logged === undefined ? "" : failedRevisionNote(`${logged.stdout}${logged.stderr}`);
      const outcome = await reconcilePendingCutover(project.root, name, expectedGeneration, "", candidateId, {
        candidate: (action, ack) => revisionControlExec(docker, candidateId!, controlPort, controlCredential(project.root, name, ack.runtime.revision), ack.runtime, action, ack),
        compensate: (ack, candidate) => revisionCompensateExec(docker, previousManaged!.containerId, controlPort,
          controlCredential(project.root, name, ack.runtime.revision), ack, candidate),
        previousState: previousBootState(docker, project.root, name, previousManaged!.containerId, controlPort),
        retire: (id) => removeContainerById(docker, id),
        ...frontObserver()
      });
      if (outcome.phase !== "restored") return retained(`revision ${previous} could not be given authority back`);
      await settleRestored(outcome);
      const removed = outcome.candidateRemoved === true || controlField(await docker(["rm", "--force", outcome.cleanupCandidateId]), "code") === 0;
      if (removed) removeRetiredControlCredential(project.root, name, revision);
      settled = new LocalDeployError(`Revision ${revision} of ${name} did not take over (${why}). Revision ${previous} still serves at admission generation ` +
        `${outcome.receipt.committedAdmissionGeneration}. ` + (removed ? "Its candidate container was removed."
          : `Its stopped candidate container could not be removed; run: docker rm --force ${outcome.cleanupCandidateId}`) + note);
      return settled;
    } catch (error) {
      return settled ?? retained(error instanceof Error ? error.message : String(error));
    }
  };
  /**
   * A managed change's first front past the hand-off: the front is removed (it frees the user's port), the candidate is stopped
   * and proven dead, the reservation is released at the generation the candidate committed, and the previous revision comes back
   * as a second bootstrap on its own port (restorePreviousBoot). Undefined (the outage line) when the candidate's death is unproven.
   */
  const restoreHandedOff = async (why: string, expectedGeneration: number): Promise<LocalDeployError | undefined> => {
    try {
      if (firstFrontId !== undefined) await dockerOk(docker, ["rm", "--force", firstFrontId]);
      await docker(["stop", candidateId!]);
      if (!await provenDeadContainer(docker, candidateId!)) return undefined;
      const logged = await docker(["logs", "--tail", "40", candidateId!]).catch(() => undefined);
      const note = logged === undefined ? "" : failedRevisionNote(`${logged.stdout}${logged.stderr}`);
      const committed = liveManaged!.receipt.committedAdmissionGeneration;
      releaseHandedOffCutover(project.root, name, expectedGeneration, cutoverRequest!, candidateId!, committed);
      if (controlField(await docker(["rm", "--force", candidateId!]), "code") === 0) removeRetiredControlCredential(project.root, name, revision);
      const progress = { generation: expectedGeneration + 1 };
      const head = `Revision ${revision} of ${name} did not take over (${why}); the deployment's front was removed.`;
      try {
        await restorePreviousBoot(docker, project.root, name, previousManaged!.containerId, owner, token, committed, releaseMs, options.healthTimeoutMs ?? 60_000, progress);
        return (settled = new LocalDeployError(`${head} Revision ${previous} is serving again.${note}`));
      } catch {
        writeLocalRecord(project.root, { ...readLocalRecord(project.root, name)!, current: null }, progress.generation);
        return (settled = new LocalDeployError(`${head} Revision ${previous} could not be restarted. No revision is running; deploy again once the port is free.${note}`));
      }
    } catch { return undefined; }
  };
  try {
    if (adoption) { await runStoreCopy(docker, names.volume, image, "save"); storeCopied = true; }
    if (parked !== undefined) await dockerOk(docker, ["rename", previousId!, parked]);
    const credential = managed === undefined ? undefined : mintRevisionControlCredential();
    if (credential !== undefined) writeControlCredential(project.root, name, revision, credential);
    const childEnv: Record<string, string> = { ...(managed?.secrets ?? options.secrets ?? {}), ...serveStore.secrets, ...carriedPlatformEnv(options, same), [SERVE_TOKEN_ENV]: serveTokenDigest(token) };
    delete childEnv[REVISION_CONTROL_DIGEST_ENV];
    if (credential !== undefined) childEnv[REVISION_CONTROL_DIGEST_ENV] = revisionControlDigest(credential);
    // Behind a front the candidate joins the deployment network, where the front reaches it by its container name.
    const network = bridgeFrontNetwork ?? (frontMode ? await ensureFrontNetwork(docker, prefix, name, owner) : undefined);
    // The front's state volume, checked (and for a first front emptied) before any candidate starts, so a foreign one refuses early.
    if (frontMode && behindFront === undefined) await removeIdleFirstFront(docker, prefix, name); // an interrupted deploy's unstarted front
    if (frontMode) await ensureFrontStateVolume(docker, prefix, name, owner, behindFront === undefined);
    // A front that is not running (stopped, or its container gone) is started again before the candidate runs, let alone activates:
    // it serves the live revision through the cutover, from its stored target or, for a new container, from a fresh aim at it.
    if (frontMode && behindFront !== undefined && !await containerRunning(docker, behindFront.containerId)) {
      const liveImage = record!.revisions.find((item) => item.revision === previous)?.image ?? image;
      const restarted = await startFrontContainer(docker, { prefix, name, owner, image: liveImage, port, existingId: behindFront.containerId,
        publish: (attempt, cleanup) => whilePortHeld(docker, port, releaseMs, attempt, cleanup) });
      liveFrontId = restarted;
      try { await aimFront(docker, restarted, prefix, name, behindFront.generation, previous!); }
      catch (error) { if (await frontHolds(docker, restarted, prefix, name, behindFront.generation, previous!) === undefined) throw error; }
    }
    // One deployment network serves both: the front reaches the candidate by name there, and serve reaches its Postgres run store.
    const runNetwork = network ?? serveNetwork;
    // A parallel candidate runs with `--restart no` until its cutover commits: a crash then leaves an exited container
    // (provable death of the captured process), never a Docker restart of the same id as an unrelated new incarnation.
    const args = runArgs({ container, image, port: servePort, volume: names.volume, prefix, name, revision, environment: environmentIdentity?.environment, stopped: record?.stopped ?? null, studio, publicOrigin: url,
      ...(runNetwork === undefined ? {} : { network: runNetwork }),
      env: { ...(managed?.env ?? options.env ?? {}), ...(managed === undefined || codeDigest === undefined ? {} : { [REVISION_DIGEST_ENV]: codeDigest }) },
      secrets: [...Object.keys(managed?.secrets ?? options.secrets ?? {}), ...Object.keys(serveStore.secrets),
        ...(credential === undefined ? [] : [REVISION_CONTROL_DIGEST_ENV]), ...Object.keys(carriedPlatformEnv(options, same))], ...(parallel ? { restart: "no" as const } : {}),
      ...(drainTimeoutS === undefined ? {} : { stopTimeoutS: drainTimeoutS }), ...(resources?.memory === undefined ? {} : { memory: resources.memory }),
      ...(resources?.cpus === undefined ? {} : { cpus: resources.cpus }) });
    // Without a drain timeout the ordinary container keeps the image's own CMD (omega serve, CONTAINER_GRACE_MS).
    const serve = projectServeCommand(studio, drainTimeoutS === undefined ? undefined : serveGraceMsFor(drainTimeoutS));
    // A rollback states its serve command too, so the deployment's Studio setting is what runs, not the one n was built with.
    if (managed === undefined && (drainTimeoutS !== undefined || back !== undefined)) args.push(...serve);
    if (managed !== undefined) args.push(...serve, "--revision-mode", parallel ? "candidate" : "bootstrap",
      "--revision-control-port", String(REVISION_CONTROL_PORT_IN_CONTAINER),
      "--revision-admission-generation", String(managed.expectedAdmissionGeneration));
    args.splice(1, 0, "--label", `${LABELS.owner}=${owner}`);
    if (managed !== undefined && !parallel) {
      reservePendingBootstrap(project.root, { ...nextRecord(), current: previous,
        ...(previousManaged === undefined ? {} : { managed: previousManaged }),
        revisions: inPlace ? record!.revisions : [...(record?.revisions ?? []), { ...entry, status: "failed" }] }, generation,
      { revision, expectedAdmissionGeneration: managed.expectedAdmissionGeneration, controlPort });
      generation += 1; bootstrapReserved = true;
    }
    removeRevisionLog(project.root, name, revision);
    options.onPhase?.("starting");
    // The container gets the token's digest, never the token: nothing in it, the project's code included, can read it.
    const run = await whilePortHeld(docker, servePort, releaseMs,
      () => docker(args, { env: childEnv }), () => docker(["rm", "--force", container]));
    const started = (await dockerOk(async () => run, args)).trim();
    created = true;
    // docker run prints the created container's immutable id; that, not the reusable name, identifies it.
    runId = /^[0-9a-f]{64}$/.test(started) ? started : undefined;
    candidateId = runId ?? await readContainerId(docker, container);
    if (managed !== undefined && candidateId === undefined) throw new LocalDeployError("Managed deployment requires a captured container ID.");
    if (bootstrapReserved) {
      const held = readLocalRecord(project.root, name)!;
      reservePendingBootstrap(project.root, held, generation, { ...held.pendingBootstrap!, candidateContainerId: candidateId! });
      generation += 1;
    }
    if (parallel) {
      let ready;
      try {
        ready = await waitForControl(
          () => revisionControlExec(docker, candidateId!, controlPort, controlCredential(project.root, name, revision), { deploymentId: name, revision }),
          options.healthTimeoutMs ?? 120_000,
          () => checkCandidateStartupAlive(docker, candidateId!, revision, resources)
        );
      } catch (error) {
        if (error instanceof RevisionControlError) {
          throw new LocalDeployError(startupNotReadyMessage(revision, options.healthTimeoutMs ?? 120_000, resources));
        }
        throw error;
      }
      if (ready.phase !== "prepared") throw new LocalDeployError(startupNotReadyMessage(revision, options.healthTimeoutMs ?? 120_000, resources));
      const activationCredential = controlCredential(project.root, name, revision);
      const request = { operationId: randomUUID(), runtime: ready.runtime, expectedAdmissionGeneration: managed!.expectedAdmissionGeneration };
      cutoverRequest = request;
      // Keep the built revision's metadata for crash recovery without publishing it as current.
      writeCandidatePlaceholder(project.root, { ...record!, revisions: inPlace ? record!.revisions : [...record!.revisions, { ...entry, status: "failed" }] }, generation, revision);
      generation += 1; placeholderUnreserved = !inPlace;
      // Behind a front the reservation carries the front target it will write, before the front is touched.
      reservePendingCutover(project.root, name, generation, request, candidateId!, controlUrl, servePort, frontTarget);
      placeholderUnreserved = false;
      activationSent = true; // From here on, a transport failure is not permission to delete either boot.
      let receipt;
      const ticketsRetryTimeoutMs = options.healthTimeoutMs !== undefined && Number.isFinite(options.healthTimeoutMs) ? Math.max(0, options.healthTimeoutMs) : 4_000;
      const ticketsRetryDeadline = Date.now() + ticketsRetryTimeoutMs;
      let ticketsRetryDelayMs = 25;
      let barrierClosed = false;
      let barrierCloseAttempted = false;
      let activationCommitted = false;
      const releaseBarrierIfHeld = async () => {
        if (!barrierCloseAttempted || previous === null || previousManaged === undefined) return;
        barrierCloseAttempted = false;
        barrierClosed = false;
        const cred = controlCredential(project.root, name, previous);
        const releaseReq = { deploymentId: name, switchId: request.operationId };
        // On a committed cutover the CAS already released the barrier atomically; on failure/abort/timeout, retry up to 3 times.
        const maxAttempts = activationCommitted ? 1 : 3;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const released = await revisionReleaseBarrierExec(docker, previousManaged.containerId, controlPort, cred, releaseReq).catch(() => false);
          if (released) return;
          if (attempt + 1 < maxAttempts) await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
        }
      };
      try {
        try {
          for (;;) {
            try {
              receipt = await revisionControlExec(docker, candidateId!, controlPort, activationCredential, request.runtime, "activate", request);
              if (receipt.phase !== "active") throw new RevisionControlError("unknown");
              activationCommitted = true;
              break;
            } catch (attemptError) {
              const remainingMs = ticketsRetryDeadline - Date.now();
              if (attemptError instanceof RevisionControlError &&
                attemptError.refusal === "Revision admission refused: tickets" &&
                !options.signal?.aborted && remainingMs > 0) {
                if (!barrierClosed && previous !== null && previousManaged !== undefined) {
                  // Mark before sending so a client timeout after a server-side close still triggers release in finally.
                  barrierCloseAttempted = true;
                  barrierClosed = await revisionCloseBarrierExec(docker, previousManaged.containerId, controlPort,
                    controlCredential(project.root, name, previous), {
                      deploymentId: name,
                      switchId: request.operationId,
                      expectedGeneration: managed!.expectedAdmissionGeneration,
                      oldRuntime: previousManaged.receipt.runtime
                    }).catch(() => false);
                }
                await waitRetryDelay(Math.min(ticketsRetryDelayMs, remainingMs), options.signal);
                if (options.signal?.aborted) throw attemptError;
                ticketsRetryDelayMs = Math.min(150, ticketsRetryDelayMs + 25);
                continue;
              }
              throw attemptError;
            }
          }
        } finally {
          // Always release the barrier on exit (on success, the CAS already released it atomically; on abort/timeout, traffic resumes immediately).
          await releaseBarrierIfHeld();
        }
      } catch (error) {
        if (error instanceof RevisionControlError && error.refusal !== undefined) activationRefusal = error.refusal;
        if (!(error instanceof RevisionControlError) || error.outcome !== "unknown") throw error;
        let dead = await provenDeadContainer(docker, candidateId!) ? candidateId : undefined;
        // A definite 409 activation refusal (fixed ADMISSION_REFUSAL cause) proves the candidate did not commit the CAS.
        // Stop and prove it dead before reconciling whenever the previous boot is still active, so a refused candidate
        // never wedges the deployment in pendingCutover or leaks an orphaned container (C1273).
        if (dead === undefined && activationRefusal !== undefined) {
          const prevReply = await previousBootState(docker, project.root, name, previousManaged!.containerId, controlPort)(previousManaged!.receipt).catch(() => undefined);
          if (controlField(prevReply, "phase") === "active") {
            await docker(["stop", candidateId!]);
            if (await provenDeadContainer(docker, candidateId!)) dead = candidateId;
          }
        }
        const outcome = await reconcilePendingCutover(project.root, name, generation + 1, "", dead, {
          candidate: (action, ack) => revisionControlExec(docker, candidateId!, controlPort,
            controlCredential(project.root, name, ack.runtime.revision), ack.runtime, action, ack),
          compensate: (ack, candidate) => revisionCompensateExec(docker, previousManaged!.containerId, controlPort,
            controlCredential(project.root, name, ack.runtime.revision), ack, candidate),
          previousState: previousBootState(docker, project.root, name, previousManaged!.containerId, controlPort),
          retire: async (id) => (candidateRetired = await removeContainerById(docker, id)),
          ...frontObserver()
        });
        if (outcome.phase === "restored") {
          // Under a front the plan runs, and its settled front releases the reservation, before anything is reported settled.
          await settleRestored(outcome).catch((failure: unknown) => {
            settled = new LocalDeployError(`Managed cutover needs reconciliation; revision ${previous} holds authority again but its front could not be settled (${(failure instanceof Error ? failure.message : String(failure)).replace(/\.$/, "")}).`);
            throw settled;
          });
          // Settled, not unknown: the reservation is released and the previous revision holds authority again.
          const removed = outcome.candidateRemoved === true || controlField(await docker(["rm", "--force", outcome.cleanupCandidateId]), "code") === 0;
          if (removed) removeRetiredControlCredential(project.root, name, revision);
          settled = new LocalDeployError(`Revision ${revision} did not activate; revision ${previous} still serves at admission generation ` +
            `${outcome.receipt.committedAdmissionGeneration}. ` + (removed ? "Its candidate container was removed."
              : `Its dead candidate container could not be removed; run: docker rm --force ${outcome.cleanupCandidateId}`) + refusedBecause());
          throw settled;
        }
        if (outcome.phase !== "active" && candidateRetired) {
          // The dead candidate is gone but its reservation could not be released: do not claim it was retained.
          settled = new LocalDeployError("Managed cutover needs reconciliation; the dead candidate container was removed and its reservation was retained.");
        }
        if (outcome.phase !== "active") throw new RevisionControlError("unknown");
        receipt = outcome.receipt;
      }
      liveManaged = { containerId: candidateId!, controlUrl, receipt };
    }
    if (managed !== undefined && !parallel) liveManaged = { containerId: candidateId!, controlUrl,
      receipt: await waitForControl(
        () => readBootstrapReceipt(docker, candidateId!, controlPort, controlCredential(project.root, name, revision),
          { deploymentId: name, revision }, managed!.expectedAdmissionGeneration),
        options.healthTimeoutMs ?? 120_000,
        () => checkCandidateStartupAlive(docker, candidateId!, revision, resources)
      ) };
    let cutoverGeneration = generation + 1;
    try {
      // Behind a front the candidate answers on a loopback port of its own until the front moves to it: say so, not its number.
      log(servePort === port ? `Started ${container}; waiting for ${base}/health to report revision ${revision}`
        : `Started ${container}; checking revision ${revision} on a private port before it takes traffic`);
      options.onPhase?.("health");
      await waitForHealth(base, { revision, timeoutMs: options.healthTimeoutMs ?? 120_000, alive: () => containerAliveFirstTime(docker, container) }).catch(async (error: unknown) => {
        if (isTerminalHealthWaitError(error)) {
          await assertEntriesLoaded(ownRead(), token);
        }
        throw error;
      });
      // /health is 200 once any one entry can run: every entry must have loaded, or the revision is not live.
      // Verify every entry BEFORE moving the front proxy so a partially loaded revision never receives live traffic.
      await assertEntriesLoaded(ownRead(), token);
      if (parallel) await entriesOf(ownRead(), token, true);
      if (frontTarget !== undefined) {
        let frontId = liveFrontId;
        if (frontId === undefined) {
          // First front (generation 0 to 1). The old container publishes the user's port, so it is stopped (it drains for its
          // window) before the front can take the port. The front is made ready first (prepareFirstFront): its state volume holds
          // this target and its container is created, so after the stop only `docker start` runs before it serves. The gap:
          //  1. DRAIN: `docker stop --time <drain timeout>` sends SIGTERM; the old revision keeps its listener but, while it drains,
          //     answers 503 to /health and to every request that would start a run, and still answers other requests
          //     (serve/front-server.ts:549-553 `options.draining() && (dispatch || startsRun(...))` -> 503 server_closing;
          //     serve/agent-server.ts:148). It exits once in-flight runs finish, at most at the drain timeout (30 s default,
          //     up to 3600 s with --drain-timeout), when Docker kills it.
          //  2. REFUSED: from that exit, which releases the port, until the front's `docker start` publishes it, a connection to
          //     the port is refused (never misrouted): Docker's start of a created container, retried while Docker reports the
          //     port held for at most `portReleaseMs` (30 s default). Without a confirmed seed the front starts empty and the
          //     target write follows (aimFirstFront: up to 3 attempts, 18 s); if all three fail the port stays refused until
          //     the finishing deploy (abortFrontCutover's line). It happens once per deployment; later cutovers have no gap.
          // The front image is resolved to its Id once; that Id starts both the seed run and the front, wherever the front is made.
          const frontImage = await resolveImageId(docker, image);
          const ready = await prepareFirstFront(docker, { prefix, name, owner, image: frontImage, port, generation: frontTarget.toGeneration, revision })
            .catch(() => ({ seeded: false, frontId: undefined }));
          firstFrontId = ready.frontId;
          log(`Stopping revision ${previous} (it drains: in-flight runs get ${previousStopS} s); its port ${port} moves to ${names.front}, a small proxy that keeps the URL while revisions change`);
          // From the hand-off the candidate, which already won the CAS, is the only boot that can serve: it gets crash restarts now,
          // not at the commit. Docker restarts it as a new incarnation that self-activates (its revision holds the admission row),
          // and reconcile accepts that restart receipt (revision-cutover.ts candidateRestart), so a reboot or a crash in this window
          // still leaves a boot the next deploy can finish with.
          await adoptCommittedRestartPolicy(docker, candidateId!, revision, log, "taking over");
          portHandedOff = true; // from here a failure keeps the candidate and the reservation (abortFrontCutover)
          await docker(["stop", "--time", String(previousStopS), previousManaged!.containerId]);
          frontId = firstFrontId = await startFrontContainer(docker, { prefix, name, owner, image: frontImage, port, ...(ready.frontId === undefined ? {} : { existingId: ready.frontId }),
            publish: (attempt, cleanup) => whilePortHeld(docker, port, releaseMs, attempt, cleanup) });
          firstSeeded = ready.seeded;
        }
        // The new target is written only after the candidate's admission CAS (its receipt) and its health and entries; then the
        // reservation records it as written. The old revision serves through the front until this write.
        retargetAttempted = true;
        // A first front is retried (nothing serves the port until it lands); a later one stays strict, and a failure goes back.
        // A first front that started from its seeded volume is read back instead: it already serves this target.
        if (behindFront === undefined) {
          if (!firstSeeded || await frontHolds(docker, frontId, prefix, name, frontTarget.toGeneration, revision) === undefined) await aimFirstFront(docker, frontId, prefix, name, frontTarget.toGeneration, revision);
        } else await aimFront(docker, frontId, prefix, name, frontTarget.toGeneration, revision);
        markFrontRetargeted(project.root, name, cutoverGeneration, cutoverRequest!);
        cutoverGeneration += 1;
        frontRecord = { containerId: frontId, network: names.network, generation: frontTarget.toGeneration, targetRevision: revision };
      } else if (bridgeBehindFront && liveFrontId !== undefined) {
        const nextFrontGeneration = behindFront!.generation + 1;
        bridgeRetargetAttempted = true;
        await aimFront(docker, liveFrontId, prefix, name, nextFrontGeneration, revision);
        frontRecord = { containerId: liveFrontId, network: names.network, generation: nextFrontGeneration, targetRevision: revision };
      }
    } catch (error) {
      if (bridgeBehindFront && bridgeRetargetAttempted && liveFrontId !== undefined && previous !== null) {
        const rollbackFrontGeneration = behindFront!.generation + 2;
        const restoredFront = await aimFront(docker, liveFrontId, prefix, name, rollbackFrontGeneration, previous).then(() => true, () => false);
        if (restoredFront) frontRecord = { containerId: liveFrontId, network: names.network, generation: rollbackFrontGeneration, targetRevision: previous };
      }
      if (frontTarget === undefined || !activationSent || settled !== undefined) throw error;
      throw await abortFrontCutover(error, cutoverGeneration);
    }
    // A receipt alone is not serving readiness: retain the reservation until both checks pass.
    // Persist authority before retiring the captured old identity; no stale post-cleanup write.
    if (parallel) {
      commitPendingCutover(project.root, markRemovedRevisionImages(nextRecord(), removedImages), cutoverGeneration, liveManaged!.receipt);
      await adoptCommittedRestartPolicy(docker, candidateId!, revision, log);
    } else if (bootstrapReserved) consumePendingBootstrap(project.root, name, generation, liveManaged!.receipt, undefined, false, undefined, removedImages, frontRecord);
    else writeLocalRecord(project.root, markRemovedRevisionImages(nextRecord(), removedImages), generation);
    if (storeCopied) await runStoreCopy(docker, names.volume, image, "discard").catch((error: unknown) => log(`Warning: revision ${revision} is live; the copy of the old store could not be removed (${(error instanceof Error ? error.message : String(error)).replace(/\.$/, "")}). Remove ${RUN_STORE_COPY_DIR} from the run-store volume ${names.volume}.`));
  } catch (error) {
    // The deployment, both revisions, the containers kept, and the one deploy that reconciles the cutover before anything else.
    if (activationSent) throw settled ?? new LocalDeployError(`Managed cutover needs reconciliation; captured containers were retained. ${name}: revision ${revision} ` +
      `(container ${candidateId}) did not take over from revision ${previous} (container ${previousManaged?.containerId ?? "unknown"}), and both were kept.${refusedBecause()} ` +
      `Settle it with: ${finishCutoverCommand(prefix, name)} (run it in this project; it reconciles the cutover first, then deploys).`);
    // Once reserved, neither a missing receipt nor failed health authorizes destructive rollback.
    if (bootstrapReserved && !created) {
      // The run never produced a container, so no bootstrap could have committed: clear the unbound reservation, then roll back as before.
      consumePendingBootstrap(project.root, name, generation, undefined, undefined, true);
      generation += 1; bootstrapReserved = false;
    }
    if (bootstrapReserved && created && candidateId !== undefined && !parallel && managed !== undefined && ((previousId !== undefined && previousContainer !== undefined) || liveGone || (previous === null && liveManaged !== undefined))) {
      // A same-port managed candidate that came up and then failed: stop it by id and prove it dead before the restore below. A first
      // deploy (no revision before it) whose receipt was read has a known outcome and nothing to restore: the same proof releases its
      // reservation, so the failure below is reported with its cause (a load failure names its entry) instead of "outcome unknown",
      // and the next deploy is not held. A first boot whose receipt was never read keeps its reservation, as before.
      try {
        await docker(["stop", candidateId]);
        if (await provenDeadContainer(docker, candidateId)) {
          // Its receipt, when read, committed a generation on the volume: the record keeps it although the boot failed later.
          consumePendingBootstrap(project.root, name, generation, undefined, candidateId, false, liveManaged?.receipt.committedAdmissionGeneration);
          generation += 1; bootstrapReserved = false;
        }
      } catch { /* death or the reservation is unproven: the unknown outcome below keeps both */ }
    }
    if (bootstrapReserved) throw new LocalDeployError("Bootstrap outcome unknown; container retained for reconciliation.");
    const output = created ? await docker(["logs", "--tail", "40", candidateId ?? container]) : { stdout: "", stderr: "" };
    if (runId !== undefined) {
      if (controlField(await docker(["rm", "--force", runId]), "code") === 0) removeRetiredControlCredential(project.root, name, revision);
    } else if (created) {
      // No id from docker run: the name is ours unless it now resolves to another container (unchanged from the
      // pre-managed path), in which case remove the captured candidate instead.
      const holder = await readContainerId(docker, container);
      const target = candidateId !== undefined && holder !== undefined && holder !== candidateId ? candidateId : container;
      const removed = await docker(["rm", "--force", target]);
      if (candidateId !== undefined && controlField(removed, "code") === 0) removeRetiredControlCredential(project.root, name, revision);
    }
    if (parked !== undefined) await docker(["rename", previousId!, previousContainer!]); // the candidate is gone: the name is free
    // Image tags and cached layers can belong to concurrent builds; leave them for later cleanup.
    // A stale loser cleans its candidate, but must not restart old work or overwrite the winner.
    if (localRecordGeneration(readLocalRecord(project.root, name)) !== generation) {
      throw new LocalDeployError("Stale deployment generation; a later deployment superseded this attempt.");
    }
    // A failed replacement does not change the restored container's port mapping or Studio setting.
    const rollbackBase = record ?? { name, prefix, port, volume: names.volume, studio, ...runStoreFields, ...environmentIdentity };
    let restored = "";
    let running = managed !== undefined && previousId === undefined ? null : previous;
    let rollbackManaged = previousManaged;
    if (!parallel && previousContainer !== undefined && controlField(record, "stopped") != null) {
      running = null;
      restored = " Deployment remains stopped; replace it with a start-stopped container instead of restarting the old environment.";
    } else if (parallel) {
      // The previous revision's own port: behind a front, record.port is the front's.
      restored = await waitForHealth(`http://127.0.0.1:${revisionServePort(record!, previous)}`, { revision: previous!, timeoutMs: 60_000 })
        .then(() => ` Revision ${previous} is serving again.`, () => ` Revision ${previous} remains running but is not healthy yet.`);
    } else if (liveGone) {
      // Its container was missing before this deploy began: there is no earlier revision to start again.
      running = null;
      restored = ` Revision ${previous}'s container is missing, so no revision is running; deploy again once the cause is fixed.`;
    } else if (managed !== undefined && previousManaged !== undefined && previousContainer !== undefined && record !== undefined && previousId !== undefined) {
      const progress = { generation };
      try {
        if (error instanceof PortHeld && error.port === rollbackBase.port) throw error;
        rollbackManaged = await restorePreviousBoot(docker, project.root, name, previousId, owner, token,
          liveManaged?.receipt.committedAdmissionGeneration ?? managed.expectedAdmissionGeneration, releaseMs, options.healthTimeoutMs ?? 60_000, progress);
        restored = ` Revision ${previous} is serving again.`;
      } catch { running = null; restored = ` Revision ${previous} could not be restarted. No revision is running; deploy again once the port is free.`; }
      generation = progress.generation;
    } else if (previousContainer !== undefined && (managed === undefined || previousManaged === undefined)) {
      // Also a managed adoption of a never-managed deployment: its old revision has no managed boot to restore, so it restarts as it
      // was, on its own store: the copy taken before the bootstrap goes back first. Without it, the old revision is not started.
      const storeBack = !storeCopied || await runStoreCopy(docker, names.volume, image, "restore").then(() => true, () => false);
      if (storeBack) log(`Revision ${revision} did not come up; starting revision ${previous} again`);
      // The old revision's port still held past the bound is not retried: Docker can start the old container yet leave
      // it unreachable. A held candidate port on a parallel cutover leaves the old revision serving on its own port.
      const start = !storeBack ? undefined : error instanceof PortHeld && error.port === rollbackBase.port ? error
        : await whilePortHeld(docker, rollbackBase.port, releaseMs, () => docker(["start", previousContainer]), async () => undefined)
          .catch((held: unknown) => held as PortHeld);
      if (start === undefined) {
        running = null;
        restored = ` Revision ${previous} was not restarted: the copy of its store could not be put back, and it must not run on the store revision ${revision} migrated.` +
          ` The copy is kept in the run-store volume ${names.volume} (${RUN_STORE_COPY_DIR}).`;
      } else if (!(start instanceof PortHeld) && start.code === 0) {
        restored = await waitForHealth(`http://127.0.0.1:${rollbackBase.port}`, { revision: previous!, timeoutMs: 60_000 })
          .then(() => ` Revision ${previous} is serving again.`, () => ` Revision ${previous} was started again but is not healthy yet.`);
        // A managed boot started again self-activates `restart-<incarnation>` at the next generation: the record follows that receipt,
        // or a later deploy would start below the volume. Unread, the next bootstrap reads the run store's own generation instead.
        if (previousManaged !== undefined && previous != null && previousId !== undefined) {
          try {
            rollbackManaged = { containerId: previousId, controlUrl: previousManaged.controlUrl, receipt: await waitForControl(() => readActiveStateForRefresh(docker, previousId,
              REVISION_CONTROL_PORT_IN_CONTAINER, controlCredential(project.root, name, previous), { deploymentId: name, revision: previous,
                minAdmissionGeneration: previousManaged!.receipt.committedAdmissionGeneration + 1 }), 10_000) };
          } catch { log(`Warning: revision ${previous} was started again, but its new admission receipt could not be read; the next deploy reads the run store's own generation.`); }
        }
      } else {
        // Never silent: the record says no revision is live, and the URL stays.
        running = null;
        restored = ` Revision ${previous} could not be restarted (${start instanceof PortHeld ? start.message : "docker start failed"}) No revision is running; deploy again once the port is free.`;
      }
    }
    // A failed rollback records its new revision as failed and leaves revision n as it was: it served before, and still can.
    // A placeholder whose cutover was not reserved is reported failed by this write (no reservation settles it).
    const failedRecord = { ...recordWith(record, rollbackBase, inPlace ? back : signedUnlessDerivedUnproven({ ...entry, status: "failed" }, recordRelease(record)?.command), running),
      ...(rollbackManaged === undefined ? {} : { managed: rollbackManaged }),
      ...(frontRecord === undefined ? {} : { front: frontRecord }) };
    if (placeholderUnreserved) writeCandidateFailure(project.root, failedRecord, generation, revision);
    else writeLocalRecord(project.root, failedRecord, generation);
    const raw = `${output.stdout}${output.stderr}`;
    const why = error instanceof Error ? error.message : String(error), note = failedRevisionNote(raw);
    // The error's container output (the CLI prints it as "Container output:") is masked as the kept log is, never raw.
    const logs = maskRevisionOutput(raw, failedRevisionValues());
    if (error instanceof EntriesNotLoaded || error instanceof PortHeld) {
      throw new LocalDeployError(`Revision ${revision} of ${name} did not start: ${why} Revision ${revision} was removed.${restored}${note}`, logs);
    }
    throw new LocalDeployError(`Revision ${revision} of ${name} did not become healthy: ${why}${restored}${note}`, logs);
  }
  const previousRef = previousId ?? previousContainer;
  if (parallel) {
    // The cutover committed: a failed removal leaves the marker, and the next deploy removes the boot before it builds.
    await reclaimRetiredBoot(docker, project.root, name, log, portHandedOff ? previousManaged?.containerId : undefined).catch((error: unknown) =>
      log(`Warning: revision ${revision} is live. ${error instanceof Error ? error.message : String(error)} The next deploy removes the retired boot before it builds.`));
  } else if (previousRef !== undefined) {
    const removed = await docker(["rm", "--force", previousRef]);
    if (previousManaged !== undefined && previous !== null && controlField(removed, "code") === 0) removeRetiredControlCredential(project.root, name, previous);
  }
  // Reuses do not prune image history.
  if (back !== undefined || reuse !== undefined) return { name, revision, previousRevision: previous, url, port, container, image, volume: names.volume, tokenFile,
    studioUrl: studio ? `${url}/` : null, entries: await entriesOf(ownRead(), token), ...(ran === undefined ? {} : { release: ran }),
    limits: limitsOf(resources), ...(limitChanges.length === 0 ? {} : { limitChanges }), ...(rollbackTarget === undefined ? {} : { rollbackTarget }), ...dropped } satisfies LocalRollback as unknown as LocalDeployment; // rollbackLocalDocker returns only these.
  // Only this deployment's own revision images: a name a damaged record gives for anything else is never removed.
  for (const other of history?.skipped ?? []) {
    log(`Warning: Skipped removing image ${other}: it is not one of ${name}'s revision images (the local record may be damaged).`);
  }
  for (const old of history?.remove ?? []) await docker(["image", "rm", "--force", old]);
  await removeUnusedDependencyImages(docker, [dependencies?.image, record?.revisions.find((item) => item.revision === previous)?.dependencies?.image], prefix, name);
  await pruneUntaggedImages(docker, prefix, name);
  if (history !== undefined && history.removed.size > 0) {
    log(`${revisionList(history.removed)} cannot be rolled back to (${history.removed.size === 1 ? "its image was" : "their images were"} removed; ` +
      `the ${keepImages} most recent distinct images are kept)`);
  }
  return {
    name, revision, previousRevision: previous, url, port, container, image, volume: names.volume, tokenFile,
    // No token in the link: printed or returned, a link ends up in scrollback, CI logs and JSON consumers.
    studioUrl: studio ? `${url}/` : null, runtimeImage, runtimeBuilt,
    bundle: { sha256: bundle!.sha256, contentSha256: bundle!.contentSha256, excluded: bundle!.excluded, files: bundle!.files.length },
    dependencies: dependencies === null ? null
      : { image: dependencies.image, key: dependencies.key, reused: dependencies.reused, installSeconds: dependencies.installSeconds, summaries: dependencies.summaries },
    sbom: sbom!, entries: await entriesOf(ownRead(), token), ...(ran === undefined ? {} : { release: ran }), ...dropped, ...settingsResult
  };
}

/** Once its cutover committed, the candidate is the live revision and gets the usual crash restarts, by exact id.
 * A failed update does not undo the commit: authority already moved to a healthy candidate with loaded entries, and
 * reversing it would need a fenced compensation and a stop-before-start window for the old boot. Report it instead. */
async function adoptCommittedRestartPolicy(docker: DockerRunner, id: string, revision: number, log: (line: string) => void,
  stage: "live" | "taking over" = "live"): Promise<boolean> {
  let detail = "";
  try {
    const result = await docker(["update", "--restart", "unless-stopped", id]);
    if (controlField(result, "code") === 0) return true;
    detail = String(controlField(result, "stderr") ?? "");
  } catch (error) { detail = error instanceof Error ? error.message : String(error); }
  // Docker's own words, on one line and capped, so a long or multi-line daemon error cannot flood the deploy log.
  detail = detail.replace(/\s+/g, " ").trim();
  if (detail.length > ADOPT_DETAIL_MAX) detail = `${detail.slice(0, ADOPT_DETAIL_MAX - 1)}…`;
  // At a first front's hand-off the revision is active but not yet committed: it is "taking over", not "live".
  log(`Warning: revision ${revision} is ${stage}, but Docker did not set its restart policy${detail === "" ? "" : ` (${detail})`}. ` +
    `It will not restart after a crash until you run: docker update --restart unless-stopped ${id}`);
  return false;
}

const ADOPT_DETAIL_MAX = 300;

/** A candidate's health and loaded entries on its own loopback port, for the front observation; false on any failure. */
async function candidateServes(docker: DockerRunner, container: string | undefined, port: unknown, revision: number, token: string, timeoutMs?: number): Promise<boolean> {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(base, { revision, timeoutMs: Math.min(timeoutMs ?? 5_000, 5_000) });
    await entriesOf({ docker, container, port }, token, true);
    return true;
  } catch { return false; }
}

/** True when the front, read back, holds `revision`'s target at `generation` or above: a write that landed though its answer was lost. */
async function frontHolds(docker: DockerRunner, frontId: string, prefix: string, name: string, generation: number, revision: number): Promise<number | undefined> {
  const held = await readFrontTarget(docker, frontId, prefix, name).catch(() => undefined), wanted = frontTargetOf(prefix, name, revision);
  return held !== undefined && held.host === wanted.host && held.port === wanted.port && held.generation >= generation ? held.generation : undefined;
}

/** The waits between a first front's retarget attempts: three attempts in all, about 1 s and then 2 s apart. */
const FIRST_FRONT_RETARGET_BACKOFF_MS = [1_000, 2_000] as const;

/**
 * A first front's retarget, after the old container gave up the user's port: until it lands, nothing serves the port, so it is
 * tried again (at the same generation, so a retry can never overtake a later write) before the deploy reports. Each failed
 * attempt is read back first: a write that landed but whose answer was lost counts as done, and is never written twice.
 */
async function aimFirstFront(docker: DockerRunner, frontId: string, prefix: string, name: string, generation: number, revision: number): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await aimFront(docker, frontId, prefix, name, generation, revision); }
    catch (error) {
      if (await frontHolds(docker, frontId, prefix, name, generation, revision) !== undefined) return;
      const wait = FIRST_FRONT_RETARGET_BACKOFF_MS[attempt];
      if (wait === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** How a front plan's actions run against this deployment's containers (local-docker-front.ts applyFrontPlan). */
function frontSteps(docker: DockerRunner, c: {
  readonly prefix: string; readonly name: string; readonly owner: string; readonly image: string | undefined; readonly userPort: number;
  readonly releaseMs: number; readonly previousId: string; readonly candidateId: string; readonly drainS: number; readonly frontId: string | undefined;
}): FrontPlanSteps {
  return {
    startFront: async () => {
      if (c.image === undefined) throw new LocalDeployError("No revision image is recorded to run the front from.");
      return startFrontContainer(docker, { prefix: c.prefix, name: c.name, owner: c.owner, image: c.image, port: c.userPort,
        ...(c.frontId === undefined ? {} : { existingId: c.frontId }), publish: (attempt, cleanup) => whilePortHeld(docker, c.userPort, c.releaseMs, attempt, cleanup) });
    },
    // A front started again serves the target stored on its state volume, which may already be this one (a write whose
    // acknowledgement was lost before a crash): read back and accept a stored target for the same revision at or above it.
    retarget: async (frontId, generation, revision) => {
      try { await aimFront(docker, frontId, c.prefix, c.name, generation, revision); return undefined; }
      catch (error) {
        // The generation the front holds is what the settle records (applyFrontPlan), so the next cutover writes above it.
        const held = await frontHolds(docker, frontId, c.prefix, c.name, generation, revision);
        if (held === undefined) throw error;
        return held;
      }
    },
    // Only a first front's plan starts the old revision again: it was stopped to hand the user's port to the front.
    startOld: async () => {
      const started = await whilePortHeld(docker, c.userPort, c.releaseMs, () => docker(["start", c.previousId]), async () => undefined);
      if (started.code !== 0) throw new LocalDeployError(`The previous revision could not be started again: ${started.stderr.trim()}`);
    },
    stopOld: async () => { await docker(["stop", "--time", String(c.drainS), c.previousId]); },
    stopCandidate: async () => { await docker(["stop", c.candidateId]); }
  };
}

/** The plan steps for a pending front cutover found by a later deploy, bound from its record and reservation. */
function pendingFrontSteps(docker: DockerRunner, record: LocalDeploymentRecord, pending: PendingCutover, owner: string, releaseMs: number,
  frontId: string | undefined): FrontPlanSteps {
  const target = controlField(pending, "frontTarget") as FrontCutoverTarget;
  const image = (record.revisions.find((item) => item.revision === target.toRevision) ?? record.revisions.find((item) => item.revision === target.fromRevision))?.image;
  return frontSteps(docker, { prefix: record.prefix, name: record.name, owner, image, userPort: record.port, releaseMs,
    previousId: pending.previous.containerId, candidateId: pending.candidateContainerId, drainS: recordDrainTimeoutS(record) ?? CONTAINER_STOP_TIMEOUT_S,
    frontId: (controlField(controlField(record, "front"), "containerId") as string | undefined) ?? frontId });
}

/** True only once Docker confirms the exact ID is gone: removed now, or already absent. */
async function removeContainerById(docker: DockerRunner, id: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(id)) return false;
  if (controlField(await docker(["rm", "--force", id]), "code") === 0) return true;
  return reportsNoSuchContainer(await docker(["container", "inspect", "--format", "{{json .State}}", id]), id);
}

/** Docker's "no such container" for exactly this ID, in the wordings its CLI versions print
 * ("Error response from daemon: No such container: <id>", "Error: No such container: <id>"). */
function reportsNoSuchContainer(result: unknown, id: string): boolean {
  const error = controlField(result, "stderr");
  if (controlField(result, "code") !== 1 || typeof error !== "string") return false;
  return /^(?:Error(?: response from daemon)?: )?No such container: ([0-9a-f]{64})$/.exec(error.trim())?.[1] === id;
}

/** State of the live previous boot by its exact container id, anchored at its captured receipt. When that read says
 * authority moved, Docker may have restarted the same id as a new incarnation: read that boot's own active receipt
 * (bootstrap or restart, at a later generation) so the caller can decide whether it is a restart at the expected generation. */
function previousBootState(docker: DockerRunner, root: string, name: string, containerId: string, port: number) {
  return async (receipt: ActivationReceipt): Promise<ControlReply> => {
    const credential = controlCredential(root, name, receipt.runtime.revision);
    try {
      return await revisionControlExec(docker, containerId, port, credential, receipt.runtime, "state",
        { operationId: receipt.operationId, runtime: receipt.runtime, expectedAdmissionGeneration: receipt.committedAdmissionGeneration - 1 });
    } catch (error) {
      if (!(error instanceof RevisionControlError) || error.authorityMoved !== true) throw error;
      return readActiveStateForRefresh(docker, containerId, port, credential, { deploymentId: receipt.runtime.deploymentId,
        revision: receipt.runtime.revision, minAdmissionGeneration: receipt.committedAdmissionGeneration + 1 });
    }
  };
}

/** Stop and remove the boot a committed cutover retired, by its exact id, then forget it. The record alone authorizes
 * this: no pending authority, the live receipt is the current revision's, and the retired boot is another revision's
 * other container. A failed check or removal keeps the marker and refuses, naming the id. `announced` is the id of a
 * container this deploy already stopped with its own line (the first front's hand-off): it gets no second Stopping line. */
async function reclaimRetiredBoot(docker: DockerRunner, root: string, name: string, log: (line: string) => void = () => undefined, announced?: string): Promise<void> {
  const record = readLocalRecord(root, name), retiring = controlField(record, "retiring");
  if (record === undefined || retiring === undefined) return;
  const id = controlField(retiring, "containerId"), revision = controlField(retiring, "revision");
  const managed = controlField(record, "managed") as ManagedRevision | undefined;
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 ||
      controlField(record, "pendingCutover") !== undefined || controlField(record, "pendingBootstrap") !== undefined || managed === undefined ||
      controlField(controlField(controlField(managed, "receipt"), "runtime"), "revision") !== record.current || id === managed.containerId || revision === record.current) {
    throw new LocalDeployError(`Retired boot ${JSON.stringify(id)} does not match the deployment record; inspect it by its exact id before another deploy.`);
  }
  // The record alone names this id, and a record can be copied or planted: a container Docker holds under it is stopped and removed only
  // when it is this deployment's retired boot (its exact id, managed by local-docker, this prefix and name, this project's owner, the
  // retired revision). Any other is refused with fixed text and nothing is stopped or removed. One Docker cannot inspect (already gone)
  // is reclaimed as before: its stop and removal change nothing. Any other failed inspect refuses: nothing unproven is stopped.
  const inspected = await docker(["container", "inspect", "--format", '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}', id]);
  if (controlField(inspected, "code") !== 0 && !/no such (container|object)/i.test(String(controlField(inspected, "stderr") ?? ""))) {
    throw new LocalDeployError(`The retired boot recorded for revision ${revision} of ${name} could not be inspected, so it was not stopped or removed; check Docker and deploy again.`);
  }
  if (controlField(inspected, "code") === 0) {
    let parsed: unknown;
    try { parsed = JSON.parse(String(controlField(inspected, "stdout") ?? "")); } catch { parsed = undefined; }
    const labels = controlField(parsed, "labels");
    const expected = { [LABELS.managed]: "local-docker", [LABELS.prefix]: record.prefix, [LABELS.name]: name,
      [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"), [LABELS.revision]: String(revision) };
    if (controlField(parsed, "id") !== id || !Object.entries(expected).every(([key, value]) => controlField(labels, key) === value)) {
      throw new LocalRetiredContainerForeign(`The retired boot recorded for revision ${revision} of ${name} is not this deployment's own container (its labels do not name this project, deployment and revision), so it was not stopped or removed. If this project's deployment record was copied from elsewhere, remove .omega/deploy/local/${name} and deploy again.`, revision);
    }
  }
  const generation = localRecordGeneration(record);
  // The retired boot drains for the window its own revision was started with (--drain-timeout), else 30 s.
  const retired = record.revisions.find((item) => item.revision === revision);
  const drainS = retired !== undefined && Object.hasOwn(retired, "drainTimeoutS") ? retired.drainTimeoutS : undefined;
  if (drainS !== undefined && drainTimeoutProblem(drainS) !== undefined) throw new LocalDeployError("Invalid drain timeout in the local deployment record.");
  const windowS = drainS ?? CONTAINER_STOP_TIMEOUT_S;
  if (id !== announced) log(`Stopping retired revision ${revision} (drains up to ${windowS} s)`);
  // Status reads this marker to say the retired container is draining: only while this stop runs, and never after it returns.
  // The marker only informs status: failing to write or remove it changes nothing about the stop, its removal or the record.
  let recorded = false;
  try { writeRetiredStopMarker(root, name, { revision, containerId: id, pid: process.pid, startedAt: new Date().toISOString(), windowS }); recorded = true; }
  catch { log("could not record the stop; status will show it as retired while it stops"); }
  try { await docker(["stop", "--time", String(windowS), id]); }
  finally {
    if (recorded) {
      try { removeRetiredStopMarker(root, name); }
      catch { log("could not remove the stop record; status ignores it once this deploy exits"); }
    }
  }
  if (!await removeContainerById(docker, id)) {
    throw new LocalDeployError(`Retired revision ${revision} container ${id} could not be removed; run: docker rm --force ${id}, then deploy again.`);
  }
  removeRetiredControlCredential(root, name, revision);
  clearRetiring(root, name, generation, id);
}

/** Re-adopt crash restarts for the committed live boot only when Docker reports it still on the candidate policy. */
async function repairLiveRestartPolicy(docker: DockerRunner, id: string, revision: number, log: (line: string) => void): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(id)) return;
  try {
    const result = await docker(["container", "inspect", "--format", "{{.HostConfig.RestartPolicy.Name}}", id]);
    if (controlField(result, "code") !== 0 || String(controlField(result, "stdout") ?? "").trim() !== "no") return;
  } catch { return; }
  await adoptCommittedRestartPolicy(docker, id, revision, log);
}

async function provenDeadContainer(docker: DockerRunner, id: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(id)) return false;
  try {
    const result = await docker(["container", "inspect", "--format", "{{json .State}}", id]);
    if (controlField(result, "code") !== 0) return reportsNoSuchContainer(result, id);
    const stdout = controlField(result, "stdout");
    const state: unknown = typeof stdout === "string" ? JSON.parse(stdout) : undefined;
    const exit = controlField(state, "ExitCode"), finished = controlField(state, "FinishedAt");
    return controlField(state, "Running") === false && ["exited", "dead"].includes(String(controlField(state, "Status"))) &&
      typeof exit === "number" && Number.isInteger(exit) && typeof finished === "string" &&
      !finished.startsWith("0001-") && Number.isFinite(Date.parse(finished));
  } catch { return false; }
}

function removeRetiredControlCredential(root: string, name: string, revision: number): void {
  // Re-read after Docker removal: a competing writer may now reference this revision.
  const record = readLocalRecord(root, name), pending = controlField(record, "pendingCutover");
  if (controlField(record, "current") === revision || controlField(controlField(pending, "runtime"), "revision") === revision ||
      controlField(controlField(record, "pendingBootstrap"), "revision") === revision) return;
  removeControlCredential(root, name, revision);
}

function controlCredential(root: string, name: string, revision: number): string {
  const credential = readControlCredential(root, name, revision);
  if (credential === undefined) throw new RevisionControlError("rejected");
  return credential;
}

/** The pattern a parked previous boot's name has: its revision container's name, then `-retired-` and eight hex digits of its id. */
const parkedPattern = (repository: string): RegExp => new RegExp(`^${repository.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-r\\d+-retired-[0-9a-f]{8}$`);

/**
 * Removes this deployment's parked previous boots that no record keeps. A container is a candidate only when Docker lists it under the
 * deployment's labels (never by its name alone), its name is a parked name, and a second inspection by id still shows the deployment's
 * labels and owner. It is stopped by id, proven dead, then removed by id; one that is not proven dead is left where it is.
 */
async function removeStrayParked(docker: DockerRunner, prefix: string, name: string, repository: string, owner: string, kept: ReadonlySet<string>,
  log: (line: string) => void): Promise<void> {
  const listed = (await dockerOk(docker, ["container", "ls", "--all", "--no-trunc", ...labelFilters(prefix, name), "--format", "{{.ID}} {{.Names}}"])).split("\n");
  for (const line of listed) {
    const [id, container] = line.trim().split(/\s+/);
    if (id === undefined || container === undefined || !/^[0-9a-f]{64}$/.test(id) || !parkedPattern(repository).test(container) || kept.has(id)) continue;
    const labels: unknown = JSON.parse(await dockerOk(docker, ["container", "inspect", "--format", "{{json .Config.Labels}}", id]));
    if (controlField(labels, LABELS.prefix) !== prefix || controlField(labels, LABELS.name) !== name || controlField(labels, LABELS.owner) !== owner) continue;
    await docker(["stop", id]);
    if (!await provenDeadContainer(docker, id) || !await removeContainerById(docker, id)) { log(`Parked container ${container} could not be removed; it is left in place`); continue; }
    log(`Removed parked container ${container}`);
  }
}

/** The previous boot keeps its configuration inspectable by id: it is renamed out of the way, never removed, until its replacement is consumed. */
const parkedName = (container: string, id: string): string => `${container}-retired-${id.slice(0, 8)}`;

/** The run store's admission row as the probe prints it: the generation and the revision it names, or undefined (no row, no store). */
export interface VolumeAdmission { readonly generation: number; readonly revision: number }

// Read-only, the way the runtime reads its own restart evidence (serve/revision-runtime.ts readRevisionAdmissionGeneration): never
// initializes a store, prints one line (a JSON pair of integers, or "none") and nothing of the store's content.
const VOLUME_ADMISSION_SCRIPT = [
  "import { lstatSync } from 'node:fs';",
  "const id = process.argv[process.argv.length - 1], file = '/data/studio.sqlite';",
  "try { if (!lstatSync(file).isFile()) { console.log('none'); process.exit(0); } } catch { console.log('none'); process.exit(0); }",
  "const { DatabaseSync } = await import('node:sqlite');",
  "const db = new DatabaseSync(file, { readOnly: true });",
  "try {",
  "  if (db.prepare(\"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_admission'\").get() === undefined) { console.log('none'); }",
  "  else { const row = db.prepare('SELECT generation, identity FROM studio_admission WHERE deployment_id = ?').get(id);",
  "    if (row === undefined) console.log('none');",
  "    else console.log(JSON.stringify({ generation: row.generation, revision: JSON.parse(row.identity).revision })); }",
  "} finally { db.close(); }"
].join("\n");

/** Strict parse of the probe's one line; anything else is unknown (undefined), never a guess. */
export function parseVolumeAdmission(stdout: string): VolumeAdmission | undefined {
  const line = stdout.trim();
  if (line === "none" || line === "" || line.includes("\n")) return undefined;
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  const generation = controlField(value, "generation"), revision = controlField(value, "revision");
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 || generation >= Number.MAX_SAFE_INTEGER ||
    typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return undefined;
  return { generation, revision };
}

/**
 * The deployment's run store admission row, read by a throwaway container of a recorded revision image: no network, no capabilities,
 * a read-only root, the store opened read-only. The volume must already exist (a missing one is never created by the probe). Any
 * failure is undefined: callers treat an unknown generation as "no evidence" and keep their own, so the probe can only raise a floor.
 */
export async function probeVolumeAdmission(docker: DockerRunner, image: string | undefined, volume: string, deploymentId: string): Promise<VolumeAdmission | undefined> {
  if (image === undefined) return undefined;
  try {
    if (controlField(await docker(["volume", "inspect", "--format", "{{.Name}}", volume]), "code") !== 0) return undefined;
    const result = await docker(["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--volume", `${volume}:/data:ro`, "--entrypoint", "node", image, "--input-type=module", "-e", VOLUME_ADMISSION_SCRIPT, deploymentId]);
    if (controlField(result, "code") !== 0) return undefined;
    const stdout = controlField(result, "stdout");
    return typeof stdout === "string" ? parseVolumeAdmission(stdout) : undefined;
  } catch { return undefined; }
}

/** Docker has restarted this container after it exited (a startup that keeps failing), by its own RestartCount; unreadable is false. */
async function startupLooping(docker: DockerRunner, id: string): Promise<boolean> {
  try {
    const result = await docker(["container", "inspect", "--format", "{{.RestartCount}}", id]);
    const count = Number(String(controlField(result, "stdout") ?? "").trim());
    return controlField(result, "code") === 0 && Number.isSafeInteger(count) && count >= 1;
  } catch { return false; }
}

/** The image of a recorded revision (the given one, else the newest recorded): what the probe runs. */
function recordedImageOf(record: LocalDeploymentRecord, revision?: number): string | undefined {
  const items = record.revisions ?? [];
  const item = revision === undefined ? items[items.length - 1] : items.find(entry => entry.revision === revision) ?? items[items.length - 1];
  return typeof item?.image === "string" && item.image !== "" ? item.image : undefined;
}

/** A reserved bootstrap that can never commit: the run store names another revision at a generation above the one it was given. */
export function bootstrapCannotCommit(pending: { readonly revision: number; readonly expectedAdmissionGeneration: number }, volumeAt: VolumeAdmission | undefined): boolean {
  return volumeAt !== undefined && volumeAt.revision !== pending.revision && volumeAt.generation > pending.expectedAdmissionGeneration;
}

/** The generation a bootstrap starts from: the largest of the caller's, the record's kept one and the run store's own. Never lower. */
export function bootstrapAdmissionFloor(expected: number, kept: number | undefined, volume: number | undefined): number {
  return Math.max(expected, ...[kept, volume].filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0));
}

async function restartManagedRevision(docker: DockerRunner, root: string, record: LocalDeploymentRecord, oldId: string, owner: string,
  token: string, expectedAdmissionGeneration: number, releaseMs: number, timeoutMs = 60_000, bound: (id: string) => void = () => undefined): Promise<ManagedRevision> {
  const old = record.revisions.find(item => item.revision === record.current)!;
  const previousCredential = readControlCredential(root, record.name, old.revision);
  const parked = parkedName(old.container, oldId), holder = await readContainerId(docker, old.container);
  if (holder !== oldId && await readContainerId(docker, parked) !== oldId) throw new LocalDeployError("Previous container identity changed.");
  // Recreate the original configuration, not the failed candidate's settings; values never enter argv.
  const values: unknown = JSON.parse(await dockerOk(docker, ["container", "inspect", "--format", "{{json .Config.Env}}", oldId]));
  if (!Array.isArray(values) || !values.every(value => typeof value === "string" && value.includes("="))) throw new LocalDeployError("Previous configuration unavailable.");
  const env = Object.fromEntries(values.map((value: string) => [value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1)]));
  delete env[REVISION_CONTROL_DIGEST_ENV];
  delete env.OMEGA_SERVE_NO_STUDIO;
  const credential = mintRevisionControlCredential();
  env[REVISION_CONTROL_DIGEST_ENV] = revisionControlDigest(credential);
  env[SERVE_TOKEN_ENV] = serveTokenDigest(token);
  const oldDrainS = recordDrainTimeoutS(record);
  // preserve the live revision's recorded memory and CPU limits across restart, redeploy, rotate-token, and rollback restore.
  const oldLimits = revisionResources(old);
  // Behind a front the boot comes back on its own port and network, so the front's target (its container name) reaches it again.
  const ownPort = revisionServePort(record, old.revision);
  const args = runArgs({ container: old.container, image: old.image, port: ownPort, volume: record.volume, stopped: record.stopped ?? null, studio: record.studio, publicOrigin: `http://127.0.0.1:${record.port}`,
    prefix: record.prefix, name: record.name, revision: old.revision, environment: record.environment, env: {}, secrets: Object.keys(env).filter(key => key !== SERVE_TOKEN_ENV && (record.environment === undefined || key !== DEPLOY_ENVIRONMENT_ENV)),
    ...(oldDrainS === undefined ? {} : { stopTimeoutS: oldDrainS }),
    ...(oldLimits?.memory === undefined ? {} : { memory: oldLimits.memory }),
    ...(oldLimits?.cpus === undefined ? {} : { cpus: oldLimits.cpus }),
    // Behind a front, or with a Postgres run store, the boot joins the deployment network (one network, <prefix>-<name>-net, serves both).
    ...(Object.hasOwn(record, "front") || record.runStore === "postgres" ? { network: localNames(record.prefix, record.name).network } : {}) });
  args.splice(1, 0, "--label", `${LABELS.owner}=${owner}`);
  args.push(...projectServeCommand(record.studio, oldDrainS === undefined ? undefined : serveGraceMsFor(oldDrainS)), "--revision-mode", "bootstrap", "--revision-control-port", String(REVISION_CONTROL_PORT_IN_CONTAINER),
    "--revision-admission-generation", String(expectedAdmissionGeneration));
  if (holder === oldId) await dockerOk(docker, ["rename", old.container, parked]);
  // The old boot is parked: retire its file, then create-only persist the replacement's credential.
  if (readControlCredential(root, record.name, old.revision) !== previousCredential) throw new LocalDeployError("Previous control credential changed.");
  removeControlCredential(root, record.name, old.revision);
  writeControlCredential(root, record.name, old.revision, credential);
  removeRevisionLog(root, record.name, old.revision);
  const run = await whilePortHeld(docker, ownPort, releaseMs, () => docker(args, { env }), () => docker(["rm", "--force", old.container]));
  const containerId = (await dockerOk(async () => run, args)).trim();
  bound(containerId);
  // The run store's admission row names this revision, so its boot self-activates `restart-<incarnation>` at the volume's own
  // generation, whatever generation it was given (serve/managed-revision-server.ts with revision-runtime.ts). Its receipt is read as
  // what it is: active for this revision at the expected generation or later, bootstrap or restart; consumePendingBootstrap records it.
  const receipt = await waitForControl(
    () => readActiveStateForRefresh(docker, containerId, REVISION_CONTROL_PORT_IN_CONTAINER, controlCredential(root, record.name, old.revision),
      { deploymentId: record.name, revision: old.revision, minAdmissionGeneration: expectedAdmissionGeneration + 1 }),
    timeoutMs,
    () => checkCandidateStartupAlive(docker, containerId, old.revision, oldLimits)
  );
  return { containerId, controlUrl: `http://127.0.0.1:${REVISION_CONTROL_PORT_IN_CONTAINER}`, receipt };
}

/**
 * The previous revision comes back as a second bootstrap, reserved before it runs: first at `expected`, then (a guess
 * that costs one boot when wrong) at `expected + 1`. Each attempt is its own reservation, bound to its container id, and a
 * failed attempt is stopped and proven dead before it is cleared. The parked previous boot is removed only once the
 * replacement is consumed. Throws with the reservation kept when a failed attempt cannot be proven dead.
 */
export async function restorePreviousBoot(docker: DockerRunner, root: string, name: string, oldId: string, owner: string, token: string,
  expected: number, releaseMs: number, timeoutMs: number, progress: { generation: number }): Promise<ManagedRevision> {
  let failure: unknown;
  // A record behind the volume (Docker restarts of the live boot, earlier failed restores) needs no probe here: the restored revision
  // is the one the admission row names, so its boot self-activates at the volume's own generation and restartManagedRevision reads that
  // receipt. The second attempt starts one above the first, or at the generation the first one's boot committed, whichever is higher.
  let observed: number | undefined;
  for (const first of [true, false]) {
    const attempt = first ? expected : Math.max(expected + 1, observed ?? 0);
    const record = readLocalRecord(root, name)!, revision = record.current!;
    const ownPort = revisionServePort(record, revision), base = `http://127.0.0.1:${ownPort}`;
    reservePendingBootstrap(root, record, progress.generation, { revision, expectedAdmissionGeneration: attempt, controlPort: REVISION_CONTROL_PORT_IN_CONTAINER });
    progress.generation += 1;
    let id: string | undefined;
    observed = undefined;
    try {
      const boot = await restartManagedRevision(docker, root, record, oldId, owner, token, attempt, releaseMs, timeoutMs, created => {
        id = created;
        const held = readLocalRecord(root, name)!;
        reservePendingBootstrap(root, held, progress.generation, { ...held.pendingBootstrap!, candidateContainerId: created });
        progress.generation += 1;
      });
      // The boot answered with a receipt: it committed on the volume, whatever happens to it next.
      observed = boot.receipt.committedAdmissionGeneration;
      await waitForHealth(base, { revision, timeoutMs });
      await assertEntriesLoaded({ docker, container: boot.containerId, port: ownPort }, token);
      consumePendingBootstrap(root, name, progress.generation, boot.receipt);
      progress.generation += 1;
      await removeContainerById(docker, oldId);
      return boot;
    } catch (error) {
      failure = error;
      if (id !== undefined) {
        await docker(["stop", id]);
        if (!await provenDeadContainer(docker, id)) throw new LocalDeployError("Bootstrap outcome unknown; container retained for reconciliation.");
        consumePendingBootstrap(root, name, progress.generation, undefined, id, false, observed);
        await removeContainerById(docker, id);
      } else consumePendingBootstrap(root, name, progress.generation, undefined, undefined, true);
      progress.generation += 1;
    }
  }
  throw failure;
}

/**
 * `omega deploy restart` of a MANAGED deployment: the live boot is stopped by its immutable id and PROVEN dead (a boot that may
 * still admit is never replaced), then it comes back through the same second-bootstrap recipe a rollback uses
 * (restorePreviousBoot): reserved at the committed admission generation, then at +1, each bound to its container id. The runtime
 * writes a new receipt, the record follows it, and a failure leaves the reservation or no revision running, never the old boot.
 */
export async function restartManagedBoot(options: {
  readonly docker: DockerRunner; readonly root: string; readonly name: string; readonly oldId: string; readonly owner: string;
  readonly drainTimeoutS: number; readonly releaseMs?: number; readonly timeoutMs?: number;
}): Promise<ManagedRevision> {
  // A deploy killed after its cutover committed but while it removed the retired boot left that boot recorded (and maybe running):
  // remove it first, as the next deploy would, so the restart starts from a settled record. A mismatch refuses, naming the id.
  await reclaimRetiredBoot(options.docker, options.root, options.name);
  const record = readLocalRecord(options.root, options.name);
  const managed = controlField(record, "managed") as ManagedRevision | undefined;
  if (record === undefined || managed === undefined || controlField(record, "pendingBootstrap") !== undefined ||
    controlField(record, "pendingCutover") !== undefined || controlField(record, "stopped") != null) {
    throw new LocalDeployError("A cutover is pending or the deployment is stopped; finish it with omega deploy --local-docker before restarting.");
  }
  // The restart starts the live entry's recorded image with the volume and the live container's whole environment: that entry is proven
  // this machine's own (refuseUnprovenReuse) before the live boot is stopped or anything starts.
  const live = record.revisions.find(item => item.revision === record.current);
  if (live === undefined) throw new LocalDeployError(`${options.name} has no live revision to restart.`);
  await refuseUnprovenReuse(options.docker, options.root, options.name, record.prefix, live, "restart");
  // Sync admission generation if Docker crash-restarted the live boot earlier before stopping it.
  // Do not start a second boot of the same revision while the live boot still holds admission:
  // the same-revision boot self-activates immediately on the shared run store, so stopping and proving
  // the live boot dead before restorePreviousBoot (which reserves pendingBootstrap, validates health and
  // every entry, commits the receipt, preserves limits/network, and reuses the canonical container name)
  // keeps a durable recovery point and front continuity.
  let syncedRecord = record;
  let syncedManaged = managed;
  const liveCred = readControlCredential(options.root, options.name, live.revision);
  if (liveCred !== undefined && await containerRunning(options.docker, options.oldId).catch(() => false)) {
    const refreshed = await readActiveStateForRefresh(
      options.docker,
      options.oldId,
      REVISION_CONTROL_PORT_IN_CONTAINER,
      liveCred,
      { deploymentId: options.name, revision: live.revision, minAdmissionGeneration: syncedManaged.receipt.committedAdmissionGeneration }
    ).catch(() => undefined);
    if (refreshed !== undefined && refreshed.committedAdmissionGeneration > syncedManaged.receipt.committedAdmissionGeneration) {
      syncedManaged = { ...syncedManaged, receipt: refreshed };
      writeLocalRecord(options.root, { ...syncedRecord, managed: syncedManaged }, localRecordGeneration(syncedRecord));
      syncedRecord = readLocalRecord(options.root, options.name)!;
    }
  }
  await options.docker(["stop", "--time", String(options.drainTimeoutS), options.oldId]);
  if (!await provenDeadContainer(options.docker, options.oldId)) throw new LocalDeployError("The live boot could not be proven stopped; nothing was restarted.");
  return restorePreviousBoot(options.docker, options.root, options.name, options.oldId, options.owner, ensureToken(tokenFileOf(options.root, options.name)),
    syncedManaged.receipt.committedAdmissionGeneration, options.releaseMs ?? PORT_RELEASE_MS, options.timeoutMs ?? 60_000, { generation: localRecordGeneration(syncedRecord) });
}

function formatLimitSuffix(resources: LocalRevisionResources | undefined): string {
  const parts = [
    ...(resources?.memory !== undefined ? [`--memory ${resources.memory}`] : []),
    ...(resources?.cpus !== undefined ? [`--cpus ${resources.cpus}`] : [])
  ];
  return parts.length === 0 ? "" : ` within its configured limits (${parts.join(", ")})`;
}

function startupNotReadyMessage(revision: number, timeoutMs: number, resources: LocalRevisionResources | undefined): string {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const limitHint = resources !== undefined ? `${formatLimitSuffix(resources)}; increase --memory or --cpus and retry` : "";
  return `Revision ${revision} did not become ready within ${seconds} s${limitHint}. Check container logs with omega deploy logs --local-docker.`;
}

/** detect an OOM-killed or exited candidate container immediately instead of polling control for 2 minutes. */
async function checkCandidateStartupAlive(docker: DockerRunner, containerId: string, revision: number, resources: LocalRevisionResources | undefined): Promise<void> {
  const inspected = await docker(["container", "inspect", "--format", "{{json .State}}", containerId]).catch(() => undefined);
  if (inspected === undefined || controlField(inspected, "code") !== 0) return;
  let state: unknown;
  try { state = JSON.parse(String(controlField(inspected, "stdout") ?? "")); } catch { return; }
  if (controlField(state, "Running") !== false) return;
  const oomKilled = controlField(state, "OOMKilled") === true;
  const exitCode = typeof controlField(state, "ExitCode") === "number" ? controlField(state, "ExitCode") as number : undefined;
  const status = typeof controlField(state, "Status") === "string" ? controlField(state, "Status") as string : "exited";
  const limits = formatLimitSuffix(resources);
  if (oomKilled || exitCode === 137) {
    throw new LocalDeployError(`Revision ${revision} was killed by out-of-memory (OOMKilled${exitCode !== undefined ? `, exit code ${exitCode}` : ""}) during startup${limits}. Increase --memory and retry.`);
  }
  throw new LocalDeployError(`Revision ${revision} exited during startup (status ${status}${exitCode !== undefined ? `, exit code ${exitCode}` : ""})${limits}. Check logs or increase --memory / --cpus.`);
}

async function waitForControl<T>(read: () => Promise<T>, timeoutMs: number, checkAlive?: () => Promise<void>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return await read(); }
    catch (error) {
      if (checkAlive !== undefined) await checkAlive();
      if (Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())));
    }
  }
}

function refuseImageUpdate(record: LocalDeploymentRecord | undefined, root: string, name: string): void {
  if (imageNamespaceClaimed(root, name) || record?.revisions.some((item) => item.source === "image")) {
    throw new LocalDeployError("An image-source deployment or claim cannot be updated or change source; wait for any active deploy, then teardown first or choose a new name.");
  }
}

async function deployImage(options: LocalDockerDeployOptions, image: string): Promise<LocalImageDeployment> {
  if (Object.hasOwn(options, "managedRevision")) throw new LocalDeployError("--image-uri cannot use managedRevision; the image is caller-owned.");
  checkImageUri(image);
  if (options.name === undefined) throw new LocalDeployError("--image-uri requires explicit --name.");
  for (const key of ["runtimeImage", "baseImage", "rebuildRuntime", "studio", "workspaceRoot", "drainTimeoutS", "memory", "cpus", "releaseCommand", "releaseTimeoutS"] as const) {
    if (options[key] !== undefined) throw new LocalDeployError(`--image-uri cannot use ${key}; the image is already built.`);
  }
  for (const key of [...Object.keys(options.env ?? {}), ...Object.keys(options.secrets ?? {})]) {
    const problem = deployEnvNameProblem(key);
    if (problem !== undefined) throw new LocalDeployError(problem);
  }
  const name = options.name, prefix = options.prefix ?? DEFAULT_RESOURCE_PREFIX, root = options.projectPath;
  const names = localNames(prefix, name);
  const runStoreKind = resolveRunStore(options.runStore, undefined, name); // an image deployment is always new, so any valid choice stands
  const reserved = Object.keys({ ...options.env, ...options.secrets }).find((key) => key === RUN_STORE_URL_ENV || key === MASK_KEY_ENV);
  if (runStoreKind === "postgres" && reserved !== undefined) {
    throw new LocalDeployError(`${reserved} is set by --run-store postgres; remove it from the settings and secrets.`);
  }
  const requestedPort = Object.hasOwn(options, "port") ? options.port : undefined;
  if (requestedPort !== undefined && (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535)) throw new LocalDeployError("Invalid local port.");
  if (readLocalRecord(root, name) !== undefined) throw new LocalDeployError("--image-uri supports a new deployment only; an existing deployment cannot be updated.");
  // Only this create-only claimant may mutate tokens/resources or enter the failed-record cleanup.
  claimImageNamespace(root, name);
  const docker = options.docker ?? spawnDocker();
  const owner = await assertLocalNamespaceOwner(docker, root, prefix, name, undefined);
  if ((await existingRevisions(docker, prefix, name)).length > 0 ||
    (await dockerOk(docker, ["container", "ls", "--all", "--filter", `name=${names.repository}-r`, "--format", "{{.Names}}"])).trim() !== "" ||
    (await dockerOk(docker, ["volume", "ls", "--filter", `name=${names.volume}`, "--format", "{{.Name}}"])).trim() !== "") {
    throw new LocalDeployError("--image-uri needs a new deployment namespace; existing deployment resources remain.");
  }
  const { studio } = await inspectServingImage(docker, image, prefix);
  const revision = 1, container = names.container(revision), port = requestedPort ?? await freePort();
  const url = `http://127.0.0.1:${port}`, tokenFile = tokenFileOf(root, name), token = ensureToken(tokenFile);
  const base = { name, prefix, port, volume: names.volume, studio, ...runStoreRecordFields(runStoreKind, prefix, name), ...options.deploymentEnvironment };
  const entry: LocalRevision = { revision, container, image, source: "image", imageOwnership: "caller", createdAt: new Date().toISOString(), status: "live" };
  let created: string | undefined;
  const volumeFormat = '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}';
  let volumeIdentity: string | undefined;
  let entries: LocalDeployment["entries"];
  try {
    await dockerOk(docker, ["volume", "create", ...labelArgs(prefix, name, { [LABELS.owner]: owner }), names.volume]);
    await assertLocalNamespaceOwner(docker, root, prefix, name, undefined);
    volumeIdentity = await dockerOk(docker, ["volume", "inspect", "--format", volumeFormat, names.volume]);
    if (runStoreKind === "postgres") {
      await ensureLocalPostgres({ docker, root, prefix, name, owner, timeoutMs: options.healthTimeoutMs ?? 120_000, log: options.log ?? (() => undefined) });
      await assertLocalNamespaceOwner(docker, root, prefix, name, undefined);
    }
    const serveStore = runStoreServe(runStoreKind, root, prefix, name);
    const serveNetwork = Object.hasOwn(serveStore, "network") ? serveStore.network : undefined;
    const args = runArgs({ container, image, port, volume: names.volume, prefix, name, revision, environment: options.deploymentEnvironment?.environment, studio, publicOrigin: `http://127.0.0.1:${port}`,
      env: { ...options.env, OMEGA_DEPLOY_NAME: name, OMEGA_DEPLOY_REVISION: String(revision) }, secrets: [...Object.keys(options.secrets ?? {}), ...Object.keys(serveStore.secrets)],
      ...(serveNetwork === undefined ? {} : { network: serveNetwork }) });
    args.splice(0, 2, "create", "--label", `${LABELS.owner}=${owner}`);
    removeRevisionLog(root, name, revision);
    options.onPhase?.("starting");
    // Create separately so a failed start can remove only this invocation's immutable container ID.
    const identity = (await dockerOk(docker, args, { env: { ...options.secrets, ...serveStore.secrets, [SERVE_TOKEN_ENV]: serveTokenDigest(token) } })).trim();
    if (!/^[0-9a-f]{64}$/.test(identity)) throw new LocalDeployError("Docker did not return a container identity.");
    created = identity;
    await dockerOk(docker, ["start", created]);
    options.onPhase?.("health");
    await waitForHealth(url, { revision, timeoutMs: options.healthTimeoutMs ?? 120_000, alive: () => containerAliveFirstTime(docker, container) }).catch(async (error: unknown) => {
      if (isTerminalHealthWaitError(error)) {
        await assertEntriesLoaded({ docker, container: created, port }, token);
      }
      throw error;
    });
    entries = await entriesOf({ docker, container: created, port }, token, true);
    writeLocalRecord(root, recordWith(undefined, base, withSecretsMac(withReleaseBinding(entry, undefined), root, name, options.log), revision));
  } catch (error) {
    if (created !== undefined && /^[0-9a-f]{64}$/.test(created)) await docker(["rm", "--force", created]);
    if (volumeIdentity !== undefined) {
      await assertLocalNamespaceOwner(docker, root, prefix, name, undefined);
      const current = await dockerOk(docker, ["volume", "inspect", "--format", volumeFormat, names.volume]);
      if (current === volumeIdentity) await docker(["volume", "rm", names.volume]);
    }
    writeLocalRecord(root, recordWith(undefined, base, withSecretsMac(withReleaseBinding({ ...entry, status: "failed" }, undefined), root, name, options.log), null));
    throw error;
  }
  return { name, revision, previousRevision: null, url, port, container, image, volume: names.volume, tokenFile,
    studioUrl: studio ? `${url}/` : null, entries, source: "image", imageOwnership: "caller" };
}

/**
 * Removes the deployment's dependency images other than the ones named (the live revision's and the one it
 * replaced): an image another image is still built on is refused by Docker and stays.
 */
async function removeUnusedDependencyImages(docker: DockerRunner, keep: ReadonlyArray<string | undefined>, prefix: string, name: string): Promise<void> {
  const repository = localNames(prefix, name).repository;
  const listed = await docker(["image", "ls", repository, "--format", "{{.Repository}}:{{.Tag}}"]);
  for (const tagged of listed.stdout.split("\n").map((line) => line.trim())) {
    if (tagged.startsWith(`${repository}:deps-`) && !keep.includes(tagged)) await docker(["image", "rm", tagged]);
  }
}

export interface RunPlan {
  readonly container: string;
  readonly image: string;
  readonly port: number;
  readonly volume: string;
  readonly prefix: string;
  readonly name: string;
  readonly revision: number;
  readonly env: Readonly<Record<string, string>>;
  /** Secret names: `-e NAME` takes the value from the docker process's environment. */
  readonly secrets: readonly string[];
  readonly stopped?: LocalDeploymentRecord["stopped"];
  /** false: the container gets OMEGA_SERVE_NO_STUDIO=1 (never a `--no-studio` argument: an image's older runtime would refuse it). */
  readonly studio?: boolean;
  /** Docker restart policy; "unless-stopped" unless a caller must be able to prove the started process dead. */
  readonly restart?: "no" | "unless-stopped";
  /** `docker run --stop-timeout` in seconds (default CONTAINER_STOP_TIMEOUT_S). */
  readonly stopTimeoutS?: number;
  /** `docker run --memory`; absent: no limit. */
  readonly memory?: string;
  /** `docker run --cpus`; absent: no limit. */
  readonly cpus?: number;
  /** `docker run --network`: the deployment network (`<prefix>-<name>-net`), which a revision behind a front joins (the front reaches it by name) and through which serve reaches its Postgres run store by container name; absent: none. */
  readonly network?: string;
  /** The user-facing origin; set as the reserved OMEGA_DEPLOY_PUBLIC_ORIGIN, after (so over) every user setting. */
  readonly publicOrigin?: string;
  readonly environment?: string | undefined;
}

/** `docker run` arguments: loopback port, the run store volume, settings by value and secrets by name only. */
export function runArgs(plan: RunPlan): string[] {
  const deployDeclaredEnv = [...new Set([...Object.keys(plan.env), ...plan.secrets])]
    .filter((key) => !/^(?:OMEGA_|FI_|PYTHON|NODE_)/i.test(key))
    .sort();
  return [
    "run", "--detach", "--name", plan.container, ...labelArgs(plan.prefix, plan.name, { [LABELS.revision]: String(plan.revision) }),
    "--restart", plan.restart ?? "unless-stopped", "--stop-timeout", String(plan.stopTimeoutS ?? CONTAINER_STOP_TIMEOUT_S),
    ...(plan.memory === undefined ? [] : ["--memory", plan.memory]), ...(plan.cpus === undefined ? [] : ["--cpus", String(plan.cpus)]),
    ...(Object.hasOwn(plan, "network") && plan.network !== undefined ? ["--network", plan.network] : []),
    "--publish", `127.0.0.1:${plan.port}:${SERVE_CONTAINER_PORT}`, "--volume", `${plan.volume}:/data`,
    "--env", SERVE_TOKEN_ENV,
    // The revision's own stamp, which a managed boot takes its identity from: an image relabelled before the stamp moved with
    // its labels still boots as this revision. A plan that states it (or passes it by name) keeps its own.
    ...(Object.hasOwn(plan.env, "OMEGA_DEPLOY_REVISION") || plan.secrets.includes("OMEGA_DEPLOY_REVISION") ? [] : ["--env", `OMEGA_DEPLOY_REVISION=${plan.revision}`]),
    ...Object.entries(plan.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    ...plan.secrets.flatMap((key) => ["--env", key]),
    ...(deployDeclaredEnv.length > 0 ? ["--env", `${BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE}=${deployDeclaredEnv.join(",")}`] : []),
    ...(Object.hasOwn(plan, "publicOrigin") && plan.publicOrigin !== undefined ? ["--env", `OMEGA_DEPLOY_PUBLIC_ORIGIN=${plan.publicOrigin}`] : []),
    ...(Object.hasOwn(plan, "environment") && plan.environment !== undefined ? ["--env", `${DEPLOY_ENVIRONMENT_ENV}=${plan.environment}`] : []),
    ...Object.entries(startStoppedEnv(Object.hasOwn(plan, "stopped") ? plan.stopped : null)).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    ...((Object.hasOwn(plan, "studio") ? plan.studio : undefined) === false ? ["--env", "OMEGA_SERVE_NO_STUDIO=1"] : []),
    plan.image
  ];
}

function ensureToken(file: string): string {
  const existing = readTokenFile(file);
  if (existing !== undefined) return existing;
  const token = mintServeToken();
  writeServeTokenFile(file, token);
  return token;
}

/** The volume's labels, or undefined when they cannot be read (it does not exist, or Docker refused). */
async function volumeLabelsOf(docker: DockerRunner, volume: string): Promise<Record<string, unknown> | undefined> {
  const result = await docker(["volume", "inspect", "--format", '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}', volume]);
  if (controlField(result, "code") !== 0) return undefined;
  try {
    const labels = controlField(JSON.parse(result.stdout) as unknown, "labels");
    return labels !== null && typeof labels === "object" && !Array.isArray(labels) ? labels as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** The volume's CreatedAt, or undefined when it cannot be read (it does not exist, or Docker refused). */
async function volumeCreatedAtOf(docker: DockerRunner, volume: string): Promise<string | undefined> {
  const result = await docker(["volume", "inspect", "--format", '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}', volume]);
  if (controlField(result, "code") !== 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    const createdAt = controlField(parsed, "createdAt");
    return typeof createdAt === "string" && createdAt !== "" ? createdAt : undefined;
  } catch { return undefined; }
}

function recordWith(
  record: LocalDeploymentRecord | undefined, base: Pick<LocalDeploymentRecord, "name" | "prefix" | "port" | "volume" | "studio" | "runStore" | "postgresContainer" | "environment" | "environmentOf">,
  entry: LocalRevision, current: number | null, next?: { readonly kept: LocalRecordRelease | undefined; readonly cleared?: LocalRecordRelease }
): LocalDeploymentRecord {
  // A rollback's entry is a recorded revision: it takes that revision's place instead of being appended.
  const revisions = (record?.revisions ?? []).map((item): LocalRevision => item.revision === entry.revision ? entry :
    entry.status === "live" && item.status === "live" ? { ...item, status: "replaced" } : item);
  // The store a deployment was made with stays on every record written for it (a failed or rolled-back revision included).
  const store = record?.runStore === undefined ? {} : { runStore: record.runStore, ...(record.postgresContainer === undefined ? {} : { postgresContainer: record.postgresContainer }) };
  return { schema: "omega-local-deployment/1", ...store, ...base, current,
    revisions: revisions.some((item) => item.revision === entry.revision) ? revisions : [...revisions, entry],
    ...(record !== undefined && Object.hasOwn(record, "stopped") ? { stopped: record.stopped ?? null } : {}),
    // The front is kept: a rebuilt record (a failed replacement, a commit) never silently drops the front that owns the port.
    ...(record !== undefined && Object.hasOwn(record, "front") ? { front: record.front! } : {}), ...releaseField(next === undefined ? recordRelease(record) : next.kept),
    ...(next?.kept !== undefined ? {} : next?.cleared !== undefined ? { releaseCleared: { revision: entry.revision } } : clearedField(record)) };
}

/** A record's `releaseCleared`, own data only, kept as it is; nothing when absent. */
function clearedField(record: LocalDeploymentRecord | undefined): { readonly releaseCleared?: { readonly revision: number } } {
  const field = record === undefined ? undefined : Object.getOwnPropertyDescriptor(record, "releaseCleared");
  const revision = field !== undefined && Object.hasOwn(field, "value") && typeof field.value === "object" && field.value !== null ? Object.getOwnPropertyDescriptor(field.value, "revision")?.value : undefined;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 ? { releaseCleared: { revision } } : {};
}

/** A token-bearing loopback read's target: `container` must publish SERVE_CONTAINER_PORT on exactly 127.0.0.1:<port> (loopbackBearerGate). */
interface LoopbackRead { readonly docker: DockerRunner; readonly container: string | undefined; readonly port: number }

/**
 * The revision's /studio/v1/entries, read with the token only through the loopback bearer gate. A failed gate sends nothing and
 * reads as unavailable: strict, it throws as an entries list that is not ready does; otherwise there are no entries to report.
 */
async function entriesOf(at: LoopbackRead, token: string, strict = false): Promise<LocalDeployment["entries"]> {
  try {
    if (!await loopbackBearerGate(at.docker, at.container, at.port)) throw new Error("Entries health is unavailable");
    const response = await fetch(`http://127.0.0.1:${at.port}/studio/v1/entries`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
    if (strict && !response.ok) throw new Error("Entries health is unavailable");
    const list = await response.json() as StudioEntryList;
    if (!Array.isArray(list?.entries) || (strict && list.entries.length === 0)) throw new Error("Entries health is not ready");
    const envNames = (value: unknown): string[] | undefined => Array.isArray(value) && value.every((name: unknown) =>
      typeof name === "string" && deployEnvNameProblem(name) === undefined) ? [...value] : undefined;
    return list.entries.map((item) => {
      if (item === null || typeof item !== "object") throw new Error("Entries health is not ready");
      const status = Object.hasOwn(item, "status") ? item.status : undefined;
      if ((status !== "ready" && status !== "error") ||
        (strict && (typeof item.id !== "string" || item.id.length === 0 || status !== "ready" || item.loadError != null))) {
        throw new Error("Entries health is not ready");
      }
      const requiredEnv = envNames(Object.hasOwn(item, "requiredEnv") ? item.requiredEnv : undefined);
      const optionalEnv = envNames(Object.hasOwn(item, "optionalEnv") ? item.optionalEnv : undefined);
      return { id: item.id, status, error: item.loadError?.message ?? null,
        ...(Object.hasOwn(item, "framework") && (item.framework === null || typeof item.framework === "string") ? { framework: item.framework } : {}),
        ...(Object.hasOwn(item, "state") && (item.state === "native" || item.state === "save" || item.state === "replay") ? { state: item.state } : {}),
        ...(requiredEnv === undefined ? {} : { requiredEnv }), ...(optionalEnv === undefined ? {} : { optionalEnv }) };
    });
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

/** The longest line of an entry's load error a deploy prints (the agent's own text: one line, bounded). */
const ENTRY_ERROR_LINE_MAX = 300;
/** At most this many entries are named in one failure. */
const ENTRY_FAILURES_SHOWN = 3;

/** A revision answered /health but some of its entries did not load: it is not live (C8). */
class EntriesNotLoaded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntriesNotLoaded";
  }
}

/**
 * Reads the revision's /studio/v1/entries and fails (EntriesNotLoaded) when any has a load error, naming each such entry
 * and its error (the process's own text, one line of at most ENTRY_ERROR_LINE_MAX characters). An answer that cannot be
 * read changes nothing here: /health already said the revision serves.
 */
async function assertEntriesLoaded(at: LoopbackRead, token: string): Promise<void> {
  let list: StudioEntryList;
  try {
    // A failed loopback bearer gate sends nothing: an answer that cannot be read.
    if (!await loopbackBearerGate(at.docker, at.container, at.port)) return;
    const response = await fetch(`http://127.0.0.1:${at.port}/studio/v1/entries`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return;
    list = await response.json() as StudioEntryList;
  } catch { return; }
  if (!Array.isArray(list.entries)) return;
  const failed = list.entries.filter((item) => item.loadError !== null && item.loadError !== undefined && typeof item.loadError.message === "string");
  if (failed.length === 0) return;
  const named = failed.slice(0, ENTRY_FAILURES_SHOWN).map((item) => {
    const hint = typeof item.loadError!.hint === "string" ? oneLine(item.loadError!.hint.replace(/[\u007f-\u009f]/gu, " "), ENTRY_ERROR_LINE_MAX).replace(/\.$/u, "").trim() : "";
    return `agent ${oneLine(item.id, 64)} did not load (${oneLine(item.loadError!.code, 40)}): ${oneLine(item.loadError!.message, ENTRY_ERROR_LINE_MAX)}` +
      (hint === "" ? "" : `. Next step: ${hint}`);
  });
  const more = failed.length > ENTRY_FAILURES_SHOWN ? `; ${failed.length - ENTRY_FAILURES_SHOWN} more did not load` : "";
  throw new EntriesNotLoaded(`${named.join("; ")}${more}.`);
}

/** The first non-empty line of `text`, control characters as spaces, cut to `max` characters. */
function oneLine(text: string, max: number): string {
  const first = String(text).split("\n").find((line) => line.trim() !== "") ?? "";
  let out = "";
  for (const char of first) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? " " : char;
  }
  out = out.trim();
  return out.length <= max ? out : `${out.slice(0, max - 1)}…`;
}

export const PORT_RELEASE_MS = 30_000;

class PortHeld extends Error {
  constructor(readonly port: number, readonly holder: string, waitedMs: number) {
    super(`port ${port} on 127.0.0.1 is still held by ${holder} after ${waitedMs / 1000} s; the URL stays ` +
      `http://127.0.0.1:${port}. Stop ${holder === "another process" ? "the process that holds it" : holder}, then deploy again.`);
    this.name = "PortHeld";
  }
}

/** Docker's own answer when the host port is taken (its port allocator, or the bind on 127.0.0.1). */
const PORT_IN_USE = /port is already allocated|address already in use/i;

/**
 * Runs `attempt` (a docker run or start publishing `port`) until Docker stops saying the port is taken, up to `waitMs`;
 * `cleanup` removes what a refused attempt left. Any other result is returned as is. Still taken: throws PortHeld.
 */
async function whilePortHeld(docker: DockerRunner, port: number, waitMs: number, attempt: () => Promise<DockerResult>, cleanup: () => Promise<unknown>): Promise<DockerResult> {
  const deadline = Date.now() + waitMs;
  for (let result = await attempt(); ; result = await attempt()) {
    if (result.code === 0 || !PORT_IN_USE.test(`${result.stderr}${result.stdout}`)) return result;
    await cleanup();
    if (Date.now() >= deadline) {
      const published = (await docker(["container", "ls", "--filter", `publish=${port}`, "--format", "{{.Names}}"])).stdout.trim().split("\n")[0] ?? "";
      throw new PortHeld(port, published === "" ? "another process" : `container ${published}`, waitMs);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged: the release command.
import { nextRelease, ReleaseCommandFailed, ReleaseCommandUnproven, releaseOptionsProblem, releaseTimeoutAloneProblem, runReleaseCommand, shortReleaseCommand, skippedReleaseLine } from "./local-docker-release.js"; import { recordRelease, type LocalRecordRelease } from "./local-record.js"; import { LocalSecretsNeededError } from "./local-docker-secrets.js"; import { recordedReleaseProvenHere, revisionNamesProvenHere } from "./local-docker-proof.js"; import { isEnvironmentName, isPrintableSecretName, isUncarriedSettingName } from "./environment-name.js"; import { revisionSecretsProven, withReleaseBinding, withSecretsMac } from "./local-revision-mac.js";
/** A record's release field: absent when none is recorded, so a record that never had one is written byte-identically. */
function releaseField(release: LocalRecordRelease | undefined): { readonly release?: LocalRecordRelease } { return release === undefined ? {} : { release }; }
/** A release command failed: the record gains the revision as failed, with why, and nothing else changes (the live revision keeps serving). */
function recordReleaseFailure(root: string, record: LocalDeploymentRecord | undefined, generation: number,
  base: Pick<LocalDeploymentRecord, "name" | "prefix" | "port" | "volume" | "studio" | "runStore" | "postgresContainer" | "environment" | "environmentOf">, entry: LocalRevision): void {
  writeLocalRecord(root, record === undefined ? recordWith(undefined, base, entry, null) : { ...record, revisions: [...record.revisions, entry] }, generation);
}

/**
 * rotate-token only (`same`, local-docker-rotate-token.ts): the live container's platform credential digest, carried to the
 * new container of the same revision unchanged. It is a reserved name, so it is neither a setting nor a secret of the deploy;
 * like a secret it goes on argv by name, its value through docker's own environment. Empty for any other deploy.
 */
function carriedPlatformEnv(options: object, same: boolean): Record<string, string> {
  const value = same && Object.hasOwn(options, "carriedPlatformCredentialDigest")
    ? (options as { readonly carriedPlatformCredentialDigest?: unknown }).carriedPlatformCredentialDigest : undefined;
  return typeof value === "string" ? { [PLATFORM_CREDENTIAL_DIGEST_ENV]: value } : {};
}

/**
 * The secret names the live revision recorded that a new revision's secrets leave out, in record order: names only, from the record.
 * None when nothing is live, or the live revision recorded no environment (or a malformed one, which the deploy does not read here).
 */
function droppedSecretNames(record: LocalDeploymentRecord | undefined, secrets: Readonly<Record<string, string>> | undefined): string[] {
  const live = record === undefined || record.current === null ? undefined : record.revisions.find((item) => item.revision === record.current);
  let recorded: readonly string[];
  try { recorded = live === undefined ? [] : revisionEnvironment(live)?.secrets ?? []; } catch { return []; }
  const next = new Set(recordedEnvironment(undefined, secrets).secrets);
  return recorded.filter((key) => !next.has(key));
}

function envSetSettingsField(revision: LocalRevision | undefined): PropertyDescriptor | undefined {
  if (revision === undefined) return undefined;
  const field = Object.getOwnPropertyDescriptor(revision, "envSetSettings");
  return field === undefined || !Object.hasOwn(field, "value") || field.value === undefined || (Array.isArray(field.value) && field.value.length === 0)
    ? undefined : field;
}

/**
 * The settings set with env set that a plain deploy keeps (or, with `reset`, drops) from the revision it takes its limits from
 * (servedRevisionOf): their names (sorted, never values) and values, less every name this deploy passes itself; undefined when there are
 * none. Revisions recorded before envSetSettings carry nothing. A malformed field fails closed unless `reset`, which needs no values.
 * The record lives in the project, so a cloned repository can carry a planted one: the revision's settings are carried only when it is
 * proven this machine's (revisionNamesProvenHere: its secrets MAC, which binds the sorted settings names and values, verifies under this
 * user's key, and Docker holds the live revision as this project's). Otherwise `notProven` (the revision) and nothing else: neither the
 * values nor the names, which come from the same unproven record, are read or printed. envSetSettings itself is outside the MAC, but a
 * proven revision's list can only select among that revision's own signed settings (revisionEnvSetSettings checks each is one).
 */
async function envSetCarry(record: LocalDeploymentRecord | undefined, projectRoot: string, name: string, env: Readonly<Record<string, string>>,
  secrets: Readonly<Record<string, string>>, reset: boolean, docker: DockerRunner):
  Promise<{ readonly names: string[]; readonly values: Record<string, string>; readonly leftOut: string[]; readonly fromRevision: number; readonly reset: boolean; readonly damaged?: true } | { readonly notProven: number } | undefined> {
  const served = servedRevisionOf(record);
  if (served === undefined) return undefined;
  const field = envSetSettingsField(served);
  if (field === undefined) return undefined;
  // The proof must cover the entry selected from this snapshot, even if the record contains duplicate revision numbers.
  if (record?.revisions.find((entry) => entry.revision === served.revision) !== served ||
      !await revisionNamesProvenHere({ projectRoot, name, revision: served.revision, record, docker })) {
    return { notProven: served.revision };
  }
  let recorded: string[];
  try { recorded = revisionEnvSetSettings(served, name); } catch (error) {
    if (!reset) throw error;
    // --reset-settings gets past a damaged list and says what it dropped (BK2CS-2): its entries when each is a NAME (so printable; the
    // revision is proven above), else none.
    const list: unknown = field.value;
    const nameable = Array.isArray(list) && list.every((key: unknown) => typeof key === "string" && deployEnvNameProblem(key) === undefined);
    const dropped = nameable ? [...new Set(list as string[])].filter((key) => !Object.hasOwn(env, key) && !Object.hasOwn(secrets, key)).sort() : [];
    return nameable && dropped.length === 0 ? undefined : { names: dropped, values: {}, leftOut: [], fromRevision: served.revision, reset, damaged: true };
  }
  const wanted = recorded.filter((key) => !Object.hasOwn(env, key) && !Object.hasOwn(secrets, key)).sort();
  // Even from a proven revision a loader, runtime or connection name is never carried (isUncarriedSettingName); `reset` drops them all anyway.
  const names = reset ? wanted : wanted.filter((key) => !isUncarriedSettingName(key)), leftOut = reset ? [] : wanted.filter((key) => isUncarriedSettingName(key));
  if (wanted.length === 0) return undefined;
  const values = revisionEnvironment(served)!.env; // revisionEnvSetSettings proved every name is one of these settings
  return { names, values: Object.fromEntries(names.map((key) => [key, values[key]!])), leftOut, fromRevision: served.revision, reset };
}

/**
 * The warning a new revision that drops recorded secrets logs before it starts; `unset` when env unset removed them. Names only. The
 * names come from the record, which a cloned repository can carry, so they are printed only when `owned` (revisionNamesProvenHere: the
 * live revision's secrets MAC verifies and Docker holds it as this project's); otherwise the names are withheld and the line says why.
 */
function droppedSecretsWarning(names: readonly string[], from: number, to: number, unset: boolean, owned: boolean): string {
  const one = names.length === 1, list = one ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
  if (!owned) return `Warning: ${names.length} recorded secret${one ? "" : "s"} of revision ${from} ${one ? "is" : "are"} ${unset ? "unset" : "not passed"} now; revision ${to} will run without ${one ? "it" : "them"}. Their names are withheld: revision ${from} is not proven to be written on this machine. Pass --secret NAME for each one to keep.`;
  const head = `Warning: ${list} ${one ? "was a secret" : "were secrets"} of revision ${from} and ${one ? "is" : "are"} ${unset ? "unset" : "not passed"} now; revision ${to} will run without ${one ? "it" : "them"}.`;
  // Only a name shaped like a variable is offered as `--secret NAME`: the record is free text, and this line may be pasted.
  const flags = names.filter((key) => isPrintableSecretName(key)).map((key) => `--secret ${key}`);
  return unset || flags.length === 0 ? head : `${head} Pass ${flags.join(" ")} to keep ${one ? "it" : "them"}.`;
}

/**
 * The provenance refusal an env change meets (refuseUnprovenReuse, "env"), asked on its own: a CLI runs it before it reads or answers
 * from the live revision's recorded environment (an env unset of names the record does not have would otherwise exit 0 from an
 * unproven record). Throws LiveRevisionUnproven (fixed text) when the live revision is not proven this machine's own; resolves when it
 * is, or when there is no live revision to judge (the change itself refuses that). The CLI hands over the record it then answers from
 * (`record`, read once under the deployment's lifecycle lock by withLocalRecordLocked; undefined when that read found no deployment), so
 * the record proven and the record answered from are one read: a record swapped in after the proof is never answered from.
 */
export async function refuseUnprovenLiveEnvChange(options: { readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner; readonly record?: LocalDeploymentRecord | undefined }): Promise<void> {
  const record = Object.hasOwn(options, "record") ? options.record : readLocalRecord(options.projectRoot, options.name);
  const live = record?.revisions.find((item) => item.revision === record.current);
  if (record === undefined || live === undefined) return; // the current entry whatever its recorded status: localDockerEnv answers from it
  await refuseUnprovenReuse(options.docker ?? spawnDocker(), options.projectRoot, options.name, record.prefix, live, "env", undefined, record);
}

/** Docker's answer for a container it does not hold ("No such container", or "No such object" from an older engine). */
const NO_SUCH_CONTAINER = /no such (?:container|object)/iu;

/**
 * Whether the live revision's container is gone, as status reports it ("but its container is missing"): Docker holds neither
 * the recorded managed id nor (when the record names one) the recorded container name. Any other inspect failure (a daemon that
 * does not answer) is not taken for a missing container, so the ownership refusal stands then.
 *
 * `parked` (a deploy): Docker must also hold nothing under the name a same-port rollback parks the boot under
 * (<container>-retired-<first 8 hex of the recorded id>). A container there, the recorded boot or another one, is not a missing
 * boot: the deploy's resume proves it by its full id and labels (refuseUnprovenReuse, "resume") and refuses one that is not this
 * deployment's, as it does for any parked boot.
 */
async function liveContainerGone(docker: DockerRunner, id: unknown, name: unknown, parked = false): Promise<boolean> {
  const gone = async (target: string): Promise<boolean> => {
    try {
      const inspected = await docker(["container", "inspect", "--format", "{{.Id}}", target]);
      return controlField(inspected, "code") !== 0 && NO_SUCH_CONTAINER.test(String(controlField(inspected, "stderr") ?? ""));
    } catch { return false; }
  };
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/u.test(id) || !await gone(id)) return false;
  // A recorded name that is not a plain container name is not handed to Docker: the ownership refusal stands then.
  if (name === undefined) return true;
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(name) && await gone(name) && (!parked || await gone(parkedName(name, id)));
}

/** "Cannot start <name>: the container for revision <n> is missing; nothing changed." The CLI adds the redeploy command status prints. */
function containerMissingMessage(verb: "stop" | "resume", name: string, revision: number): string {
  return `Cannot ${verb === "stop" ? "stop" : "start"} ${name}: the container for revision ${revision} is missing; nothing changed.`;
}

/**
 * A managed stop or start whose live container Docker does not hold (removed by hand): nothing was run, stopped or started, and
 * the record is as it was. A refusal, exit 2, as every LiveRevisionUnproven; `containerMissing` lets the CLI point at a redeploy.
 */
class LiveContainerMissing extends LiveRevisionUnproven {
  readonly containerMissing = true as const;
  constructor(verb: "stop" | "resume", name: string, revision: number) {
    super(containerMissingMessage(verb, name, revision), revision);
    this.name = "LiveContainerMissing";
  }
}

/** The same for an unmanaged deployment: there a missing container is a failure (exit 1), as before. */
export class LocalContainerMissing extends LocalDeployError {
  readonly containerMissing = true as const;
  constructor(verb: "stop" | "resume", name: string, readonly revision: number) {
    super(containerMissingMessage(verb, name, revision));
    this.name = "LocalContainerMissing";
  }
}

/** Gives a docker inspect result's stderr to the unmanaged path's missing-container test. */
export function dockerSaysNoSuchContainer(result: unknown): boolean {
  return NO_SUCH_CONTAINER.test(String(controlField(result, "stderr") ?? ""));
}

function waitRetryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
