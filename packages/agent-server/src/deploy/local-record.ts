// What a local Docker deployment is called and what this machine remembers about it: one concern. Docker
// resources are named `<prefix>-<name>-r<revision>` (containers), `<prefix>-<name>:r<revision>` (images) and
// `<prefix>-<name>-data` (the run store volume shared by every revision) and all carry the same labels, so a
// teardown finds them even without the record. The record and the deployment's token live under the
// project's ignored .omega/deploy/local/<name>/ directory (the token file is 0600).

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEPLOYMENT_NAME_PATTERN, deployEnvNameProblem, isDeploymentEnvironment, isDeploymentName } from "./protocol.js";
import type { SbomSummary } from "./sbom.js";
import type { StopState } from "../serve/revision-control.js";
import { nextRecordEvents, type LocalRecordEvent, type RecordEventMarks } from "./local-docker-events.js";
import { controlEndpoint, controlField, copyActivationReceipt, copyActivationRequest, type ActivationReceipt, type ActivationRequest } from "./revision-control-client.js";
import { step } from "./deployment-step.js";
import { REVISION_CONTROL_DIGEST_ENV, SERVE_TOKEN_ENV } from "../serve/token.js";
import type { Epoch, Fact, RecordState } from "./deployment-authority.js";

export const LOCAL_RECORD_SCHEMA = "omega-local-deployment/1" as const;
export const DEFAULT_RESOURCE_PREFIX = "omega-deploy";
export const LABELS = {
  managed: "org.omega.deploy.managed",
  prefix: "org.omega.deploy.prefix",
  name: "org.omega.deploy.name",
  owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision",
  bundle: "org.omega.deploy.bundle-sha256"
} as const;

export type LocalRevisionStatus = "live" | "replaced" | "failed";

export type LocalRevision = {
  readonly revision: number;
  readonly image: string;
  readonly container: string;
  /** Keyed fingerprint of a BYOC image, bundle and effective local configuration; never secret values. */
  readonly imageConfigSha256?: string;
  readonly createdAt: string;
  readonly status: LocalRevisionStatus;
  /** The dependency image the revision was built FROM, when the project installs anything. */
  readonly dependencies?: LocalRevisionDependencies;
  /** The image's SBOM: the full list is kept in `file`. */
  readonly sbom?: SbomSummary;
  /** `--drain-timeout`: the stop timeout in seconds this revision's container was started with; absent (before it): 30. */
  readonly drainTimeoutS?: number;
  /** `--memory` / `--cpus`: the limits this revision's container was started with; absent (before them): none. */
  readonly resources?: LocalRevisionResources;
  /** The environment this revision's container was started with: settings by name and value, secrets by NAME only. Absent: not recorded. */
  readonly environment?: LocalRevisionEnvironment;
  /** Behind a front: the loopback port this revision's own container publishes (the record's `port` is then the front's). Read only
   * while the record has a front (local-docker-front.ts revisionServePort); absent on every front-less revision. */
  readonly port?: number;
  /** The digest of the code this revision runs (`sha256:<hex>`, see revision-digest.ts); a managed container gets it as OMEGA_DEPLOY_REVISION_DIGEST. Absent: not recorded. */
  readonly codeDigest?: string;
  /** Why a failed revision never served, when the deploy knows: `release command exit <n>` or `release command timed out`. */
  readonly failure?: string;
  /** Read from older records only: when a rollback made this revision live again in place (a rollback records a new revision instead). */
  readonly rolledBackAt?: string;
  /** Read from older records only, with `rolledBackAt`: the revision that was live when that rollback made this one live again. */
  readonly rolledBackFrom?: number;
  /** Set by `env set` / `env unset` (`change: "env"`), `scale` (`change: "scale"`) and `rollback` (`change: "rollback"`): the revision whose
   * image this one was given (the live revision for env set and scale, the rollback's target for a rollback), and which change made this
   * revision. Absent on a deploy's own build. */
  readonly imageOf?: number;
  readonly change?: "env" | "scale" | "rollback";
  /** The settings of `environment.env` set with `omega deploy env set` (sorted names, never values): a plain deploy keeps them as it keeps
   * the limits, unless it passes the name itself or `--reset-settings`; env set/unset writes it, scale and that deploy carry it, a rollback
   * serves its revision's own. Absent (before it, or none): nothing is carried. Read with revisionEnvSetSettings. */
  readonly envSetSettings?: readonly string[];
  /** Its 2 to 16 replica containers; member 0 is `container` on the revision's port. Absent: one replica, those fields (see revisionReplicas). */
  readonly replicas?: readonly LocalReplica[];
  /** Set when a project deploy prunes this revision's image from rollback history or cleans up a failed revision. */
  readonly imageRemoved?: true;
  /** HMAC-SHA256 (hex) by this user's local deploy key over the revision's identity and recorded secret names (local-revision-mac.ts):
   * written with every entry a deploy, env change, scale or rollback writes. Missing or not verifying: the names are unproven. */
  readonly secretsMac?: string;
  /** The sha-256 (hex, releaseCommandSha256) of the release command the record held when this entry was written; absent when it held none.
   * Bound into `secretsMac`: a recorded command re-runs only when the live entry's MAC verifies and this matches the record's command. */
  readonly releaseCommandSha256?: string;
} & ({ readonly source?: "project"; readonly bundleSha256: string; readonly contentSha256: string } | {
  readonly source: "image";
  readonly imageOwnership: "caller";
  readonly bundleSha256?: never;
  readonly contentSha256?: never;
});

/** At most this many replica containers serve one revision. */
export const MAX_REPLICAS = 16;
/** A replica container a cutover or bootstrap starts, by member (0..N-1), its exact Docker id and the loopback port it publishes. */
export interface ReplicaCandidate { readonly member: number; readonly containerId: string; readonly port: number }
/** One of a revision's replica containers: member 0 is the revision's `container`, member i is `<container>-<i>`. */
export interface LocalReplica extends ReplicaCandidate { readonly container: string }

/** A replica or candidate set by member: 1 to 16, members exactly 0..N-1, each id and port used once; anything else is refused. */
function replicaSet<T extends ReplicaCandidate>(value: unknown, what: string): T[] {
  const refuse = (why: string): never => { throw new LocalDeployError(`Invalid ${what} in the local deployment record: ${why}.`); };
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_REPLICAS) refuse(`it must list 1 to ${MAX_REPLICAS} containers`);
  const members = new Set<unknown>(), ids = new Set<unknown>(), ports = new Set<unknown>();
  for (const item of value as unknown[]) {
    const member = controlField(item, "member"), id = controlField(item, "containerId"), port = controlField(item, "port");
    if (typeof member !== "number" || !Number.isInteger(member) || member < 0 || member >= (value as unknown[]).length || members.has(member)) refuse("members must be 0 to N-1, once each");
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || ids.has(id)) refuse("each container id must be a Docker id, used once");
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port)) refuse("each port must be a port, used once");
    members.add(member); ids.add(id); ports.add(port);
  }
  return [...value as T[]].sort((a, b) => a.member - b.member);
}

/** Refuse a revision's replica set unless member 0 is its own container and port and every other member is named `<container>-<i>`. */
function validateReplicas(record: LocalDeploymentRecord): void {
  for (const revision of Array.isArray(record.revisions) ? record.revisions : []) {
    if (!Object.hasOwn(revision, "replicas") || revision.replicas === undefined) continue;
    const set = replicaSet<LocalReplica>(revision.replicas, `replica set of revision ${revision.revision}`);
    // A member's name is fixed by its (unique) member number, so this also refuses a repeated name.
    if (set.some((item) => controlField(item, "container") !== (item.member === 0 ? revision.container : `${revision.container}-${item.member}`)) ||
        set[0]!.port !== ((controlField(revision, "port") as number | undefined) ?? record.port)) throw new LocalDeployError(`Invalid replica names or member 0 port of revision ${revision.revision} in the local deployment record.`);
  }
  const cutover = controlField(record, "pendingCutover"), bootstrap = controlField(record, "pendingBootstrap");
  candidateSet(controlField(cutover, "candidates"), controlField(cutover, "candidateContainerId"), controlField(cutover, "candidatePort"));
  candidateSet(controlField(bootstrap, "candidates"), controlField(bootstrap, "candidateContainerId"), undefined);
}

/** A revision's replicas by member: its recorded set, else one replica from its own fields (with an id only when it is the managed boot). */
export function revisionReplicas(record: LocalDeploymentRecord, revision: LocalRevision): readonly (Omit<LocalReplica, "containerId"> & { readonly containerId?: string })[] {
  if (Object.hasOwn(revision, "replicas") && revision.replicas !== undefined) {
    return replicaSet<LocalReplica>(revision.replicas, "replica set").map(({ member, container, containerId, port }) => ({ member, container, containerId, port }));
  }
  const id = record.current === revision.revision ? controlField(record.managed, "containerId") as string | undefined : undefined;
  return [{ member: 0, container: revision.container, ...(id === undefined ? {} : { containerId: id }), port: (controlField(revision, "port") as number | undefined) ?? record.port }];
}

/** A reservation's candidate set by member, or undefined for none or one (today's reservation). Member 0 is the reserved candidate. */
function candidateSet(given: unknown, id: unknown, port: unknown): ReplicaCandidate[] | undefined {
  if (given === undefined) return undefined;
  const set = replicaSet<ReplicaCandidate>(given, "candidate set").map(({ member, containerId, port }) => ({ member, containerId, port }));
  if (set[0]!.containerId !== id || (port !== undefined && set[0]!.port !== port)) throw new LocalDeployError("Invalid candidate set: member 0 must be the reserved candidate.");
  return set.length === 1 ? undefined : set;
}

/** A revision's recorded environment: sorted setting values and sorted secret names. */
export interface LocalRevisionEnvironment {
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
}

/** What a revision records of its environment: setting values, secret names only; the deployer's own variables never. */
export function recordedEnvironment(env: Readonly<Record<string, string>> | undefined, secrets: Readonly<Record<string, string>> | readonly string[] | undefined): LocalRevisionEnvironment {
  const reserved = new Set([REVISION_CONTROL_DIGEST_ENV, SERVE_TOKEN_ENV]);
  const names = secrets === undefined ? [] : Array.isArray(secrets) ? [...secrets as readonly string[]] : Object.keys(secrets);
  return { env: Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => !reserved.has(key)).sort(([a], [b]) => (a < b ? -1 : 1))),
    secrets: names.filter((key) => !reserved.has(key)).sort() };
}

/** A revision's recorded environment, strictly decoded: undefined when the revision predates the field; a malformed field throws. */
export function revisionEnvironment(revision: LocalRevision): LocalRevisionEnvironment | undefined {
  if (!Object.hasOwn(revision, "environment") || revision.environment === undefined) return undefined;
  const value: unknown = revision.environment;
  const bad = () => new LocalDeployError(`The recorded environment of revision ${revision.revision} is malformed.`);
  if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "env") || !Object.hasOwn(value, "secrets")) throw bad();
  const { env, secrets } = value as { env: unknown; secrets: unknown };
  if (env === null || typeof env !== "object" || Array.isArray(env) || !Object.values(env).every((item) => typeof item === "string")) throw bad();
  if (!Array.isArray(secrets) || !secrets.every((item) => typeof item === "string")) throw bad();
  if (![...Object.keys(env), ...secrets as string[]].every((key) => deployEnvNameProblem(key) === undefined)) throw bad();
  if ((secrets as string[]).some((key) => Object.hasOwn(env, key)) || new Set(secrets as string[]).size !== (secrets as string[]).length) throw bad();
  return { env: { ...(env as Record<string, string>) }, secrets: [...secrets as string[]] };
}

/**
 * A revision's envSetSettings, strictly decoded as own data: [] when absent. Each must be a NAME of its own recorded settings, once;
 * anything else throws (fail closed, so a plain deploy never silently drops a setting a damaged record names; `--reset-settings`
 * is the way past it). revisionEnvironment's decoding is unchanged.
 */
export function revisionEnvSetSettings(revision: LocalRevision, deployment: string): string[] {
  const descriptor = Object.getOwnPropertyDescriptor(revision, "envSetSettings");
  if (descriptor === undefined || (Object.hasOwn(descriptor, "value") && descriptor.value === undefined)) return [];
  const value: unknown = descriptor.value, env = revisionEnvironment(revision)?.env;
  if (!Object.hasOwn(descriptor, "value") || !Array.isArray(value) || env === undefined || new Set(value).size !== value.length ||
      !value.every((name: unknown) => typeof name === "string" && deployEnvNameProblem(name) === undefined && Object.hasOwn(env, name))) {
    throw new LocalEnvSetSettingsMalformed(deployment, revision.revision);
  }
  return [...value as string[]];
}

/** The revision a plain deploy takes the deployment's limits and env-set settings from: the live one, else (none live) the latest that served. */
export function servedRevisionOf(record: LocalDeploymentRecord | undefined): LocalRevision | undefined {
  const revisions = record?.revisions ?? [];
  return revisions.find((item) => item.revision === record?.current) ?? (record?.current == null
    ? [...revisions].reverse().find((item) => item.status !== "failed") : undefined);
}

/** The container limits of a revision, as `docker run --memory` and `--cpus` take them. */
export interface LocalRevisionResources {
  /** A whole number with `b`, `k`, `m` or `g` (`512m`, `2g`). */
  readonly memory?: string;
  /** A decimal above 0 and at most 1000 (`0.5`, `2`). */
  readonly cpus?: number;
}

export interface LocalRevisionDependencies {
  readonly image: string;
  readonly key: string;
  /** True when the image (and so its layers) came from an earlier deploy with the same key. */
  readonly reused: boolean;
  /** How long building it took; null when it was reused. */
  readonly installSeconds: number | null;
}

export interface ManagedRevision {
  readonly containerId: string;
  readonly controlUrl: string;
  readonly receipt: ActivationReceipt;
}
/**
 * The front target a cutover intends to write, recorded before anything is acted on so a crash can be converged from the record.
 * Each write steps the generation by one (the front refuses a generation at or below the one it holds). `fromGeneration` 0 means the
 * deployment has no front yet and this cutover starts its first one.
 */
export interface FrontCutoverTarget {
  readonly fromGeneration: number;
  readonly toGeneration: number;
  readonly fromRevision: number;
  readonly toRevision: number;
}

/** The front a cutover that returned to the previous revision leaves on the record: the front container, the generation its last write used, and the old revision. */
export interface SettledFront {
  readonly containerId: string;
  readonly generation: number;
  readonly targetRevision: number;
}

export interface PendingCutover extends ActivationRequest {
  /** "reserved": the intended front target may or may not have been written. "retargeted": it is confirmed written (front cutovers only). */
  readonly phase: "reserved" | "retargeted";
  /** Set only for a cutover under a front; a record without it reads exactly as before. */
  readonly frontTarget?: FrontCutoverTarget;
  readonly expectedRecordGeneration: number;
  readonly candidateContainerId: string;
  readonly candidatePort?: number;
  /** Every candidate replica (2 to 16), member 0 being `candidateContainerId`; absent: that one candidate. */
  readonly candidates?: readonly ReplicaCandidate[];
  readonly controlUrl: string;
  readonly previous: ManagedRevision;
}

export interface PendingBootstrap {
  readonly revision: number;
  readonly candidateContainerId?: string;
  readonly expectedAdmissionGeneration: number;
  readonly controlPort: number;
  /** Every candidate replica (2 to 16), bound with `candidateContainerId` (member 0); absent: that one candidate. */
  readonly candidates?: readonly ReplicaCandidate[];
}

/** A local deployment's named environment: `environment` (for example `staging`) of the base deployment name `environmentOf`. */
export interface LocalDeploymentEnvironment {
  readonly environment: string;
  readonly environmentOf: string;
}

/** The environment variable that names a deployment's environment inside its container. */
export const DEPLOY_ENVIRONMENT_ENV = "OMEGA_DEPLOY_ENV";

/** The deployment key for `environment` of the base name `base` (`<base>-<environment>`, at most 40 characters); throws `LocalDeployError` on an invalid name. */
export function localDeploymentEnvironmentKey(base: string, environment: string): string {
  if (!isDeploymentEnvironment(environment)) throw new LocalDeployError("Invalid --env-name. Use 1–32 lowercase letters, digits or dashes, starting with a letter.");
  const key = `${base}-${environment}`;
  if (key.length > 40) throw new LocalDeployError(`The --name length (${base.length}) plus the --env-name length (${environment.length}) and a dash exceed 40 characters. Fix: use a shorter --name.`);
  if (!isDeploymentName(base)) throw new LocalDeployError("Invalid --name. Use lowercase letters, digits or dashes, starting with a letter.");
  return key;
}

/** Throws `LocalDeployError` unless the deployment `name` and its stored `record` agree with the `requested` environment (or both have none). */
export function assertLocalDeploymentEnvironment(name: string, record: LocalDeploymentRecord | undefined, requested?: LocalDeploymentEnvironment): void {
  if (requested !== undefined && localDeploymentEnvironmentKey(requested.environmentOf, requested.environment) !== name) {
    throw new LocalDeployError("The deployment key does not match its environment. Fix: use the base name and environment joined by a dash.");
  }
  if (record === undefined || (record.environment === requested?.environment && record.environmentOf === requested?.environmentOf)) return;
  if (requested === undefined && record.environment !== undefined) {
    throw new LocalDeployError(`${name} is the ${record.environment} environment of ${record.environmentOf}. Run again with --name ${record.environmentOf} --env-name ${record.environment}.`);
  }
  throw new LocalDeployError(`${name} is ${record.environment === undefined ? "a deployment without an environment" : `the ${record.environment} environment of ${record.environmentOf}`}. Fix: pick another --name or --env-name.`);
}

function validateLocalDeploymentEnvironment(name: string, record: LocalDeploymentRecord): void {
  const environment = controlField(record, "environment"), base = controlField(record, "environmentOf");
  if (environment === undefined && base === undefined) return;
  if (typeof environment !== "string" || typeof base !== "string" || !isDeploymentEnvironment(environment) || !isDeploymentName(base) || `${base}-${environment}` !== name || !isDeploymentName(name) || record.name !== name) {
    throw new LocalDeployError(`The environment metadata in ${name}'s deployment record does not match its key. Fix: restore the matching deployment record.`);
  }
  const port = controlField(record, "port");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LocalDeployError(`The local port in ${name}'s deployment record is invalid. Fix: restore the matching deployment record.`);
  }
}

export interface LocalDeploymentRecord extends Partial<LocalDeploymentEnvironment> {
  readonly schema: typeof LOCAL_RECORD_SCHEMA;
  readonly name: string;
  readonly prefix: string;
  readonly port: number;
  readonly volume: string;
  readonly studio: boolean;
  /** `--run-store postgres`: the deployment's runs live in the Postgres container named by `postgresContainer`; absent: sqlite on the volume. Never the URL or password. */
  readonly runStore?: "postgres";
  readonly postgresContainer?: string;
  /** The live revision, or null when none is. */
  readonly current: number | null;
  /** Monotonic record authority; legacy records without it start at generation zero. */
  readonly generation?: number;
  /** Last reserved stop/resume sequence, retained even when delivery is unknown. */
  readonly lastOpSeq?: number;
  readonly managed?: ManagedRevision;
  /**
   * The run store's admission generation as last committed, kept when `managed` is dropped (plain deploy, keep-data teardown).
   * A hint: the booting runtime still checks it against the volume. `volumeCreatedAt` is the volume's CreatedAt when the
   * generation was first recorded; a managed deploy refuses when the volume's differs (it was removed or replaced by hand).
   */
  readonly admission?: { readonly generation: number; readonly volumeCreatedAt?: string };
  readonly front?: { readonly containerId: string; readonly network: string; readonly generation: number; readonly targetRevision: number };
  readonly stopped?: StopState;
  /** Uncertain delivery fences resume/deploy; null explicitly clears it on write. */
  readonly pendingDelivery?: { readonly op: "stop" | "resume"; readonly at: string } | null;
  readonly pendingCutover?: PendingCutover;
  readonly pendingBootstrap?: PendingBootstrap;
  /** The previous managed boot a committed cutover retired, kept until its container is removed by this exact id. */
  readonly retiring?: { readonly revision: number; readonly containerId: string; /** All of its replicas' ids, member 0 first, when it ran more than one. */ readonly containerIds?: readonly string[] };
  readonly revisions: readonly LocalRevision[];
  /** The audit events this record has seen written (omega deploy events --local-docker); absent on a record from before them. */
  readonly events?: readonly LocalRecordEvent[];
  /** `--release-command`: what every later deploy, env set and env unset runs in the new image before it takes traffic (scale and a rollback do not). */
  readonly release?: LocalRecordRelease;
  /** `--no-release-command`: the revision whose deploy cleared a recorded release command; dropped when one is recorded again. */
  readonly releaseCleared?: { readonly revision: number };
}

/** A recorded release command: 1 to 4096 characters, its timeout in seconds (1..3600) and when it was given. */
export interface LocalRecordRelease { readonly command: string; readonly timeoutS: number; readonly recordedAt: string }

/** A record's release command, own data only: undefined when absent, inherited or a getter; a malformed value fails closed. */
export function recordRelease(record: unknown): LocalRecordRelease | undefined {
  const field = typeof record === "object" && record !== null ? Object.getOwnPropertyDescriptor(record, "release") : undefined;
  if (field === undefined || !Object.hasOwn(field, "value") || field.value === undefined) return undefined;
  const value: unknown = field.value;
  const own = (key: string): unknown => {
    const found = typeof value === "object" && value !== null && !Array.isArray(value) ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    return found !== undefined && Object.hasOwn(found, "value") ? found.value : undefined;
  };
  const command = own("command"), timeoutS = own("timeoutS"), recordedAt = own("recordedAt");
  if (typeof command !== "string" || command.trim() === "" || command.length > 4096 || typeof timeoutS !== "number" || !Number.isInteger(timeoutS) ||
    timeoutS < 1 || timeoutS > 3600 || typeof recordedAt !== "string" || !Number.isFinite(Date.parse(recordedAt))) throw new LocalDeployError("Invalid release command in the local deployment record.");
  return { command, timeoutS, recordedAt };
}

export class LocalDeployError extends Error {
  constructor(message: string, readonly logs?: string) {
    super(message);
    this.name = "LocalDeployError";
  }
}

/**
 * The refusal of a damaged envSetSettings list: what it says, with `command` as the deploy that gets past it (a CLI passes its own,
 * carrying --project, --prefix and the deploy's other scope flags, as its retry lines do).
 */
export function envSetSettingsMalformedMessage(deployment: string, revision: number,
  command = `omega deploy --local-docker --name ${deployment} --reset-settings`): string {
  return `The settings set with env set recorded on revision ${revision} of ${deployment} are malformed; deploy with ${command} ` +
    "(it drops them; set them again with omega deploy env set).";
}

/** A plain deploy, env set or scale refused because the served revision's envSetSettings list is damaged; `--reset-settings` gets past it. */
export class LocalEnvSetSettingsMalformed extends LocalDeployError {
  constructor(readonly deployment: string, readonly revision: number) {
    super(envSetSettingsMalformedMessage(deployment, revision));
    this.name = "LocalEnvSetSettingsMalformed";
  }
}

export interface LocalNames {
  readonly repository: string;
  readonly volume: string;
  readonly front: string;
  readonly network: string;
  /** Member 0 (the default) is `<repository>-r<revision>`; member i is `<repository>-r<revision>-<i>`. */
  container(revision: number, member?: number): string;
  image(revision: number): string;
}

export function localNames(prefix: string, name: string): LocalNames {
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(prefix)) throw new LocalDeployError(`Resource prefix ${JSON.stringify(prefix)} must be lowercase letters, digits and dashes (at most 30).`);
  if (!DEPLOYMENT_NAME_PATTERN.test(name)) throw new LocalDeployError(`Deployment name ${JSON.stringify(name)} must match ${DEPLOYMENT_NAME_PATTERN}.`);
  const repository = `${prefix}-${name}`;
  return { repository, volume: `${repository}-data`, front: `${repository}-front`, network: `${repository}-net`,
    container: (revision, member = 0) => `${repository}-r${revision}${member === 0 ? "" : `-${member}`}`, image: (revision) => `${repository}:r${revision}` };
}

/** A container's revision and replica member, read from the end of its name (so no deployment name can shift it): `-r<n>` member 0, `-r<n>-<i>` member i. */
export const CONTAINER_REVISION = /-r([1-9][0-9]*)(?:-([1-9][0-9]*))?$/;
export function revisionOf(container: string): { revision: number; member: number } | undefined {
  const match = CONTAINER_REVISION.exec(container), revision = Number(match?.[1]), member = Number(match?.[2] ?? 0);
  return match !== null && Number.isSafeInteger(revision) && member < MAX_REPLICAS ? { revision, member } : undefined;
}

/** A deployment name from a project name: lowercase, dashes for anything else, starting with a letter. */
export function deploymentNameFrom(projectName: string): string {
  const cleaned = projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[^a-z]+/, "");
  return (cleaned === "" ? "omega-project" : cleaned).slice(0, 40).replace(/-+$/, "");
}

/** The labels every resource of a deployment carries, plus any extra (a revision, a bundle digest). */
export function deploymentLabels(prefix: string, name: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { [LABELS.managed]: "local-docker", [LABELS.prefix]: prefix, [LABELS.name]: name, ...extra };
}

/** `--label` arguments for a container or a volume (an image gets its labels from its Dockerfile instead). */
export function labelArgs(prefix: string, name: string, extra: Readonly<Record<string, string>> = {}): string[] {
  return Object.entries(deploymentLabels(prefix, name, extra)).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
}

export function labelFilters(prefix: string, name: string): string[] {
  return ["--filter", `label=${LABELS.prefix}=${prefix}`, "--filter", `label=${LABELS.name}=${name}`];
}

export function recordDirectory(projectRoot: string, name: string): string {
  return path.join(projectRoot, ".omega", "deploy", "local", name);
}

/** What a deploy writes beside the record while it stops a retired revision's container: who stops it, since when, and for how long. */
export interface RetiredStopMarker {
  readonly revision: number; readonly containerId: string; readonly pid: number; readonly startedAt: string; readonly windowS: number;
}

/** The marker's file name in the deployment's record directory. */
export const RETIRED_STOP_MARKER = "retired-stop.json";
/** A marker is a few fields; anything larger is not one. */
const RETIRED_STOP_MARKER_MAX_BYTES = 4096;

/** Records (atomically, owner-only, as the record is written) that this process is stopping the retired container. A
 * failure removes the staged file and throws; the caller decides whether that matters. */
export function writeRetiredStopMarker(projectRoot: string, name: string, marker: RetiredStopMarker): void {
  const file = path.join(recordDirectory(realpathSync(projectRoot), name), RETIRED_STOP_MARKER), staged = `${file}.${process.pid}.tmp`;
  try {
    rmSync(staged, { force: true });
    writeFileSync(staged, `${JSON.stringify(marker)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(staged, file);
  } catch (error) {
    try { rmSync(staged, { force: true, recursive: true }); } catch { /* The original failure is the one to report. */ }
    throw error;
  }
}

/** Forgets the marker once the stop has returned (or failed). */
export function removeRetiredStopMarker(projectRoot: string, name: string): void {
  rmSync(path.join(recordDirectory(realpathSync(projectRoot), name), RETIRED_STOP_MARKER), { force: true });
}

/** The marker as own data with every field well formed, else undefined. Only a regular file of at most 4096 bytes is
 * read, without following a link or waiting on a FIFO: anything else, or a missing, unreadable or malformed marker, is no marker. */
export function readRetiredStopMarker(projectRoot: string, name: string): RetiredStopMarker | undefined {
  let parsed: unknown, fd: number | undefined;
  try {
    fd = openSync(path.join(recordDirectory(realpathSync(projectRoot), name), RETIRED_STOP_MARKER), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const found = fstatSync(fd);
    if (!found.isFile() || found.size > RETIRED_STOP_MARKER_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(RETIRED_STOP_MARKER_MAX_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > RETIRED_STOP_MARKER_MAX_BYTES) return undefined;
    parsed = JSON.parse(buffer.subarray(0, length).toString("utf8"));
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const revision = controlField(parsed, "revision"), containerId = controlField(parsed, "containerId"), pid = controlField(parsed, "pid");
  const startedAt = controlField(parsed, "startedAt"), windowS = controlField(parsed, "windowS");
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 || typeof containerId !== "string" || !/^[0-9a-f]{64}$/.test(containerId) ||
      typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1 || typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt)) ||
      drainTimeoutProblem(windowS) !== undefined) return undefined;
  return { revision, containerId, pid, startedAt, windowS: windowS as number };
}

/** Retained until explicit teardown: crashes and lost records never make this a new namespace. */
export function imageNamespaceClaimed(projectRoot: string, name: string): boolean {
  return existsSync(path.join(recordDirectory(projectRoot, name), "image-claim"));
}

export function claimImageNamespace(projectRoot: string, name: string): void {
  const directory = recordDirectory(realpathSync(projectRoot), name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { writeFileSync(path.join(directory, "image-claim"), "", { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    throw new LocalDeployError("Image deployment namespace is claimed; wait for any active deploy to finish, then teardown first or choose a new name.");
  }
}

export function tokenFileOf(projectRoot: string, name: string): string {
  return path.join(recordDirectory(projectRoot, name), "token");
}

/** The most a deployment's token file may hold to be read (a serve token is far shorter). */
export const LOCAL_TOKEN_FILE_MAX_BYTES = 4096;

/**
 * The deployment's token file, as its text (not trimmed), else undefined. Only a regular file of at most
 * LOCAL_TOKEN_FILE_MAX_BYTES is read: lstat first, so a symlink (to /dev/zero, say), FIFO, device or directory is not opened,
 * then an open that follows no link and waits on no FIFO, and the same checks on the open file. A missing or unreadable file
 * is undefined too, and nothing of its path or content is echoed.
 */
export function readLocalTokenFile(projectRoot: string, name: string): string | undefined {
  const file = tokenFileOf(projectRoot, name);
  let fd: number | undefined;
  try {
    const named = lstatSync(file);
    if (!named.isFile() || named.size > LOCAL_TOKEN_FILE_MAX_BYTES) return undefined;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > LOCAL_TOKEN_FILE_MAX_BYTES || opened.ino !== named.ino || opened.dev !== named.dev) return undefined;
    const buffer = Buffer.alloc(LOCAL_TOKEN_FILE_MAX_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return length > LOCAL_TOKEN_FILE_MAX_BYTES ? undefined : buffer.subarray(0, length).toString("utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function controlCredentialFileOf(projectRoot: string, name: string, revision: number): string {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new LocalDeployError("Invalid control credential revision.");
  return path.join(recordDirectory(projectRoot, name), `control-r${revision}.credential`);
}

export function validControlCredential(credential: string): string {
  if (typeof credential !== "string" || !/^revision-control-[A-Za-z0-9_-]{43}$/.test(credential)) throw new LocalDeployError("Invalid revision control credential.");
  return credential;
}

export function writeControlCredential(projectRoot: string, name: string, revision: number, credential: string): void {
  const file = controlCredentialFileOf(projectRoot, name, revision), directory = path.dirname(file);
  validControlCredential(credential);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  writeFileSync(file, credential, { flag: "wx", mode: 0o600 });
}

export function readControlCredential(projectRoot: string, name: string, revision: number): string | undefined {
  try { return validControlCredential(readFileSync(controlCredentialFileOf(projectRoot, name, revision), "utf8")); }
  catch (error) { if (recordLockErrorCode(error) === "ENOENT") return undefined; throw error; }
}

export function removeControlCredential(projectRoot: string, name: string, revision: number): void {
  rmSync(controlCredentialFileOf(projectRoot, name, revision), { force: true });
}

export function readLocalRecord(projectRoot: string, name: string): LocalDeploymentRecord | undefined {
  const file = path.join(recordDirectory(projectRoot, name), "deployment.json");
  if (!existsSync(file)) return undefined;
  const record = parseRecordJson(readFileSync(file, "utf8"), file);
  // A v3 record is managed recovery authority: legacy readers, and so every legacy writer, refuse it.
  if (controlField(record, "schema") === MANAGED_RECORD_SCHEMA) throw new LocalDeployError(`${file} is a ${MANAGED_RECORD_SCHEMA} record; this legacy path cannot change it.`);
  if (record.schema !== LOCAL_RECORD_SCHEMA) throw new LocalDeployError(`${file} is not a ${LOCAL_RECORD_SCHEMA} record.`);
  validateLocalDeploymentEnvironment(name, record);
  validatePendingFront(record);
  validateReplicas(record);
  return record;
}

/**
 * Refuse a pending cutover whose front fields are corrupt or do not start from the record's front. A reservation without
 * `frontTarget` (every record written before fronts) passes unchanged; its phase must still be "reserved", and the record must
 * have no front (a cutover that ignored a front would retire the revision the front still sends traffic to).
 */
export function validatePendingFront(record: unknown): void {
  const pending = controlField(record, "pendingCutover");
  if (typeof pending !== "object" || pending === null) return;
  const phase = controlField(pending, "phase"), refuse = (): never => { throw new LocalDeployError("Invalid pending front cutover in the local deployment record."); };
  if (!Object.hasOwn(pending as object, "frontTarget")) { if (phase !== "reserved" || controlField(record, "front") !== undefined) refuse(); return; }
  if (phase !== "reserved" && phase !== "retargeted") refuse();
  const target = controlField(pending, "frontTarget");
  const fromGeneration = controlField(target, "fromGeneration"), toGeneration = controlField(target, "toGeneration");
  const fromRevision = controlField(target, "fromRevision"), toRevision = controlField(target, "toRevision");
  const whole = (value: unknown, least: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= least;
  if (!whole(fromGeneration, 0) || !whole(toGeneration, 1) || toGeneration !== fromGeneration + 1 || toGeneration >= Number.MAX_SAFE_INTEGER ||
      !whole(fromRevision, 1) || !whole(toRevision, 1) || fromRevision === toRevision) refuse();
  if (toRevision !== controlField(controlField(pending, "runtime"), "revision") ||
      fromRevision !== controlField(controlField(controlField(controlField(pending, "previous"), "receipt"), "runtime"), "revision")) refuse();
  const front = controlField(record, "front");
  if (fromGeneration === 0 ? front !== undefined
    : controlField(front, "generation") !== fromGeneration || controlField(front, "targetRevision") !== fromRevision) refuse();
}

/** Why a `--drain-timeout` value is refused (a whole number of seconds from 1 to 3600), or undefined. */
export function drainTimeoutProblem(value: unknown): string | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 3600 ? undefined
    : `--drain-timeout must be a whole number of seconds from 1 to 3600, got ${typeof value === "number" ? String(value) : typeof value}.`;
}

const MEMORY_SIZE = /^[1-9][0-9]{0,11}[bkmg]$/i;
/** Why a `--memory` value is refused (a whole number with b, k, m or g, such as 512m or 2g), or undefined. */
export function memoryProblem(value: unknown): string | undefined {
  return typeof value === "string" && MEMORY_SIZE.test(value) ? undefined
    : `--memory must be a whole number with b, k, m or g, such as 512m or 2g, got ${typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : typeof value}.`;
}
/** Why a `--cpus` value is refused (a decimal above 0, at most 1000), or undefined. */
export function cpusProblem(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1000 && /^[0-9]+(\.[0-9]+)?$/.test(String(value)) ? undefined
    : `--cpus must be a decimal above 0 and at most 1000, such as 0.5 or 2, got ${typeof value === "number" ? String(value) : typeof value}.`;
}
/** The first problem with a resources value (own fields only), or undefined. */
export function resourcesProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "Invalid resource limits.";
  if (Object.hasOwn(value, "memory") && memoryProblem((value as LocalRevisionResources).memory) !== undefined) return "Invalid resource limits.";
  if (Object.hasOwn(value, "cpus") && cpusProblem((value as LocalRevisionResources).cpus) !== undefined) return "Invalid resource limits.";
  return undefined;
}
/** A revision's recorded limits (own fields only), or undefined when it has none; a corrupt value fails closed. */
export function revisionResources(revision: LocalRevision | undefined): LocalRevisionResources | undefined {
  if (revision === undefined || !Object.hasOwn(revision, "resources")) return undefined;
  if (resourcesProblem(revision.resources) !== undefined) throw new LocalDeployError("Invalid resource limits in the local deployment record.");
  const found = revision.resources!;
  return { ...(Object.hasOwn(found, "memory") ? { memory: found.memory! } : {}), ...(Object.hasOwn(found, "cpus") ? { cpus: found.cpus! } : {}) };
}

/** The limits a revision serves: `--memory` and `--cpus`, null for a limit that is not set (no limit). */
export interface LocalLimits {
  readonly memory: string | null;
  readonly cpus: number | null;
}
/** A revision's limits as `LocalLimits`, null for each one it does not set. */
export function limitsOf(resources: LocalRevisionResources | undefined): LocalLimits {
  return { memory: resources !== undefined && Object.hasOwn(resources, "memory") ? resources.memory! : null,
    cpus: resources !== undefined && Object.hasOwn(resources, "cpus") ? resources.cpus! : null };
}
/**
 * The deployment's `--drain-timeout`: the one its live revision (else its latest revision that served) was started with,
 * or undefined when that revision has none (30 s). A failed candidate's value never becomes the deployment's; a corrupt value fails closed.
 */
export function recordDrainTimeoutS(record: LocalDeploymentRecord | undefined): number | undefined {
  const revisions = record?.revisions ?? [];
  const served = revisions.find((item) => item.revision === record?.current) ?? (record?.current == null
    ? [...revisions].reverse().find((item) => item.status !== "failed") : undefined);
  if (served === undefined || !Object.hasOwn(served, "drainTimeoutS")) return undefined;
  if (drainTimeoutProblem(served.drainTimeoutS) !== undefined) throw new LocalDeployError("Invalid drain timeout in the local deployment record.");
  return served.drainTimeoutS;
}

/** The deployment's limits: the live revision's (else the latest that served), like `recordDrainTimeoutS`. */
export function recordResources(record: LocalDeploymentRecord | undefined): LocalRevisionResources | undefined {
  const revisions = record?.revisions ?? [];
  const served = revisions.find((item) => item.revision === record?.current) ?? (record?.current == null
    ? [...revisions].reverse().find((item) => item.status !== "failed") : undefined);
  return revisionResources(served);
}

export function localRecordGeneration(record: LocalDeploymentRecord | undefined): number {
  const generation = record !== undefined && Object.hasOwn(record, "generation") ? record.generation : 0;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0 || generation >= Number.MAX_SAFE_INTEGER) {
    throw new LocalDeployError("Invalid local deployment generation.");
  }
  return generation;
}

export function localRecordOpSeq(record: LocalDeploymentRecord | undefined): number {
  const value = record !== undefined && Object.hasOwn(record, "lastOpSeq") ? record.lastOpSeq : 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new LocalDeployError("Invalid local operation sequence.");
  return value;
}

function recordLockErrorCode(error: unknown): string | undefined {
  return error instanceof Error && Object.hasOwn(error, "code") ? (error as NodeJS.ErrnoException).code : undefined;
}

function releaseRecordLock(lock: string, owner: string): void {
  // Remove only the observed incarnation. A concurrent replacement is nonempty, so rmdir refuses it.
  rmSync(path.join(lock, owner), { force: true });
  try { rmdirSync(lock); }
  catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(recordLockErrorCode(error) ?? "")) throw error; }
}

/** The short record lock shared by legacy writers and managed transitions; never await under it. */
export function lockLocalRecord(directory: string): () => void { return acquireRecordLock(directory); }

function acquireRecordLock(directory: string): () => void {
  const lock = path.join(directory, "record-lock");
  const owner = `${process.pid}-${Date.now()}-${randomUUID()}`;
  const staged = `${lock}-${owner}`;
  mkdirSync(staged, { mode: 0o700 });
  try {
    writeFileSync(path.join(staged, owner), "", { flag: "wx", mode: 0o600 });
    // Publish a populated directory atomically: there is never a live holder without its PID marker.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(staged, lock);
        return () => releaseRecordLock(lock, owner);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(recordLockErrorCode(error) ?? "")) throw error;
      }
      let owners: string[];
      try { owners = readdirSync(lock); }
      catch (error) { if (recordLockErrorCode(error) === "ENOENT") continue; throw error; }
      if (owners.length === 0) continue;
      const holder = owners.length === 1 ? /^([1-9]\d*)-\d+-[0-9a-f-]{36}$/.exec(owners[0]!) : null;
      if (holder === null) break;
      try { process.kill(Number(holder[1]), 0); break; }
      catch (error) {
        // EPERM and PID reuse are conservatively live; elapsed time never evicts a live writer.
        if (recordLockErrorCode(error) !== "ESRCH") break;
      }
      releaseRecordLock(lock, owners[0]!);
    }
    throw new LocalDeployError("Local deployment record is locked; retry after its writer finishes.");
  } finally { rmSync(staged, { recursive: true, force: true }); }
}

/** Serialize lifecycle delivery across awaits; the short record lock fences reclamation and release. */
export async function withLocalLifecycle<T>(root: string, name: string, op: "deploy" | "stop" | "resume", run: () => Promise<T>): Promise<T> {
  if (typeof name !== "string") throw new LocalDeployError("Invalid deployment name.");
  localNames(DEFAULT_RESOURCE_PREFIX, name);
  const directory = recordDirectory(realpathSync(root), name), lock = path.join(directory, "lifecycle-lock.json");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const pause = (ms = 50) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const busy = () => new LocalDeployError("Deployment lifecycle busy; retry after the active operation finishes.");
  const mutate = async (action: () => boolean, releasing = false): Promise<boolean> => {
    const until = Date.now() + 5_000;
    let backoff = 50;
    for (;;) {
      let release: (() => void) | undefined;
      try { release = acquireRecordLock(directory); } catch (error) { if (!(error instanceof LocalDeployError)) throw error; }
      if (release) { try { return action(); } finally { release(); } }
      if (!releasing && Date.now() >= until) throw busy();
      await pause(backoff);
      if (releasing) backoff = Math.min(backoff * 2, 1_000);
    }
  };
  const owner = JSON.stringify({ pid: process.pid, startedAt: Date.now(), op, owner: randomUUID() }), until = Date.now() + 5_000;
  while (!await mutate(() => {
    try { writeFileSync(lock, owner, { flag: "wx", mode: 0o600 }); return true; }
    catch (error) { if (recordLockErrorCode(error) !== "EEXIST") throw error; }
    const contents = readFileSync(lock, "utf8");
    let held: unknown, stale = true;
    try { held = JSON.parse(contents); } catch { /* Malformed/ownerless lock, observed under the record lock. */ }
    const pid = controlField(held, "pid");
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
      stale = false; // Age, EPERM and PID reuse never evict a potentially live owner.
      try { process.kill(pid, 0); } catch (error) { stale = recordLockErrorCode(error) === "ESRCH"; }
    }
    if (stale) rmSync(lock);
    return false;
  })) {
    if (Date.now() >= until) throw busy();
    await pause();
  }
  try { return await run(); }
  // Contention cannot abandon a live owner's lock; recheck ownership under the record lock on release.
  finally { await mutate(() => { if (existsSync(lock) && readFileSync(lock, "utf8") === owner) rmSync(lock); return true; }, true); }
}

/**
 * One read of a deployment's record, taken under its lifecycle lock (withLocalLifecycle, as a deploy or an env change takes it), handed
 * to `run`, which proves and answers from THAT read (refuseUnprovenLiveEnvChange and localDockerEnv with `record`). No deploy, env change,
 * stop or resume of this deployment can rewrite the record while `run` holds the lock, and the proof and the answer can no longer see
 * two different records. The lock is released when `run` settles, before anything the caller does next: it is not re-entrant, and the
 * change itself (changeLocalDockerEnv) takes it again. A project with no record of this deployment is answered without the lock (`run`
 * gets undefined), so asking about a deployment that does not exist creates no lock directory in the project.
 */
export async function withLocalRecordLocked<T>(projectRoot: string, name: string, run: (record: LocalDeploymentRecord | undefined) => Promise<T>): Promise<T> {
  if (readLocalRecord(projectRoot, name) === undefined) return run(undefined);
  return withLocalLifecycle(projectRoot, name, "deploy", () => run(readLocalRecord(projectRoot, name)));
}

/** Serialize the generation check and atomic rename across processes; never await under this lock. */
export function writeLocalRecord(projectRoot: string, record: LocalDeploymentRecord, expectedGeneration?: number): void {
  writeRecord(projectRoot, record, expectedGeneration, "keep");
}

/**
 * Keep a built candidate revision's entry as `failed` before its cutover is reserved, so a crash leaves its metadata without
 * publishing it as current. The entry is a placeholder, not a failure: the events report the write that settles it.
 */
export function writeCandidatePlaceholder(projectRoot: string, record: LocalDeploymentRecord, expectedGeneration: number, revision: number): void {
  writeRecord(projectRoot, record, expectedGeneration, "keep", "keep", { placeholder: revision });
}

/** Record a candidate as failed when its placeholder was written but its cutover was not reserved: this write reports the failure. */
export function writeCandidateFailure(projectRoot: string, record: LocalDeploymentRecord, expectedGeneration: number, revision: number): void {
  writeRecord(projectRoot, record, expectedGeneration, "keep", "keep", { settles: revision });
}

/** Forget retired boots only after teardown confirms their removal; the data volume stays untouched. */
export function retireManagedBoots(projectRoot: string, name: string, expectedGeneration: number): void {
  const record = readLocalRecord(projectRoot, name);
  if (!record || localRecordGeneration(record) !== expectedGeneration) throw new LocalDeployError("Stale deployment generation.");
  const next = { ...record, current: null, pendingDelivery: null, revisions: record.revisions.map(item => item.status === "failed" ? item : ({ ...item, status: "replaced" as const })) };
  delete next.managed;
  delete next.front;
  // Teardown removed every labelled container, the retired boot included.
  (next as { retiring?: unknown }).retiring = null;
  // Recheck the captured generation under the lock, then consume its pending authority atomically.
  writeRecord(projectRoot, next, expectedGeneration, "consume");
}

/** The larger of the kept admission generation, the one on the incoming record, and the one `managed` commits. It never decreases: callers write back copies of an older read, so a lower value on the incoming record is stale, not an intent to lower. An invalid value is refused. */
function admissionFor(existing: LocalDeploymentRecord | undefined, record: LocalDeploymentRecord): { generation: number; volumeCreatedAt?: string } | undefined {
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const kept = controlField(controlField(existing, "admission"), "generation");
  const given = Object.hasOwn(record, "admission") ? controlField(controlField(record, "admission"), "generation") : undefined;
  const committed = controlField(controlField(controlField(record, "managed"), "receipt"), "committedAdmissionGeneration");
  if (given !== undefined && !valid(given)) throw new LocalDeployError("Invalid admission generation.");
  // The volume identity is first-write-wins: the kept one stays, and the incoming one only fills a record that has none.
  const keptAt = controlField(controlField(existing, "admission"), "volumeCreatedAt");
  const givenAt = Object.hasOwn(record, "admission") ? controlField(controlField(record, "admission"), "volumeCreatedAt") : undefined;
  if (givenAt !== undefined && (typeof givenAt !== "string" || givenAt === "")) throw new LocalDeployError("Invalid admission volume identity.");
  const volumeCreatedAt = typeof keptAt === "string" && keptAt !== "" ? keptAt : givenAt;
  const all = [kept, given, committed].filter(valid);
  return all.length === 0 ? undefined : { generation: Math.max(...all), ...(volumeCreatedAt === undefined ? {} : { volumeCreatedAt }) };
}

/** Only reservation adds a pending cutover; receipt finalization or explicit boot retirement consumes it. */
function writeRecord(projectRoot: string, record: LocalDeploymentRecord, expectedGeneration: number | undefined,
  pending: "keep" | "reserve" | "consume", bootstrap: "keep" | "reserve" | "consume" = "keep", marks: RecordEventMarks = {}): void {
  if (!Object.hasOwn(record, "name")) throw new LocalDeployError("Missing local deployment name.");
  const directory = recordDirectory(projectRoot, record.name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "deployment.json");
  const release = acquireRecordLock(directory);
  try {
    const existing = readLocalRecord(projectRoot, record.name);
    validateLocalDeploymentEnvironment(record.name, record);
    assertLocalDeploymentEnvironment(record.name, existing, record.environment === undefined ? undefined : { environment: record.environment, environmentOf: record.environmentOf! });
    const generation = localRecordGeneration(existing);
    if (expectedGeneration === undefined && (controlField(existing, "managed") !== undefined || controlField(record, "managed") !== undefined || controlField(existing, "pendingBootstrap") !== undefined ||
        controlField(existing, "front") !== undefined || controlField(record, "front") !== undefined)) {
      throw new LocalDeployError("A managed deployment record changes only under a generation check.");
    }
    if (expectedGeneration !== undefined && generation !== expectedGeneration) {
      throw new LocalDeployError("Stale deployment generation; a later deployment superseded this attempt.");
    }
    const priorSeq = localRecordOpSeq(existing);
    const lastOpSeq = Object.hasOwn(record, "lastOpSeq") ? localRecordOpSeq(record) : priorSeq;
    if (lastOpSeq < priorSeq) throw new LocalDeployError("Local operation sequence cannot decrease.");
    const next: Record<string, unknown> = { ...record, generation: generation + 1, ...(lastOpSeq > 0 ? { lastOpSeq } : {}) };
    const front = controlField(record, "front");
    if (front !== undefined) {
      const containerId = controlField(front, "containerId"), network = controlField(front, "network"), frontGeneration = controlField(front, "generation"), targetRevision = controlField(front, "targetRevision");
      if (typeof containerId !== "string" || !/^[0-9a-f]{64}$/.test(containerId) || network !== localNames(record.prefix, record.name).network ||
          typeof frontGeneration !== "number" || !Number.isSafeInteger(frontGeneration) || frontGeneration < 0 || frontGeneration >= Number.MAX_SAFE_INTEGER ||
          typeof targetRevision !== "number" || !Number.isSafeInteger(targetRevision) || targetRevision < 1) throw new LocalDeployError("Invalid local front identity.");
      const kept = controlField(controlField(existing, "front"), "generation");
      if (typeof kept === "number" && (frontGeneration < kept || (frontGeneration === kept && targetRevision !== controlField(controlField(existing, "front"), "targetRevision")))) {
        throw new LocalDeployError("The front generation only increases, and a new target needs a higher one.");
      }
      next.front = { containerId, network, generation: frontGeneration, targetRevision };
    }
    const admission = admissionFor(existing, record);
    if (admission !== undefined) next.admission = admission;
    else delete next.admission;
    const stopped = controlField(existing, "stopped");
    if (!Object.hasOwn(record, "stopped") && stopped !== undefined) next.stopped = stopped;
    // Like stopped, the retired boot is carried over; only an explicit null (clearRetiring, teardown) drops it.
    if (!Object.hasOwn(record, "retiring")) next.retiring = controlField(existing, "retiring");
    if (next.retiring == null) delete next.retiring;
    if (!Object.hasOwn(record, "pendingDelivery")) next.pendingDelivery = controlField(existing, "pendingDelivery");
    if (next.pendingDelivery === null) delete next.pendingDelivery;
    const held = controlField(existing, "pendingCutover");
    if (pending === "reserve" && held !== undefined) throw new LocalDeployError("Pending cutover must be reconciled first.");
    if (pending === "consume" || (pending === "keep" && held === undefined)) delete next.pendingCutover;
    else if (pending === "keep") next.pendingCutover = held;
    const heldBootstrap = controlField(existing, "pendingBootstrap");
    if ((pending === "reserve" && heldBootstrap !== undefined) || (bootstrap === "reserve" && held !== undefined)) throw new LocalDeployError("Pending authority must be reconciled first.");
    if (bootstrap === "consume" || (bootstrap === "keep" && heldBootstrap === undefined)) delete next.pendingBootstrap;
    else if (bootstrap === "keep") next.pendingBootstrap = heldBootstrap;
    validatePendingFront(next);
    validateReplicas(next as unknown as LocalDeploymentRecord);
    // One replica is written as today's revision fields alone, byte for byte.
    next.revisions = record.revisions.map(({ replicas, ...rest }) => replicas === undefined || replicas.length === 1 ? rest : { ...rest, replicas });
    next.events = nextRecordEvents(existing, next as unknown as LocalDeploymentRecord, new Date().toISOString(), marks);
    // A stale temporary file is removed, never written through (it could be looser, or a link): the record is created 0600, exclusively.
    rmSync(`${file}.tmp`, { force: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${file}.tmp`, file);
  } finally { release(); }
}

/** Reserve before run; the only permitted update binds its previously uncaptured immutable ID. */
export function reservePendingBootstrap(projectRoot: string, next: LocalDeploymentRecord, expectedGeneration: number, input: PendingBootstrap): void {
  if (!Object.hasOwn(next, "name")) throw new LocalDeployError("Missing local deployment name.");
  const revision = controlField(input, "revision"), admission = controlField(input, "expectedAdmissionGeneration"), port = controlField(input, "controlPort"), id = controlField(input, "candidateContainerId");
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(controlField(next, "revisions")) || !(controlField(next, "revisions") as unknown[]).some(item => controlField(item, "revision") === revision) ||
      typeof admission !== "number" || !Number.isSafeInteger(admission) || admission < 0 || admission >= Number.MAX_SAFE_INTEGER ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || (id !== undefined && (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)))) throw new LocalDeployError("Invalid bootstrap reservation.");
  const candidates = candidateSet(controlField(input, "candidates"), id, undefined);
  const pendingBootstrap: PendingBootstrap = { revision, expectedAdmissionGeneration: admission, controlPort: port, ...(typeof id === "string" ? { candidateContainerId: id } : {}),
    ...(candidates === undefined ? {} : { candidates }) };
  const held = controlField(readLocalRecord(projectRoot, next.name), "pendingBootstrap") as PendingBootstrap | undefined;
  if (held && (held.candidateContainerId !== undefined || id === undefined || held.revision !== revision || held.expectedAdmissionGeneration !== admission || held.controlPort !== port)) throw new LocalDeployError("Pending bootstrap must be reconciled first.");
  writeRecord(projectRoot, { ...next, pendingBootstrap }, expectedGeneration, "keep", "reserve");
}

/** Record the image removals planned for a successful cutover. */
export function markRemovedRevisionImages(record: LocalDeploymentRecord, removedImages: ReadonlySet<number>): LocalDeploymentRecord {
  return removedImages.size === 0 ? record : { ...record, revisions: record.revisions.map((item) =>
    removedImages.has(item.revision) ? { ...item, imageRemoved: true } : item) };
}

/**
 * A validated receipt publishes authority; independently proven death only clears the reservation. A dead boot that had
 * committed (its receipt was read before a later check failed), or a run store observed at a later generation, still moved the
 * volume's admission generation: `observedAdmissionGeneration` keeps the record's generation in step with it. It only raises
 * the kept generation (admissionFor takes the larger), never lowers it.
 */
export function consumePendingBootstrap(projectRoot: string, name: string, expectedGeneration: number, givenReceipt?: ActivationReceipt, deadId?: string, neverStarted = false,
  observedAdmissionGeneration?: number, removedImages?: ReadonlySet<number>, front?: LocalDeploymentRecord["front"]): void {
  const record = readLocalRecord(projectRoot, name), pending = controlField(record, "pendingBootstrap") as PendingBootstrap | undefined;
  if (!record || !pending || localRecordGeneration(record) !== expectedGeneration) throw new LocalDeployError("Stale bootstrap reservation.");
  if (observedAdmissionGeneration !== undefined && (!Number.isSafeInteger(observedAdmissionGeneration) || observedAdmissionGeneration < 0)) {
    throw new LocalDeployError("Invalid admission generation.");
  }
  let next: LocalDeploymentRecord = record;
  if (observedAdmissionGeneration !== undefined) {
    const keptAt = controlField(controlField(record, "admission"), "volumeCreatedAt");
    next = { ...record, admission: typeof keptAt === "string" ? { generation: observedAdmissionGeneration, volumeCreatedAt: keptAt } : { generation: observedAdmissionGeneration } };
  }
  if (givenReceipt !== undefined) {
    const identity = controlField(givenReceipt, "runtime"), operation = controlField(givenReceipt, "operationId"), committed = controlField(givenReceipt, "committedAdmissionGeneration");
    // A boot whose revision the admission row already names self-activates `restart-<incarnation>`, at one above the reserved
    // generation or (when the record fell behind the volume) higher: either is its own receipt, bound to the reserved container.
    const restart = operation === `restart-${controlField(identity, "incarnation")}` && typeof committed === "number" && committed > pending.expectedAdmissionGeneration;
    const receipt = copyActivationReceipt(givenReceipt, copyActivationRequest({ runtime: identity,
      operationId: restart ? operation : `bootstrap-${controlField(identity, "incarnation")}`,
      expectedAdmissionGeneration: restart && typeof committed === "number" ? committed - 1 : pending.expectedAdmissionGeneration }));
    if (!pending.candidateContainerId || receipt.runtime.deploymentId !== name || receipt.runtime.revision !== pending.revision) throw new LocalDeployError("Invalid bootstrap receipt.");
    next = { ...record, current: pending.revision, managed: { containerId: pending.candidateContainerId, controlUrl: `http://127.0.0.1:${pending.controlPort}`, receipt },
      ...(front === undefined ? {} : { front }),
      revisions: record.revisions.map((item): LocalRevision => ({ ...item, status: item.revision === pending.revision ? "live" : item.status === "live" ? "replaced" : item.status })) };
    if (removedImages !== undefined) next = markRemovedRevisionImages(next, removedImages);
  } else if (neverStarted) {
    // docker run failed before any container was bound: nothing could have started or committed admission.
    if (pending.candidateContainerId !== undefined) throw new LocalDeployError("Bootstrap death is unproven.");
  } else if (deadId === undefined || deadId !== pending.candidateContainerId) throw new LocalDeployError("Bootstrap death is unproven.");
  writeRecord(projectRoot, next, expectedGeneration, "keep", "consume");
}

/** A cutover names the boot it retires; one still recorded must be removed first, by the deploy's reclaim before it builds. */
function refuseRetiring(record: LocalDeploymentRecord | undefined): void {
  const retiring = controlField(record, "retiring");
  if (retiring === undefined) return;
  throw new LocalDeployError(`Retired boot ${String(controlField(retiring, "containerId"))} is still recorded; the next deploy removes it before another cutover.`);
}

/** Reserve without publishing traffic. The writer rechecks this snapshot's generation under its lock. */
export function reservePendingCutover(projectRoot: string, name: string, expectedGeneration: number,
  request: ActivationRequest, candidateContainerId: string, controlUrl: string, candidatePort?: number, frontTarget?: FrontCutoverTarget, candidateReplicas?: readonly ReplicaCandidate[]): void {
  const ack = copyActivationRequest(request);
  const record = readLocalRecord(projectRoot, name);
  if (!record || localRecordGeneration(record) !== expectedGeneration) throw new LocalDeployError("Stale deployment generation.");
  if (controlField(record, "pendingCutover") !== undefined) throw new LocalDeployError("Pending cutover must be reconciled first.");
  const previous = controlField(record, "managed") as ManagedRevision | undefined;
  if (!previous || previous.receipt.committedAdmissionGeneration !== ack.expectedAdmissionGeneration ||
      previous.receipt.runtime.deploymentId !== name || previous.receipt.runtime.revision !== record.current) throw new LocalDeployError("Stale admission generation or managed identity.");
  // A later revision, or (a rollback) an earlier one that served before and was replaced; never the current one.
  const servedBefore = record.revisions.some((item) => item.revision === ack.runtime.revision && item.status === "replaced");
  if (ack.runtime.deploymentId !== name || (ack.runtime.revision <= (record.current ?? 0) && !servedBefore) || ack.runtime.revision === record.current ||
      !/^[0-9a-f]{64}$/.test(candidateContainerId)) throw new LocalDeployError("Invalid candidate identity.");
  if (candidatePort !== undefined && (!Number.isInteger(candidatePort) || candidatePort < 1 || candidatePort > 65535)) throw new LocalDeployError("Invalid candidate port.");
  // After the request's own checks, so a stale request still reports what made it stale.
  refuseRetiring(record);
  const candidates = candidateSet(candidateReplicas, candidateContainerId, candidatePort);
  const pendingCutover: PendingCutover = { ...ack, phase: "reserved", expectedRecordGeneration: expectedGeneration,
    candidateContainerId, ...(candidatePort === undefined ? {} : { candidatePort }), ...(candidates === undefined ? {} : { candidates }), controlUrl: controlEndpoint(controlUrl), previous,
    // Written with the reservation, before any front is touched: the rule is in the record before it is acted on.
    ...(frontTarget === undefined ? {} : { frontTarget: { fromGeneration: controlField(frontTarget, "fromGeneration") as number, toGeneration: controlField(frontTarget, "toGeneration") as number,
      fromRevision: controlField(frontTarget, "fromRevision") as number, toRevision: controlField(frontTarget, "toRevision") as number } }) };
  writeRecord(projectRoot, { ...record, pendingCutover }, expectedGeneration, "reserve");
}

/** Publish only the exact reserved operation's confirmed receipt; no network await holds the lock. */
export function commitPendingCutover(projectRoot: string, next: LocalDeploymentRecord, expectedGeneration: number, givenReceipt: ActivationReceipt): void {
  if (!Object.hasOwn(next, "name")) throw new LocalDeployError("Missing local deployment name.");
  const updated = { ...next };
  delete (updated as { pendingCutover?: PendingCutover }).pendingCutover;
  const current = readLocalRecord(projectRoot, updated.name);
  const pending = controlField(current, "pendingCutover") as PendingCutover | undefined;
  if (!pending || localRecordGeneration(current) !== expectedGeneration) throw new LocalDeployError("Stale deployment generation or missing pending cutover.");
  refuseRetiring(current);
  const frontTarget = controlField(pending, "frontTarget");
  // Only a front cutover keeps its candidate under a restart policy before the commit, so only it may commit by a restart receipt.
  const receipt = (frontTarget === undefined ? undefined : candidateRestartReceipt(givenReceipt, pending)) ?? copyActivationReceipt(givenReceipt, pending);
  if (frontTarget !== undefined) {
    // Authority and the front move together: the committed record names the front generation and revision that now serve. A restore
    // after a partial rollback leaves the front above the reserved generation, so the generation may exceed it, never fall short.
    const front = controlField(updated, "front"), written = controlField(front, "generation");
    if (typeof written !== "number" || written < (controlField(frontTarget, "toGeneration") as number) || controlField(front, "targetRevision") !== controlField(frontTarget, "toRevision")) {
      throw new LocalDeployError("A front cutover commits only with the front recorded at its new target.");
    }
  }
  if (controlField(updated, "current") !== receipt.runtime.revision || updated.name !== receipt.runtime.deploymentId) throw new LocalDeployError("Invalid candidate record.");
  // The same write that moves authority names the previous boot (every replica of it), so a deployer killed before removing it cannot leak it.
  const retired = pending.previous.receipt.runtime.revision, old = current!.revisions.find((item) => item.revision === retired);
  const ids = [...new Set([pending.previous.containerId, ...(old === undefined ? [] : revisionReplicas(current!, old)).flatMap((item) => item.containerId ?? [])])];
  writeRecord(projectRoot, { ...updated, managed: {
    containerId: pending.candidateContainerId, controlUrl: pending.controlUrl, receipt
  }, retiring: { revision: retired, containerId: pending.previous.containerId, ...(ids.length > 1 ? { containerIds: ids } : {}) } }, expectedGeneration, "consume");
}

/**
 * The reserved candidate's own restart receipt, or undefined when `given` is not one: same deployment and revision as the reserved
 * request, a new incarnation, `restart-<incarnation>`, committed after the generation the reserved activation committed. A boot
 * self-activates on restart only while the admission row names its own revision, so this proves the reserved CAS was the
 * candidate's (front cutovers keep the candidate under a restart policy from the port hand-off; see revision-cutover.ts).
 */
function candidateRestartReceipt(given: unknown, pending: PendingCutover): ActivationReceipt | undefined {
  try {
    const request = copyActivationRequest(pending);
    const committed = controlField(given, "committedAdmissionGeneration");
    if (typeof committed !== "number" || !Number.isSafeInteger(committed) || committed <= request.expectedAdmissionGeneration + 1) return undefined;
    const runtime = copyActivationRequest({ operationId: "restart", runtime: controlField(given, "runtime"), expectedAdmissionGeneration: committed - 1 }).runtime;
    if (runtime.deploymentId !== request.runtime.deploymentId || runtime.revision !== request.runtime.revision || runtime.incarnation === request.runtime.incarnation) return undefined;
    return copyActivationReceipt(given, { operationId: `restart-${runtime.incarnation}`, runtime, expectedAdmissionGeneration: committed - 1 });
  } catch { return undefined; }
}

/**
 * Release a first-front reservation whose candidate failed after the port hand-off, once that candidate is proven dead. Its
 * activation committed `committed` on the volume: the kept admission generation rises to it, and the record's current (the
 * previous revision) comes back as a second bootstrap at that generation (restorePreviousBoot).
 */
export function releaseHandedOffCutover(projectRoot: string, name: string, expectedGeneration: number, givenRequest: ActivationRequest,
  deadId: string, committed: number): void {
  const request = copyActivationRequest(givenRequest);
  const record = readLocalRecord(projectRoot, name), pending = controlField(record, "pendingCutover") as PendingCutover | undefined;
  if (!record || !pending || localRecordGeneration(record) !== expectedGeneration || pending.candidateContainerId !== deadId ||
      controlField(pending, "frontTarget") === undefined || JSON.stringify(copyActivationRequest(pending)) !== JSON.stringify(request) ||
      !Number.isSafeInteger(committed) || committed <= request.expectedAdmissionGeneration) throw new LocalDeployError("Stale handed-off cutover.");
  writeRecord(projectRoot, { ...record, admission: { generation: committed } }, expectedGeneration, "consume");
}

/** Record that the reserved front target is confirmed written; only this reservation moves, and only from "reserved". */
export function markFrontRetargeted(projectRoot: string, name: string, expectedGeneration: number, givenRequest: ActivationRequest): void {
  const request = copyActivationRequest(givenRequest);
  const directory = recordDirectory(projectRoot, name), file = path.join(directory, "deployment.json");
  const release = acquireRecordLock(directory);
  try {
    const record = readLocalRecord(projectRoot, name);
    const pending = controlField(record, "pendingCutover") as PendingCutover | undefined;
    if (!record || !pending || controlField(pending, "frontTarget") === undefined || controlField(pending, "phase") !== "reserved" || localRecordGeneration(record) !== expectedGeneration ||
        JSON.stringify(copyActivationRequest(pending)) !== JSON.stringify(request)) throw new LocalDeployError("Stale front retarget mark.");
    const next = { ...record, generation: expectedGeneration + 1, pendingCutover: { ...pending, phase: "retargeted" as const } };
    // A stale temporary file is removed, never written through (it could be looser, or a link): the record is created 0600, exclusively.
    rmSync(`${file}.tmp`, { force: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${file}.tmp`, file);
  } finally { release(); }
}

/** Forget the retired boot only after Docker confirmed its exact id gone: a generation and id CAS. */
export function clearRetiring(projectRoot: string, name: string, expectedGeneration: number, containerId: string): void {
  const record = readLocalRecord(projectRoot, name);
  if (!record || localRecordGeneration(record) !== expectedGeneration || controlField(controlField(record, "retiring"), "containerId") !== containerId) {
    throw new LocalDeployError("Stale retired boot.");
  }
  writeRecord(projectRoot, { ...record, retiring: null } as unknown as LocalDeploymentRecord, expectedGeneration, "keep");
}

/**
 * Put on `next` the front a released reservation leaves, so the release and the settled front are one atomic write. A front-less
 * reservation takes no front argument and its record keeps what it had. A front reservation that returned to the previous revision
 * takes the front aimed back at that revision, at a generation no lower than the one it started from and, once the retarget was
 * confirmed written, above the new target's; a first front (generation 0) settles with no front at all.
 */
function settleFront(next: { front?: unknown }, record: LocalDeploymentRecord, pending: PendingCutover, given: SettledFront | undefined): void {
  const target = controlField(pending, "frontTarget");
  const refuse = (): never => { throw new LocalDeployError("A front cutover settles only with the front back on the previous revision, above every generation it wrote."); };
  if (target === undefined) { if (given !== undefined) refuse(); return; }
  const fromGeneration = controlField(target, "fromGeneration") as number, toGeneration = controlField(target, "toGeneration") as number;
  if (fromGeneration === 0 || given === undefined) { if (fromGeneration !== 0 || given !== undefined) refuse(); return; }
  const containerId = controlField(given, "containerId"), generation = controlField(given, "generation"), targetRevision = controlField(given, "targetRevision");
  const floor = controlField(pending, "phase") === "retargeted" ? toGeneration + 1 : fromGeneration;
  if (typeof containerId !== "string" || !/^[0-9a-f]{64}$/.test(containerId) || typeof generation !== "number" || !Number.isSafeInteger(generation) ||
      generation < floor || generation >= Number.MAX_SAFE_INTEGER || targetRevision !== controlField(target, "fromRevision")) refuse();
  next.front = { containerId, network: localNames(record.prefix, record.name).network, generation, targetRevision };
}

/** Consume only this reservation after the live previous boot's fenced compensation receipt. A front reservation also takes the
 * front its plan settled (see settleFront), written in the same rename. */
export function restorePendingCutover(projectRoot: string, name: string, expectedGeneration: number,
  givenRequest: ActivationRequest, givenReceipt: ActivationReceipt, givenFront?: SettledFront): void {
  const request = copyActivationRequest(givenRequest);
  const directory = recordDirectory(projectRoot, name), file = path.join(directory, "deployment.json");
  const release = acquireRecordLock(directory);
  try {
    const record = readLocalRecord(projectRoot, name);
    const pending = controlField(record, "pendingCutover") as PendingCutover | undefined;
    if (!record || !pending || localRecordGeneration(record) !== expectedGeneration ||
        JSON.stringify(copyActivationRequest(pending)) !== JSON.stringify(request) ||
        record.current !== pending.previous.receipt.runtime.revision ||
        JSON.stringify(record.managed) !== JSON.stringify(pending.previous)) throw new LocalDeployError("Stale pending compensation.");
    const receipt = copyActivationReceipt(givenReceipt, { ...request, runtime: pending.previous.receipt.runtime,
      expectedAdmissionGeneration: request.expectedAdmissionGeneration + 1 });
    const next = { ...record, generation: expectedGeneration + 1, managed: { ...pending.previous, receipt } };
    const kept = admissionFor(record, next);
    if (kept !== undefined) (next as { admission?: unknown }).admission = kept;
    settleFront(next as { front?: unknown }, record, pending, givenFront);
    delete next.pendingCutover;
    // Releasing the reservation settles its candidate as failed: the events report it here, as writeRecord does for its writes.
    (next as { events?: unknown }).events = nextRecordEvents(record, next as LocalDeploymentRecord, new Date().toISOString());
    // A stale temporary file is removed, never written through (it could be looser, or a link): the record is created 0600, exclusively.
    rmSync(`${file}.tmp`, { force: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${file}.tmp`, file);
  } finally { release(); }
}

/** Consume only this reservation when its proven-dead candidate never committed: the live previous boot still reports
 * the receipt this reservation captured, so authority never moved and nothing needs compensating. A previous container
 * that Docker restarted as a new incarnation passes its `restart-<incarnation>` receipt, committed after the
 * generation the reservation expected; the record then keeps that receipt. A front reservation also takes the front its plan
 * settled (see settleFront), written in the same rename. */
export function abandonPendingCutover(projectRoot: string, name: string, expectedGeneration: number,
  givenRequest: ActivationRequest, givenRestart?: ActivationReceipt, givenFront?: SettledFront): void {
  const request = copyActivationRequest(givenRequest);
  let restart: ActivationReceipt | undefined;
  if (givenRestart !== undefined) {
    const runtime = copyActivationRequest({ operationId: "restart", runtime: controlField(givenRestart, "runtime"), expectedAdmissionGeneration: 0 }).runtime;
    const committed = controlField(givenRestart, "committedAdmissionGeneration");
    if (typeof committed !== "number" || !Number.isSafeInteger(committed) || committed <= request.expectedAdmissionGeneration) throw new LocalDeployError("Stale pending abandonment.");
    restart = copyActivationReceipt(givenRestart, { operationId: `restart-${runtime.incarnation}`, runtime, expectedAdmissionGeneration: committed - 1 });
  }
  const directory = recordDirectory(projectRoot, name), file = path.join(directory, "deployment.json");
  const release = acquireRecordLock(directory);
  try {
    const record = readLocalRecord(projectRoot, name);
    const pending = controlField(record, "pendingCutover") as PendingCutover | undefined;
    if (!record || !pending || localRecordGeneration(record) !== expectedGeneration ||
        JSON.stringify(copyActivationRequest(pending)) !== JSON.stringify(request) ||
        record.current !== pending.previous.receipt.runtime.revision ||
        JSON.stringify(record.managed) !== JSON.stringify(pending.previous) ||
        (restart !== undefined && (restart.runtime.deploymentId !== name || restart.runtime.revision !== record.current ||
          restart.runtime.incarnation === pending.previous.receipt.runtime.incarnation))) throw new LocalDeployError("Stale pending abandonment.");
    const next = { ...record, generation: expectedGeneration + 1, managed: restart === undefined ? pending.previous : { ...pending.previous, receipt: restart } };
    const kept = admissionFor(record, next);
    if (kept !== undefined) (next as { admission?: unknown }).admission = kept;
    settleFront(next as { front?: unknown }, record, pending, givenFront);
    delete next.pendingCutover;
    // Releasing the reservation settles its candidate as failed: the events report it here, as writeRecord does for its writes.
    (next as { events?: unknown }).events = nextRecordEvents(record, next as LocalDeploymentRecord, new Date().toISOString());
    // A stale temporary file is removed, never written through (it could be looser, or a link): the record is created 0600, exclusively.
    rmSync(`${file}.tmp`, { force: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${file}.tmp`, file);
  } finally { release(); }
}

export function removeLocalRecord(projectRoot: string, name: string): void {
  const directory = recordDirectory(projectRoot, name);
  if (!existsSync(directory)) return;
  const release = acquireRecordLock(directory);
  try {
    let bytes: Buffer | undefined;
    try { bytes = readFileSync(path.join(directory, "deployment.json")); }
    catch (error) { if (recordLockErrorCode(error) !== "ENOENT") throw error; }
    // Managed history and its tombstone outlive every legacy or ordinary removal, including a remover paused before import.
    if (bytes !== undefined && isManagedRecord(bytes)) throw new LocalDeployError("Managed deployment history is retained; a legacy remover cannot delete it.");
    rmSync(directory, { recursive: true, force: true });
  } finally { release(); }
}

// ---- Managed recovery record (R02): the sole host authority codec. ----
export const MANAGED_RECORD_SCHEMA = "omega-local-deployment/3" as const;
/** Ordinary metadata is a projection beside the authority; only the ordinary writer changes it. */
export interface ManagedRecordFile { readonly schema: typeof MANAGED_RECORD_SCHEMA; readonly authority: RecordState; readonly ordinary: Fact | null }
const AUTHORITY_KEYS = ["h", "fence", "scope", "phase", "mode", "epoch", "admission", "active", "launch", "request", "requests", "receipts",
  "slots", "purpose", "history", "usedKeys", "legacy", "seal", "certificate", "last"] as const;
const SECRET = /revision-control-[A-Za-z0-9_-]{43}/;

// Plain JSON data only: no raw credential anywhere, keys included.
function plainData(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return true;
  if (typeof value === "string") return !SECRET.test(value);
  if (typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
  return Reflect.ownKeys(value).every(key => {
    if (Array.isArray(value) && key === "length") return true;
    const d = Object.getOwnPropertyDescriptor(value, key)!;
    return typeof key === "string" && key !== "__proto__" && !SECRET.test(key) && d.enumerable === true && "value" in d && plainData(d.value);
  });
}

/** Decoded schema, not a substring; unreadable bytes that mention v3 are conservatively managed. */
export function isManagedRecord(bytes: Uint8Array): boolean {
  const text = Buffer.from(bytes).toString("utf8");
  try { return controlField(JSON.parse(text), "schema") === MANAGED_RECORD_SCHEMA; } catch { return text.includes(MANAGED_RECORD_SCHEMA); }
}

/** Canonical bytes: fixed top-level and authority key order, nested data exactly as the reducer produced it. */
export function encodeManagedRecord(file: ManagedRecordFile): string {
  const authority = controlField(file, "authority"), ordinary = controlField(file, "ordinary") ?? null;
  if (controlField(file, "schema") !== MANAGED_RECORD_SCHEMA || authority === null || typeof authority !== "object" ||
      Reflect.ownKeys(authority).length !== AUTHORITY_KEYS.length || !AUTHORITY_KEYS.every(k => Object.hasOwn(authority, k)) ||
      !plainData(authority) || !plainData(ordinary) || (ordinary !== null && (typeof ordinary !== "object" || Array.isArray(ordinary)))) {
    throw new LocalDeployError("Invalid managed deployment record.");
  }
  const a = authority as RecordState;
  // The reducer is the only validator: a valid authority answers a no-evidence receipt-unknown probe UNCHANGED.
  const probe = step(a, { h: a.h, fence: a.fence, scope: a.scope, pass: "codec-probe", kind: "receipt-unknown", evidence: {} });
  if (probe.status !== "UNCHANGED" || a.scope !== a.epoch.deployment || a.slots.some((s, i) => i > 0 && !(a.slots[i - 1]!.plan.key < s.plan.key))) throw new LocalDeployError("Invalid managed deployment record.");
  const ordered = Object.fromEntries(AUTHORITY_KEYS.map(k => [k, Reflect.get(a, k)]));
  return `${JSON.stringify({ schema: MANAGED_RECORD_SCHEMA, authority: ordered, ordinary }, null, 2)}\n`;
}

/** Strict decode: exact keys, reducer-valid authority and canonical bytes; anything else is refused, never repaired. */
export function decodeManagedRecord(text: string): ManagedRecordFile {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new LocalDeployError("Unreadable managed deployment record."); }
  const schema = controlField(parsed, "schema");
  if (schema !== MANAGED_RECORD_SCHEMA) {
    throw new LocalDeployError(schema === LOCAL_RECORD_SCHEMA ? "Legacy deployment record needs a gated import first." : "Not a managed deployment record.");
  }
  if (parsed === null || typeof parsed !== "object" || Object.keys(parsed).length !== 3) throw new LocalDeployError("Invalid managed deployment record.");
  const file = parsed as ManagedRecordFile;
  if (encodeManagedRecord(file) !== text) throw new LocalDeployError("Non-canonical managed deployment record.");
  return file;
}

/** Typed facts decoded from a schema-1 record. Fields absent from the bytes stay absent; nothing here is a receipt or request. */
export interface LegacySource {
  readonly schema: 1; readonly digest: string; readonly epoch: Epoch; readonly recordRevision: number; readonly checkpointGeneration: number;
  readonly ids: readonly string[]; readonly pendingBootstrap?: PendingBootstrap;
}
const containerId = (value: unknown): string => {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new LocalDeployError("Invalid legacy container identity.");
  return value;
};
const admissionFloor = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new LocalDeployError("Invalid legacy admission generation.");
  return value;
};

/** The legacy `generation` is the host record revision H, never Studio admission G. */
export function decodeLegacyRecord(bytes: Uint8Array, epoch: Epoch): LegacySource {
  let record: unknown;
  try { record = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { throw new LocalDeployError("Unreadable legacy deployment record."); }
  if (controlField(record, "schema") !== LOCAL_RECORD_SCHEMA) throw new LocalDeployError("Not a legacy deployment record.");
  const legacy = record as LocalDeploymentRecord, field = (v: unknown, k: string) => controlField(v, k);
  // Exact names when present: the anchor must be this record's deployment and data volume.
  for (const [k, expected] of [["name", epoch.deployment], ["volume", epoch.volume]] as const) {
    if (field(legacy, k) !== undefined && field(legacy, k) !== expected) throw new LocalDeployError(`Legacy record ${k} does not match the allocation anchor.`);
  }
  const ids = new Set<string>(), floors = [0];
  const managed = field(legacy, "managed"), cutover = field(legacy, "pendingCutover"), front = field(legacy, "front"), pending = field(legacy, "pendingBootstrap");
  // The managed record holds one container per revision: a replica set is refused, never imported as its member 0 alone.
  const revisions = field(legacy, "revisions");
  if ((Array.isArray(revisions) && revisions.some((item) => field(item, "replicas") !== undefined)) || field(cutover, "candidates") !== undefined ||
      field(pending, "candidates") !== undefined || field(field(legacy, "retiring"), "containerIds") !== undefined) throw new LocalDeployError("A legacy record with replica sets cannot be imported.");
  if (managed !== undefined) {
    ids.add(containerId(field(managed, "containerId")));
    floors.push(admissionFloor(field(field(managed, "receipt"), "committedAdmissionGeneration")));
  }
  if (cutover !== undefined) {
    const previous = field(cutover, "previous");
    ids.add(containerId(field(cutover, "candidateContainerId"))).add(containerId(field(previous, "containerId")));
    floors.push(admissionFloor(field(cutover, "expectedAdmissionGeneration")), admissionFloor(field(field(previous, "receipt"), "committedAdmissionGeneration")));
  }
  if (front !== undefined) ids.add(containerId(field(front, "containerId")));
  const retiring = field(legacy, "retiring");
  if (retiring !== undefined) ids.add(containerId(field(retiring, "containerId")));
  let pendingBootstrap: PendingBootstrap | undefined;
  if (pending !== undefined) {
    const revision = field(pending, "revision"), expected = field(pending, "expectedAdmissionGeneration"), port = field(pending, "controlPort"), id = field(pending, "candidateContainerId");
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new LocalDeployError("Invalid legacy bootstrap reservation.");
    }
    pendingBootstrap = { revision, expectedAdmissionGeneration: admissionFloor(expected), controlPort: port, ...(id === undefined ? {} : { candidateContainerId: containerId(id) }) };
  }
  return { schema: 1, digest: createHash("sha256").update(bytes).digest("hex"), epoch, recordRevision: localRecordGeneration(legacy),
    checkpointGeneration: Math.max(...floors), ids: [...ids].sort(), ...(pendingBootstrap ? { pendingBootstrap } : {}) };
}

function parseRecordJson(text: string, file: string): LocalDeploymentRecord {
  try { return JSON.parse(text) as LocalDeploymentRecord; }
  catch (error) { throw new LocalDeployError(`${file} is not valid JSON: ${jsonReason(error)}`); }
}

// JSON.parse's reason as the parser's kind of error and its line and column only, never any text of the file it read.
import { jsonParseReason as jsonReason } from "@omega/studio";
