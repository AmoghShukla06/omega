// The rest of a local Docker deployment's life: one concern, status and teardown, plus the small Docker
// questions the deployer asks. Teardown finds every container, image and volume by the deployment's labels
// (not only through the record), after checking project ownership, so labelled deployments can be cleaned
// up even after the record was lost; legacy resources require a matching record. `keepData` keeps the run
// store volume and the token so a later deploy continues with the same runs.

import { checkLocalDeploySecrets, clearLocalDeploySecrets, localDeploySecretsPath, readLocalDeploySecrets } from "./local-deploy-secrets.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { maskKeyFileOf } from "./local-run-store.js";
import path from "node:path";
import { isStudioToken } from "@omega/studio-protocol";
import type { ServeHealthBody } from "../serve/health.js";
import { dockerOk, spawnDocker, type DockerResult, type DockerRunner } from "./docker-runner.js";
import { REVISION_CONTROL_PORT_IN_CONTAINER, controlField, readRevisionStopState } from "./revision-control-client.js";
import { readRuntimeStop, type LocalResumeStop, type LocalStopFetch } from "./local-runtime-stop.js";
import { SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { revisionServePort } from "./local-docker-front.js";
import { maskRevisionOutput, readRevisionLog, REVISION_LOG_FILE } from "./local-docker-buildlog.js";
import type { DeploymentEvents } from "./deployment-events.js";
import { localEventsPage } from "./local-docker-events.js";
import {
  assertLocalDeploymentEnvironment, type LocalDeploymentEnvironment, DEFAULT_RESOURCE_PREFIX, LABELS, labelFilters, LocalDeployError, localNames, localRecordGeneration, readControlCredential, readLocalRecord, readRetiredStopMarker, recordDirectory, RETIRED_STOP_MARKER, removeLocalRecord, retireManagedBoots, tokenFileOf, writeLocalRecord, limitsOf, revisionResources, type LocalDeploymentRecord, type LocalLimits, type RetiredStopMarker
} from "./local-record.js";
import { appendLocalMetricSamples, readLocalMetricHistory } from "./local-docker-history.js";

/**
 * The namespace is global to the daemon, but records are local to a project. Check every container and
 * volume before adopting or removing anything; an absent record is not permission to use another root's
 * resources. Unlabelled legacy resources need a matching record that actually names them.
 * Returns the canonical-root identity to stamp on newly created resources.
 */
export async function assertLocalNamespaceOwner(
  docker: DockerRunner, projectRoot: string, prefix: string, name: string, record: LocalDeploymentRecord | undefined,
  log?: (line: string) => void
): Promise<string> {
  return checkLocalNamespaceOwner(docker, projectRoot, prefix, name, record, undefined, log);
}

/**
 * Whether `id`, a container id a deployment record names, is proven this deployment's managed boot of `revision`: a full 64-hex Docker
 * id whose inspected .Id is that id and whose labels are managed=local-docker, this prefix and name, this project's `owner` (as
 * assertLocalNamespaceOwner derives it: the sha256 of the project's real path) and that revision. A record can be copied or planted, so
 * its id can name ANY container on the host: anything else (a malformed id, a failed inspect, unparsable output, a missing or different
 * label) is false, and the caller refuses before the id reaches docker exec, stop or start. A Docker runner that throws propagates.
 */
export async function managedBootProven(docker: DockerRunner, id: unknown, owner: string, prefix: string, name: string, revision: number): Promise<boolean> {
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) return false;
  const inspected = await docker(["container", "inspect", "--format", CONTAINER_IDENTITY, id]);
  if (controlField(inspected, "code") !== 0) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(String(controlField(inspected, "stdout") ?? "")); } catch { return false; }
  const labels = controlField(parsed, "labels");
  const expected = { [LABELS.managed]: "local-docker", [LABELS.prefix]: prefix, [LABELS.name]: name, [LABELS.owner]: owner, [LABELS.revision]: String(revision) };
  return controlField(parsed, "id") === id && Object.entries(expected).every(([key, value]) => controlField(labels, key) === value);
}

interface NamespaceInventory {
  readonly containers: { name: string; id: string }[];
  readonly images: { id: string; tags: string[] }[];
  readonly volumes: { name: string; identity: string }[];
  readonly networks: { name: string; id: string }[];
}

// Container/image IDs are immutable; volumes have only names, so retain their creation identity and
// labels for a second inspection immediately before deletion. Never expand this inventory afterwards.
const CONTAINER_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const VOLUME_IDENTITY = '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}';
const NETWORK_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Labels}}}';
const IMAGE_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}},"tags":{{json .RepoTags}}}';
const LEFTOVER_IDENTITY = '{"id":{{json .Id}},"state":{{json .State.Status}},"image":{{json .Image}}}';

function inspectionObject(text: string, resource: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { /* fail closed below */ }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LocalDeployError(`Could not verify ownership of Docker ${resource}: invalid inspection response.`);
  }
  return value as Record<string, unknown>;
}

async function checkLocalNamespaceOwner(
  docker: DockerRunner, projectRoot: string, prefix: string, name: string, record: LocalDeploymentRecord | undefined,
  inventory?: NamespaceInventory, log: (line: string) => void = () => undefined
): Promise<string> {
  record = record === undefined ? undefined : { ...record };
  const names = localNames(prefix, name);
  const owner = createHash("sha256").update(realpathSync(projectRoot)).digest("hex");
  const matchingRecord = record !== undefined && record.name === name && record.prefix === prefix && record.volume === names.volume;
  const filters = labelFilters(prefix, name);
  // Freeze all image IDs, including untagged intermediates, before checking the namespace anchors.
  const imageIds = inventory === undefined ? undefined : [...new Set(lines(await dockerOk(docker,
    ["image", "ls", "--all", "--no-trunc", ...filters, "--format", "{{.ID}}"])))];
  const containers = new Set(lines(await dockerOk(docker, ["container", "ls", "--all", ...filters, "--format", "{{.Names}}"])));
  // Also check names when old or manually created resources lack the deployment's selection labels. The query always covers
  // the exact front name, so a foreign container holding it is refused even when the record has no front.
  const namedContainers = lines(await dockerOk(docker, ["container", "ls", "--all", "--filter", `name=${names.repository}-`, "--format", "{{.Names}}"]));
  for (const container of namedContainers) {
    if (container === names.front || (container.startsWith(`${names.repository}-r`) && /^\d+$/.test(container.slice(names.repository.length + 2)))) containers.add(container);
  }
  const volumes = new Set(lines(await dockerOk(docker, ["volume", "ls", ...filters, "--format", "{{.Name}}"])));
  const namedVolumes = lines(await dockerOk(docker, ["volume", "ls", "--filter", `name=${names.volume}`, "--format", "{{.Name}}"]));
  if (namedVolumes.includes(names.volume)) volumes.add(names.volume);
  const refuse = (resource: string): never => {
    throw new LocalDeployError(`Docker namespace ${names.repository} contains ${resource}, which is not owned by this project. Pass a distinct --name or --prefix.`);
  };
  // A container a failed build of this deployment left (a generated name, this deployment's labels, no other owner) is removed
  // only when all prove it ours: this project's owner label, created or exited, not in the record, and an untagged image this
  // deployment built (its labels name this deployment and owner; no RepoTags of this deployment). Short of that proof it is refused with the exact docker rm. A teardown
  // removes the owned ones with the rest of the deployment, so there only a container without the owner label is refused.
  const buildLeftover = async (container: string, labels: unknown, actual: unknown): Promise<boolean> => {
    if (container.startsWith(`${names.repository}-`) || controlField(labels, LABELS.prefix) !== prefix || controlField(labels, LABELS.name) !== name ||
      (actual !== undefined && actual !== owner) || (actual === owner && inventory !== undefined)) return false;
    const inspected = inspectionObject(await dockerOk(docker, ["container", "inspect", "--format", LEFTOVER_IDENTITY, container]), container);
    const id = controlField(inspected, "id"), state = controlField(inspected, "state"), image = controlField(inspected, "image");
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) throw new LocalDeployError(`Could not verify ownership of Docker ${container}: invalid container identity.`);
    if (record?.revisions.some((item) => item.container === container || item.container === id) === true ||
      controlField(controlField(record, "managed"), "containerId") === id) return false;
    const shown = typeof image === "string" && /^sha256:[0-9a-f]{64}$/.test(image) ? await docker(["image", "inspect", "--format", IMAGE_IDENTITY, image]) : undefined;
    let built: unknown, tags: unknown;
    try {
      const parsed: unknown = shown?.code === 0 ? JSON.parse(shown.stdout) : undefined;
      built = controlField(parsed, "labels");
      tags = controlField(parsed, "tags");
    } catch { built = undefined; tags = undefined; }
    // A container a person created from a TAGGED image (this deployment's tag, or their own re-tag of it) inherits the owner
    // label; failed build steps run on images with no tags at all. So ANY RepoTag, a recorded revision's or dependencies' image,
    // or unreadable RepoTags is refused.
    const recorded = new Set((record?.revisions ?? []).flatMap((item) => [item.image, ...(item.dependencies === undefined ? [] : [item.dependencies.image])]));
    const tagged = !Array.isArray(tags) || tags.length > 0 || recorded.has(image as string);
    if (actual !== owner || (state !== "created" && state !== "exited") || tagged || controlField(built, LABELS.prefix) !== prefix ||
      controlField(built, LABELS.name) !== name || controlField(built, LABELS.owner) !== owner) {
      throw new LocalDeployError(`Docker namespace ${names.repository} contains ${container}, which a build of this deployment appears to have left behind. ` +
        `Remove it with docker rm ${id}, then deploy again.`);
    }
    await dockerOk(docker, ["rm", id]);
    log(`Removed a container a failed build of ${name} left behind (${id})`);
    return true;
  };
  const check = async (kind: "container" | "volume" | "network", resource: string, legacyMatch: boolean): Promise<void> => {
    const frontResource = kind === "network" || (kind === "container" && resource === names.front);
    const capture = inventory !== undefined || frontResource;
    const format = kind === "network" ? NETWORK_IDENTITY : !capture
      ? kind === "container" ? "{{json .Config.Labels}}" : "{{json .Labels}}"
      : kind === "container" ? CONTAINER_IDENTITY : VOLUME_IDENTITY;
    const text = await dockerOk(docker, [kind, "inspect", "--format", format, resource]);
    const inspected = capture ? inspectionObject(text, resource) : undefined;
    let labels: unknown;
    try { labels = inspected === undefined ? JSON.parse(text) : controlField(inspected, "labels"); }
    catch { throw new LocalDeployError(`Could not verify ownership of Docker ${kind} ${resource}: invalid labels response.`); }
    if (labels !== null && (typeof labels !== "object" || Array.isArray(labels))) {
      throw new LocalDeployError(`Could not verify ownership of Docker ${kind} ${resource}: invalid labels response.`);
    }
    const actual = controlField(labels, LABELS.owner);
    if (frontResource) {
      if (actual !== owner || controlField(labels, LABELS.managed) !== "local-docker" || controlField(labels, LABELS.prefix) !== prefix || controlField(labels, LABELS.name) !== name ||
          (kind === "container" && controlField(labels, "org.omega.deploy.role") !== "front")) refuse(resource);
    } else if (kind === "container" && await buildLeftover(resource, labels, actual)) return;
    else if (actual !== owner && !(actual === undefined && matchingRecord && legacyMatch)) refuse(resource);
    if (inspected !== undefined) {
      if (kind !== "volume") {
        const id = controlField(inspected, "id");
        if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
          throw new LocalDeployError(`Could not verify ownership of Docker ${resource}: invalid ${kind} identity.`);
        }
        (kind === "container" ? inventory?.containers : inventory?.networks)?.push({ name: resource, id });
      } else {
        if (typeof inspected.createdAt !== "string" || inspected.createdAt === "") {
          throw new LocalDeployError(`Could not verify ownership of Docker ${resource}: missing volume creation identity.`);
        }
        inventory?.volumes.push({ name: resource, identity: text.trim() });
      }
    }
  };
  for (const container of containers) {
    await check("container", container, record?.revisions.some((item) => item.container === container) === true);
  }
  for (const volume of volumes) await check("volume", volume, volume === record?.volume);
  // Freeze networks even when both the record and front are gone; names alone never prove ownership.
  const networks = new Set(lines(await dockerOk(docker, ["network", "ls", ...filters, "--format", "{{.Name}}"])));
  const named = lines(await dockerOk(docker, ["network", "ls", "--filter", `name=${names.network}`, "--format", "{{.Name}}"]));
  if (named.includes(names.network)) networks.add(names.network);
  for (const network of networks) await check("network", network, false);
  // Images have older prefix/name labels, not root identity. Without a volume, container or record,
  // there is no ownership evidence for an interrupted legacy build either.
  if (containers.size === 0 && volumes.size === 0 && !matchingRecord) {
    const images = imageIds ?? lines(await dockerOk(docker, ["image", "ls", "--all", ...filters, "--format", "{{.ID}}"]));
    if (images.length > 0) refuse(images[0]!);
  }
  if (inventory !== undefined) {
    for (const id of imageIds ?? []) {
      if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new LocalDeployError(`Invalid Docker image identity: ${id}.`);
      const image = inspectionObject(await dockerOk(docker, ["image", "inspect", "--format", IMAGE_IDENTITY, id]), id);
      const labels = inspectionObject(JSON.stringify(image.labels) ?? "", id);
      // Legacy images predate root labels. They need the verified namespace anchors above (or a local
      // record); an explicit foreign owner must never be overridden by those anchors.
      if (image.id !== id || labels[LABELS.prefix] !== prefix || labels[LABELS.name] !== name ||
        (labels[LABELS.owner] !== undefined && labels[LABELS.owner] !== owner)) refuse(id);
      const tags = image.tags === null ? [] : image.tags;
      if (!Array.isArray(tags) || !tags.every((tag): tag is string => typeof tag === "string")) {
        throw new LocalDeployError(`Could not verify ownership of Docker ${id}: invalid image tags.`);
      }
      inventory.images.push({ id, tags: tags.filter((tag) => !tag.endsWith(":<none>")) });
    }
  }
  return owner;
}

/** Capture before readiness: a later cleanup must never resolve this mutable name again. */
export async function containerIdentity(docker: DockerRunner, container: string): Promise<string | undefined> {
  const result = await docker(["container", "inspect", "--format", CONTAINER_IDENTITY, container]);
  if (result.code !== 0) {
    if (/No such container/i.test(result.stderr)) return undefined;
    throw new LocalDeployError(`Could not inspect Docker container ${container}.`);
  }
  const inspected = inspectionObject(result.stdout, container);
  const id = Object.hasOwn(inspected, "id") ? inspected.id : undefined;
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) throw new LocalDeployError("Invalid Docker container identity.");
  return id;
}

export async function containerRunning(docker: DockerRunner, container: string): Promise<boolean> {
  const result = await docker(["container", "inspect", "--format", "{{.State.Running}}", container]);
  return result.code === 0 && result.stdout.trim() === "true";
}

/** Running and never restarted: a new revision whose server exited even once is not coming up on its own. */
export async function containerAliveFirstTime(docker: DockerRunner, container: string): Promise<boolean> {
  const result = await docker(["container", "inspect", "--format", "{{.State.Running}} {{.RestartCount}}", container]);
  return result.code === 0 && result.stdout.trim() === "true 0";
}

/**
 * Removes the deployment's dangling images, with their untagged parents: what a removed revision or a
 * build that stopped half way leaves under the classic builder. Every image a build commits carries the
 * deployment's labels, because they are the project Dockerfile's first instruction.
 */
export async function pruneUntaggedImages(docker: DockerRunner, prefix: string, name: string): Promise<void> {
  await docker(["image", "prune", "--force", ...labelFilters(prefix, name)]);
}

/** How many times teardown goes over the images left: each pass removes the ones no other image is built on. */
const IMAGE_REMOVAL_PASSES = 8;

/**
 * Removes every image (intermediate ones included) that carries the filters' labels, children before the
 * images they are built on, and fails naming whatever is left (an image of the caller's built FROM one).
 */
export async function removeLabelledImages(docker: DockerRunner, filters: readonly string[]): Promise<string[]> {
  const removed: string[] = [];
  let left: string[] = [];
  for (let pass = 0; pass < IMAGE_REMOVAL_PASSES; pass += 1) {
    // Newest first (docker's order), so a child goes before its parent within one pass.
    left = [...new Set(lines(await dockerOk(docker, ["image", "ls", "--all", ...filters, "--format", "{{.ID}}"])))];
    if (left.length === 0) return removed;
    let progress = false;
    for (const id of left) {
      if ((await docker(["image", "rm", "--force", id])).code === 0) { removed.push(id); progress = true; }
    }
    if (!progress) break;
  }
  left = [...new Set(lines(await dockerOk(docker, ["image", "ls", "--all", ...filters, "--format", "{{.ID}}"])))];
  if (left.length > 0) {
    throw new LocalDeployError(`Teardown could not remove ${left.length} image(s) of this deployment (${left.join(", ")}); ` +
      "another image is probably built on them. Remove that image, then run teardown again.");
  }
  return removed;
}

/** Revisions Docker still has images or containers for (the record may be gone). */
export async function existingRevisions(docker: DockerRunner, prefix: string, name: string): Promise<number[]> {
  const images = await docker(["image", "ls", ...labelFilters(prefix, name), "--format", "{{.Tag}}"]);
  const containers = await docker(["container", "ls", "--all", ...labelFilters(prefix, name), "--format", "{{.Names}}"]);
  const revisions = [...images.stdout.matchAll(/^r(\d+)$/gm), ...containers.stdout.matchAll(/-r(\d+)$/gm)].map((match) => Number(match[1]));
  return revisions.filter((value) => Number.isSafeInteger(value));
}

export function readTokenFile(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const token = readFileSync(file, "utf8").trim();
  return isStudioToken(token) ? token : undefined;
}

export interface LocalDeploymentStatus {
  readonly record: LocalDeploymentRecord;
  readonly container: string | null;
  readonly state: string;
  readonly url: string;
  readonly health: { readonly status: number; readonly body: ServeHealthBody | null } | null;
  /** Managed only: the live boot's independent stop observation. An unreadable stop is not evidence that runs are admitted. */
  readonly runtimeStop?: Awaited<ReturnType<typeof readRuntimeStop>>;
  readonly runtime?: {
    readonly startedAt: string | null; readonly uptimeSeconds: number | null; readonly restartCount: number | null;
    readonly image: string | null; readonly oomKilled: boolean | null;
  };
  readonly front?: NonNullable<LocalDeploymentRecord["front"]> & { readonly state: string };
  /** The live revision's `--memory` and `--cpus` (null: no limit). Absent without a current revision, or when its recorded
   * limits cannot be read. */
  readonly limits?: LocalLimits;
  /** Present, and false, only when Docker reports the managed live revision's container (by its exact id) on restart
   * policy "no": a crash is then not restarted. A deploy that stopped between committing a cutover and setting the
   * policy leaves this; the next deploy sets it again, or run `docker update --restart unless-stopped <container>`. */
  readonly restartOnCrash?: false;
  /** Present only while a deploy is stopping the revision a committed cutover retired (the marker its stop writes beside
   * the record names that container, a live process and an unexpired window): it is draining, for up to `drainSeconds`
   * (the stop's window: the revision's own `--drain-timeout`, else 30) before Docker kills it. */
  readonly draining?: LocalDrainingRevision;
  /** Present instead of `draining` when that retired container still runs and no deploy is stopping it (a deploy was
   * killed before its stop, or the stop failed): the next deploy stops it. */
  readonly retiredRunning?: { readonly revision: number };
}

/** A revision that is draining, with the seconds it may keep serving. */
export interface LocalDrainingRevision { readonly revision: number; readonly drainSeconds?: number }

/** How long the retired container's state read may take; a slower or hung daemon leaves the view as it was. */
const RETIRED_INSPECT_TIMEOUT_MS = 5_000;

/** An own data property's value, never an inherited one or a getter's. */
function ownData(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const found = Object.getOwnPropertyDescriptor(value, key);
  return found !== undefined && "value" in found ? found.value : undefined;
}

/** Docker's answer for the exact id, or undefined once the bound passes (the runner is asked to kill its call then too). */
async function boundedInspect(docker: DockerRunner, args: readonly string[]): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), RETIRED_INSPECT_TIMEOUT_MS); });
  try { return await Promise.race([docker(args, { timeoutMs: RETIRED_INSPECT_TIMEOUT_MS }), expired]); }
  finally { clearTimeout(timer); }
}

interface RetiredRunning extends LocalDrainingRevision { readonly stopping: boolean }

/** How long past its window a stop may run (Docker's kill and removal) before its marker is no longer trusted. */
const RETIRED_STOP_GRACE_MS = 60_000;
/** How far ahead of status's clock a marker's start may be (clock skew between processes) before it is not trusted. */
const RETIRED_STOP_FUTURE_MS = 5_000;

/** Whether the marker says a live process is stopping exactly this retired container now. */
function stoppingNow(marker: RetiredStopMarker | undefined, revision: number, id: string, now: number): marker is RetiredStopMarker {
  if (marker === undefined || marker.revision !== revision || marker.containerId !== id) return false;
  // A marker from the future (the clock stepped back) could outlive its window: it counts as no marker.
  if (Date.parse(marker.startedAt) > now + RETIRED_STOP_FUTURE_MS) return false;
  if (!(now < Date.parse(marker.startedAt) + marker.windowS * 1000 + RETIRED_STOP_GRACE_MS)) return false;
  try { process.kill(marker.pid, 0); return true; } catch (error) { return ownData(error, "code") === "EPERM"; }
}

/** The record's own `retiring` revision: draining while a deploy's marker says it is stopping that container now (read
 * before any Docker call), else running while Docker reports its recorded container (by exact id) running; undefined
 * when there is none, it fails the checks a deploy's reclaim makes, or its container has exited, is gone or cannot be
 * read in time. */
async function retiredRevision(docker: DockerRunner, projectRoot: string, name: string, record: LocalDeploymentRecord, now: () => number): Promise<RetiredRunning | undefined> {
  const retiring = ownData(record, "retiring"), revision = ownData(retiring, "revision"), id = ownData(retiring, "containerId");
  if (typeof revision !== "number" || typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) return undefined;
  // As reclaim refuses: the retired boot is never the current revision, nor the managed live container.
  if (revision === ownData(record, "current") || id === ownData(ownData(record, "managed"), "containerId")) return undefined;
  const item = (ownData(record, "revisions") as readonly unknown[] | undefined)?.find((entry) => ownData(entry, "revision") === revision);
  if (item === undefined || ownData(item, "status") !== "replaced") return undefined;
  const marker = readRetiredStopMarker(projectRoot, name);
  if (stoppingNow(marker, revision, id, now())) return { revision, stopping: true, drainSeconds: marker.windowS };
  try {
    const inspected = await boundedInspect(docker, ["container", "inspect", "--format", "{{.State.Status}}", id]);
    if (ownData(inspected, "code") !== 0 || String(ownData(inspected, "stdout")).trim() !== "running") return undefined;
  } catch { return undefined; }
  return { revision, stopping: false };
}

export async function localDockerStatus(options: {
  readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner; readonly now?: () => number;
}): Promise<LocalDeploymentStatus | undefined> {
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const projectRoot = localField(options, "projectRoot"), name = localField(options, "name");
  const record = readLocalRecord(projectRoot, name);
  if (record === undefined) return undefined;
  const current = localField(record, "current");
  const item = current === null ? undefined : localField(record, "revisions").find((entry) => localField(entry, "revision") === current);
  const container = item === undefined ? null : localField(item, "container");
  let state = container === null ? "none" : "missing";
  if (container !== null) {
    try {
      const inspected = await docker(["container", "inspect", "--format", "{{.State.Status}}", container]);
      if (localField(inspected, "code") === 0) state = localField(inspected, "stdout").trim();
    } catch { /* A disappearing container or unavailable daemon leaves status unknown. */ }
  }
  const url = `http://127.0.0.1:${localField(record, "port")}`;
  // Health is the live revision's own: behind a front that is its own port, not the front's (the url the user is shown).
  const own = `http://127.0.0.1:${revisionServePort(record, current)}`;
  let health: LocalDeploymentStatus["health"] = null;
  if (state === "running") {
    try {
      const response = await fetch(`${own}/health`, { signal: AbortSignal.timeout(3_000) });
      health = { status: response.status, body: await response.json() as ServeHealthBody };
    } catch { health = null; }
  }
  const now = (Object.hasOwn(options, "now") ? options.now : undefined) ?? Date.now;
  const runtime = await localStatusRuntime(docker, projectRoot, name, record, container, now);
  const restart = await liveRestartPolicyIsNo(docker, record) ? { restartOnCrash: false as const } : {};
  const retired = await retiredRevision(docker, projectRoot, name, record, now);
  let limits: LocalLimits | undefined;
  try { limits = item === undefined ? undefined : limitsOf(revisionResources(item)); } catch { limits = undefined; }
  const runtimeStop = Object.hasOwn(record, "managed") ? await gatedRuntimeStop(docker, projectRoot, name, record, state) : undefined;
  const flags = { ...(runtimeStop === undefined ? {} : { runtimeStop }), ...(limits === undefined ? {} : { limits }), ...restart, ...(retired === undefined ? {} : retired.stopping
    ? { draining: { revision: retired.revision, ...(retired.drainSeconds === undefined ? {} : { drainSeconds: retired.drainSeconds }) } }
    : { retiredRunning: { revision: retired.revision } }) };
  const front = Object.hasOwn(record, "front") ? record.front : undefined;
  if (front === undefined) return { record, container, state, url, health, runtime, ...flags };
  let frontState = "missing";
  try {
    const inspected = await docker(["container", "inspect", "--format", "{{.State.Status}}", front.containerId]);
    if (localField(inspected, "code") === 0) frontState = localField(inspected, "stdout").trim();
  } catch { /* A disappearing front or unavailable daemon reports the front as missing. */ }
  return { record, container, state, url, health, runtime, front: { ...front, state: frontState }, ...flags };
}

/**
 * The loopback bearer gate. Every read that sends the deployment's serve token as a bearer to http://127.0.0.1:<port> asks it
 * first, and sends nothing (the token file need not be read) when it answers false. True only when all hold:
 * - `container` is "running": `state` is its {{.State.Status}} when the caller read it; otherwise it is inspected here.
 * - Docker's effective endpoint (DOCKER_HOST, DOCKER_CONTEXT or the current context, as `docker context inspect` reports it) is a
 *   local unix socket or named pipe. A port published on a remote daemon's loopback is not on this machine.
 * - `docker port <container> SERVE_CONTAINER_PORT/tcp` is exactly 127.0.0.1:<port>. Another host port, or 0.0.0.0, is not proof.
 * Any failed check or throw is false. A copied record or a recycled port is not proof.
 * Limit: the binding is checked before the read, not during it. If the container exits and another process binds the port
 * between `docker port` and the fetch, that process receives the token. Status shares this window.
 * Limit: a local unix socket is trusted as a local daemon. A socket forwarded to a remote daemon (over ssh, for example), or a
 * docker binary that runs commands on another host, passes this check, and the token then goes to this machine's 127.0.0.1:<port>.
 */
export async function loopbackBearerGate(docker: DockerRunner, container: unknown, port: unknown, state?: string): Promise<boolean> {
  try {
    if (typeof container !== "string" || container === "" || container.startsWith("-") ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return false;
    let status = state;
    if (status === undefined) {
      const inspected = await docker(["container", "inspect", "--format", "{{.State.Status}}", container], { timeoutMs: 5_000 });
      status = controlField(inspected, "code") === 0 ? String(controlField(inspected, "stdout") ?? "").trim() : undefined;
    }
    if (status !== "running") return false;
    const endpoint = await docker(["context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}'], { timeoutMs: 5_000 });
    const host = endpoint.stdout.trim();
    if (endpoint.code !== 0 || !(host.startsWith("unix:///") || host.startsWith("npipe:////./pipe/"))) return false;
    const binding = await docker(["port", container, `${SERVE_CONTAINER_PORT}/tcp`], { timeoutMs: 5_000 });
    return binding.code === 0 && binding.stdout.trim() === `127.0.0.1:${port}`;
  } catch { return false; }
}

/**
 * The live boot whose serve port may receive the deployment's bearer token, by its proven id, and that port; undefined when
 * there is none. Managed: the record settled (no pendingCutover), its live revision managed, and the recorded containerId proven
 * this deployment's (managedBootProven). Unmanaged: the container the record names for the live revision, resolved to its id
 * and proven the same way (its labels name this project, deployment and revision). The port is the revision's own
 * (revisionServePort: behind a front, the revision's port, not the front's). Pass the result to loopbackBearerGate.
 */
export async function liveLoopbackBoot(docker: DockerRunner, root: string, name: string, record: LocalDeploymentRecord): Promise<{ readonly id: string; readonly port: number } | undefined> {
  try {
    const current = record.current;
    if (current === null || Object.hasOwn(record, "pendingCutover")) return undefined;
    const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
    const managed = Object.hasOwn(record, "managed") ? record.managed : undefined;
    let id: unknown;
    if (managed !== undefined) {
      if (managed.receipt.runtime.revision !== current) return undefined;
      id = managed.containerId;
    } else {
      const live = record.revisions.find((item) => item.revision === current);
      if (live === undefined || typeof live.container !== "string" || live.container === "" || live.container.startsWith("-")) return undefined;
      const inspected = await docker(["container", "inspect", "--format", CONTAINER_IDENTITY, live.container]);
      if (controlField(inspected, "code") !== 0) return undefined;
      id = controlField(JSON.parse(String(controlField(inspected, "stdout") ?? "")), "id");
    }
    if (typeof id !== "string" || !await managedBootProven(docker, id, owner, record.prefix, name, current)) return undefined;
    return { id, port: revisionServePort(record, current) };
  } catch { return undefined; }
}

/**
 * The one gate in front of every read of a managed deployment's runtime stop (status and the managed resume share it). The read
 * sends the deployment's bearer token, so before the token file is even opened: `state` (the managed boot's {{.State.Status}})
 * must be "running", the record settled (no pendingCutover) with its live revision managed, that boot proven this deployment's
 * (managedBootProven), and the loopback bearer gate passing for that boot on the revision's own serve port (behind a front, the
 * revision's port, not the front's). Only then is GET /studio/v1/deployment/stop read on that port. Any failed check or throw:
 * `{ readable: false }`, and nothing is read or sent. A copied record or a recycled port is not proof.
 */
export async function gatedRuntimeStop(docker: DockerRunner, root: string, name: string, record: LocalDeploymentRecord, state: string,
  fetcher?: LocalStopFetch): ReturnType<typeof readRuntimeStop> {
  const unknown = { readable: false } as const;
  try {
    const { current, managed } = record;
    if (state !== "running" || current === null || managed?.receipt.runtime.revision !== current || Object.hasOwn(record, "pendingCutover")) return unknown;
    const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
    if (!await managedBootProven(docker, managed.containerId, owner, record.prefix, name, current)) return unknown;
    const port = revisionServePort(record, current);
    // The gate comes first for both reads: a remote Docker endpoint, a serve port bound elsewhere or a stopped boot is unreadable, and
    // neither the control credential nor the serve token is sent.
    if (!await loopbackBearerGate(docker, managed.containerId, port, state)) return unknown;
    // then the revision control endpoint, with the control-only credential (as stop and resume go), so a project auth
    // policy that refuses a bearer-only serve request does not hide the stop. A boot without that route (older) or a failed read
    // falls back to the serve read below.
    const credential = readControlCredential(root, name, current);
    if (credential !== undefined) {
      try {
        const stopped = await readRevisionStopState(docker, managed.containerId, REVISION_CONTROL_PORT_IN_CONTAINER, credential);
        if (stopped === null) return { readable: true, stop: undefined };
        const stop: Record<string, string | boolean> = {};
        for (const key of ["at", "by", "reason"] as const) if (typeof stopped[key] === "string") stop[key] = maskRevisionOutput(stopped[key]!, [credential]);
        stop.cancelInFlight = stopped.cancelInFlight;
        return { readable: true, stop: stop as LocalResumeStop };
      } catch { /* An older boot or a failed read: the serve read below. */ }
    }
    return await readRuntimeStop(root, name, port, typeof fetcher === "function" ? fetcher : undefined);
  } catch { return unknown; }
}

/**
 * The managed live boot's runtime stop for a read that has only the record (omega serve's deployments list): that boot's
 * {{.State.Status}}, read by its exact recorded id (bounded in time, as the gate's own Docker reads are), then gatedRuntimeStop with all its checks. Not managed, an id that is not a full
 * Docker id, a failed inspect or any throw: `{ readable: false }`, with no token read.
 */
export async function liveRuntimeStop(docker: DockerRunner, root: string, name: string, record: LocalDeploymentRecord,
  fetcher?: LocalStopFetch): ReturnType<typeof readRuntimeStop> {
  const unknown = { readable: false } as const;
  try {
    const managed = Object.hasOwn(record, "managed") ? record.managed : undefined;
    if (managed === undefined || typeof managed.containerId !== "string" || !/^[0-9a-f]{64}$/.test(managed.containerId)) return unknown;
    const inspected = await docker(["container", "inspect", "--format", "{{.State.Status}}", managed.containerId], { timeoutMs: 5_000 });
    if (localField(inspected, "code") !== 0) return unknown;
    return await gatedRuntimeStop(docker, root, name, record, String(localField(inspected, "stdout")).trim(), fetcher);
  } catch { return unknown; }
}

/** Only the settled managed live boot, read by its exact id; any read failure leaves the flag off. */
async function liveRestartPolicyIsNo(docker: DockerRunner, record: LocalDeploymentRecord): Promise<boolean> {
  const managed = Object.hasOwn(record, "managed") ? record.managed : undefined;
  if (managed === undefined || Object.hasOwn(record, "pendingCutover") || record.current !== managed.receipt.runtime.revision ||
    !/^[0-9a-f]{64}$/.test(managed.containerId)) return false;
  try {
    const result = await docker(["container", "inspect", "--format", "{{.HostConfig.RestartPolicy.Name}}", managed.containerId]);
    return localField(result, "code") === 0 && String(localField(result, "stdout")).trim() === "no";
  } catch { return false; }
}

async function localStatusRuntime(
  docker: DockerRunner, projectRoot: string, name: string, record: LocalDeploymentRecord, container: string | null, now: () => number
): Promise<NonNullable<LocalDeploymentStatus["runtime"]>> {
  const unknown = { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null };
  if (container === null) return unknown;
  try {
    // Resolve the recorded name once, with the same ownership evidence as localDockerLogs.
    const owner = createHash("sha256").update(realpathSync(projectRoot)).digest("hex");
    const identity = await docker(["container", "inspect", "--format", CONTAINER_IDENTITY, container]);
    if (localField(identity, "code") !== 0) return unknown;
    const inspected = inspectionObject(localField(identity, "stdout"), container);
    const labels = inspectionObject(JSON.stringify(localField(inspected, "labels")) ?? "", container);
    const id = localField(inspected, "id");
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || localField(labels, LABELS.owner) !== owner ||
      localField(labels, LABELS.name) !== name || localField(labels, LABELS.prefix) !== localField(record, "prefix")) return unknown;
    // All runtime facts come from one snapshot of the captured ID, never a replacement using its name.
    const format = '{"state":{{json .State}},"restartCount":{{json .RestartCount}},"image":{{json .Config.Image}}}';
    const result = await docker(["container", "inspect", "--format", format, id]);
    if (localField(result, "code") !== 0) return unknown;
    const facts = inspectionObject(localField(result, "stdout"), id);
    const state = inspectionObject(JSON.stringify(localField(facts, "state")) ?? "", id);
    const started = Object.hasOwn(state, "StartedAt") ? state.StartedAt : undefined;
    const startedAt = typeof started === "string" && !started.startsWith("0001-") && Number.isFinite(Date.parse(started)) ? started : null;
    const running = Object.hasOwn(state, "Running") && state.Running === true;
    const elapsed = !running || startedAt === null ? NaN : now() - Date.parse(startedAt);
    const restarts = Object.hasOwn(facts, "restartCount") ? facts.restartCount : undefined;
    const image = Object.hasOwn(facts, "image") ? facts.image : undefined;
    const oomKilled = Object.hasOwn(state, "OOMKilled") ? state.OOMKilled : undefined;
    return { startedAt, uptimeSeconds: Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 1000)) : null,
      restartCount: typeof restarts === "number" && Number.isSafeInteger(restarts) && restarts >= 0 ? restarts : null,
      image: typeof image === "string" && image !== "" ? image : null, oomKilled: typeof oomKilled === "boolean" ? oomKilled : null };
  } catch { return unknown; }
}

export interface LocalRevisionView {
  readonly revision: number; readonly status: "live" | "replaced" | "failed"; readonly current: boolean;
  readonly image: string; readonly container: string; readonly createdAt: string;
  readonly bundleSha256: string; readonly source: "build" | "image";
  /** Set, with `status` still "replaced", only while this retired revision's container has not yet stopped: true (with
   * `drainSeconds`) while a deploy is stopping it, else false with `retiredRunning: true`. */
  readonly draining?: boolean; readonly drainSeconds?: number; readonly retiredRunning?: true;
  /** Why a failed revision never served, when the deploy recorded it (`release command exit 3`). */
  readonly failure?: string;
  /** Set when a deploy removed this revision's image (it fell out of the kept history): a rollback to it needs a redeploy. */
  readonly imageRemoved?: true;
  /** An env set (`change: "env"`), scale (`change: "scale"`) or rollback (`change: "rollback"`) revision: the revision whose image it was given. */
  readonly imageOf?: number; readonly change?: "env" | "scale" | "rollback";
  /** When a rollback last made this revision live again, and (when the record has it) the revision that was live before. */
  readonly rolledBackAt?: string; readonly rolledBackFrom?: number;
}

function localField<T extends object, K extends keyof T>(value: T, key: K): T[K] {
  if (!Object.hasOwn(value, key)) throw new LocalDeployError(`Missing own local deployment field ${String(key)}.`);
  return value[key];
}

function localManagementRecord(options: { readonly projectRoot: string; readonly name: string }) {
  const projectRoot = localField(options, "projectRoot"), name = localField(options, "name");
  localNames(DEFAULT_RESOURCE_PREFIX, name);
  return { projectRoot, name, record: readLocalRecord(projectRoot, name) };
}

/** A local deployment's audit events (the control plane's page shape), or undefined when it has no record. */
export function localDockerEvents(options: { readonly projectRoot: string; readonly name: string }): DeploymentEvents | undefined {
  const { record } = localManagementRecord(options);
  return record === undefined ? undefined : localEventsPage(record);
}

export async function localDockerRevisions(options: {
  readonly projectRoot: string; readonly name: string; readonly docker?: DockerRunner;
}): Promise<readonly LocalRevisionView[] | undefined> {
  const { projectRoot, name, record } = localManagementRecord(options);
  if (record === undefined) return undefined;
  const current = localField(record, "current");
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const views = localField(record, "revisions").map((item): LocalRevisionView => ({
    revision: localField(item, "revision"), status: localField(item, "status"), current: localField(item, "revision") === current,
    image: localField(item, "image"), container: localField(item, "container"), createdAt: localField(item, "createdAt"),
    bundleSha256: Object.hasOwn(item, "bundleSha256") ? item.bundleSha256 ?? "" : "",
    source: Object.hasOwn(item, "source") && item.source === "image" ? "image" : "build",
    ...(Object.hasOwn(item, "failure") && typeof item.failure === "string" ? { failure: item.failure } : {}),
    ...(Object.hasOwn(item, "imageRemoved") && item.imageRemoved === true ? { imageRemoved: true as const } : {}),
    ...(Object.hasOwn(item, "imageOf") && Number.isSafeInteger(item.imageOf) && item.imageOf! > 0 && Object.hasOwn(item, "change") &&
      (item.change === "env" || item.change === "scale" || item.change === "rollback") ? { imageOf: item.imageOf!, change: item.change } : {}),
    ...(Object.hasOwn(item, "rolledBackAt") && typeof item.rolledBackAt === "string" ? { rolledBackAt: item.rolledBackAt,
      ...(Object.hasOwn(item, "rolledBackFrom") && Number.isSafeInteger(item.rolledBackFrom) && item.rolledBackFrom! > 0 ? { rolledBackFrom: item.rolledBackFrom! } : {}) } : {})
  })).sort((a, b) => b.revision - a.revision);
  const retired = await retiredRevision(docker, projectRoot, name, record, Date.now);
  return retired === undefined ? views : views.map((view) => view.revision !== retired.revision || view.status !== "replaced" ? view
    : !retired.stopping ? { ...view, draining: false, retiredRunning: true as const }
    : { ...view, draining: true, ...(retired.drainSeconds === undefined ? {} : { drainSeconds: retired.drainSeconds }) });
}

/** The control plane's metric names where they mean the same, then what only a local container can tell. */
export const LOCAL_METRIC_NAMES = ["cpu_usage", "memory_usage", "replica_count", "in_flight", "net_rx_bytes", "net_tx_bytes", "restart_count"] as const;
export type LocalMetricName = typeof LOCAL_METRIC_NAMES[number];
export interface LocalMetrics {
  readonly revision: number;
  /** The first 12 hex digits of the container's immutable id. */
  readonly container: string;
  readonly running: boolean;
  readonly step: "1s" | "sample";
  readonly samples: number;
  /** Set only for a history read (`start`/`end`): each point's time in epoch milliseconds, in step with the series values. */
  readonly times?: readonly number[];
  /** cpu_usage: fraction of one CPU (the control plane's cores); bytes for memory and network; null when Docker gave no usable value. */
  readonly series: readonly { readonly metric: LocalMetricName; readonly values: readonly (number | null)[] }[];
}

const SIZE_UNITS: Readonly<Record<string, number>> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
/** "1.5kB" or "10MiB" as bytes; null for anything else. */
function dockerBytes(text: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([A-Za-z]+)\s*$/.exec(text);
  const unit = match === null ? undefined : (Object.hasOwn(SIZE_UNITS, match[2]!.toLowerCase()) ? SIZE_UNITS[match[2]!.toLowerCase()] : undefined);
  return match === null || unit === undefined ? null : Math.round(Number(match[1]) * unit);
}
/** The "used / total" or "in / out" pair's first or second half. */
function dockerPair(value: unknown, index: 0 | 1): number | null {
  return typeof value === "string" ? dockerBytes(value.split("/")[index] ?? "") : null;
}
function dockerCpu(value: unknown): number | null {
  const match = typeof value === "string" ? /^\s*(\d+(?:\.\d+)?)%\s*$/.exec(value) : null;
  return match === null ? null : Number(match[1]) / 100;
}
function parsedStats(stdout: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(stdout.trim().split("\n")[0] ?? "");
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}
const statField = (stats: Record<string, unknown>, key: string): unknown => Object.hasOwn(stats, key) ? stats[key] : undefined;

function pause(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * What `docker stats` says about the recorded container of the current revision (or `revision`), as the control plane's
 * metric names. `samples` readings are taken one second apart. Undefined when the project has no record; throws when
 * the revision is not recorded or its container is not this deployment's.
 */
export async function localDockerMetrics(options: {
  readonly projectRoot: string; readonly name: string; readonly revision?: number; readonly samples?: number;
  readonly metrics?: readonly string[]; readonly docker?: DockerRunner; readonly signal?: AbortSignal;
  /** Waits between readings; the default is a timer that wakes at once on abort. */
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** Epoch milliseconds: with either, the saved history of earlier readings is returned (start <= at < end) and docker is not called. */
  readonly start?: number; readonly end?: number;
}): Promise<LocalMetrics | undefined> {
  const { projectRoot, name, record } = localManagementRecord(options);
  const samples = Object.hasOwn(options, "samples") && options.samples !== undefined ? options.samples : 1;
  if (!Number.isInteger(samples) || samples < 1 || samples > 60) throw new LocalDeployError("Metric samples must be an integer from 1 to 60.");
  const wanted = Object.hasOwn(options, "metrics") && options.metrics !== undefined ? options.metrics : LOCAL_METRIC_NAMES;
  if (wanted.some((metric) => !(LOCAL_METRIC_NAMES as readonly string[]).includes(metric))) {
    throw new LocalDeployError(`Metrics must be among ${LOCAL_METRIC_NAMES.join(", ")}.`);
  }
  const names = LOCAL_METRIC_NAMES.filter((metric) => wanted.includes(metric));
  if (record === undefined) return undefined;
  const explicit = Object.hasOwn(options, "revision") ? options.revision : undefined;
  const selected = explicit ?? localField(record, "current");
  const item = localField(record, "revisions").find((entry) => localField(entry, "revision") === selected);
  if (item === undefined) throw new LocalDeployError(`Revision ${String(selected)} is not recorded for ${name}.`);
  if ((Object.hasOwn(options, "start") && options.start !== undefined) || (Object.hasOwn(options, "end") && options.end !== undefined)) {
    const from = Object.hasOwn(options, "start") && options.start !== undefined ? options.start : -Infinity;
    const to = Object.hasOwn(options, "end") && options.end !== undefined ? options.end : Infinity;
    const points = readLocalMetricHistory(recordDirectory(projectRoot, name)).filter((sample) => sample.revision === localField(item, "revision") && sample.at >= from && sample.at < to);
    return { revision: localField(item, "revision"), container: String(localField(item, "container")).slice(0, 12), running: false, step: "sample", samples: points.length,
      times: points.map((sample) => sample.at), series: names.map((metric) => ({ metric, values: points.map((sample) => Object.hasOwn(sample.values, metric) ? sample.values[metric] ?? null : null) })) };
  }
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const signal = (Object.hasOwn(options, "signal") ? options.signal : undefined) ?? new AbortController().signal;
  const sleep = (Object.hasOwn(options, "sleep") ? options.sleep : undefined) ?? pause;
  const aborted = () => new LocalDeployError("Reading metrics was aborted.");
  const owner = createHash("sha256").update(realpathSync(projectRoot)).digest("hex");
  const id = await ownedContainerId(docker, { owner, name, prefix: localField(record, "prefix") }, localField(item, "container"), signal);
  if (id === null) throw aborted();
  if (id === undefined) throw new LocalDeployError(`The record names no container of this deployment for revision ${localField(item, "revision")}.`);
  const readings: Partial<Record<LocalMetricName, number | null>>[] = [], taken_at: number[] = [];
  let running = false;
  for (let taken = 0; taken < samples; taken++) {
    if (taken > 0) await sleep(1000, signal);
    if (signal.aborted) throw aborted();
    const reading: Partial<Record<LocalMetricName, number | null>> = { in_flight: null };
    const state = await docker(["container", "inspect", "--format", "{{.State.Running}} {{.RestartCount}}", id], { signal });
    if (signal.aborted) throw aborted();
    // A state Docker did not give (a daemon blip, a container removed since the ownership check) is not a stopped container.
    const read = localField(state, "code") === 0 ? /^(true|false) (\d+)$/.exec(localField(state, "stdout").trim()) : null;
    if (read === null) throw new LocalDeployError("Could not read container state.");
    running = read[1] === "true";
    reading.replica_count = running ? 1 : 0;
    reading.restart_count = Number(read[2]);
    let stats: Record<string, unknown> = {};
    // A stopped container's stats are all zeros, not readings.
    if (running) {
      const result = await docker(["stats", "--no-stream", "--format", "{{json .}}", id], { signal });
      if (signal.aborted) throw aborted();
      if (localField(result, "code") === 0) stats = parsedStats(localField(result, "stdout"));
    }
    reading.cpu_usage = dockerCpu(statField(stats, "CPUPerc"));
    reading.memory_usage = dockerPair(statField(stats, "MemUsage"), 0);
    reading.net_rx_bytes = dockerPair(statField(stats, "NetIO"), 0);
    reading.net_tx_bytes = dockerPair(statField(stats, "NetIO"), 1);
    readings.push(reading);
    taken_at.push(Date.now());
    if (!running) break;
  }
  // Each reading is saved for later --start/--end reads; a history that cannot be written never fails the reading.
  try {
    appendLocalMetricSamples(recordDirectory(projectRoot, name), readings.map((reading, index) => ({ at: taken_at[index]!, revision: localField(item, "revision"),
      values: Object.fromEntries(LOCAL_METRIC_NAMES.map((metric) => [metric, reading[metric] ?? null])) })));
  } catch { /* Best effort. */ }
  return { revision: localField(item, "revision"), container: id.slice(0, 12), running, step: "1s", samples: readings.length,
    series: names.map((metric) => ({ metric, values: readings.map((reading) => reading[metric] ?? null) })) };
}

export type LocalLogEvent = { readonly kind: "line"; readonly stream: "stdout" | "stderr"; readonly line: string } |
  { readonly kind: "end"; readonly reason: "complete" | "container stopped" | "no such revision" | "no container" } |
  /** Following the current revision moved to the next one after a redeploy; its lines follow from its start. */
  { readonly kind: "revision"; readonly from: number; readonly to: number };

/** A leading RFC3339 time, as `docker logs --timestamps` writes it. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})(?=\s|$)/;
/** Orders two RFC3339 stamps to the nanosecond: Docker writes nine fractional digits, and Date.parse keeps three. */
function stampOrder(a: string, b: string): number {
  const ms = Date.parse(a.toUpperCase()) - Date.parse(b.toUpperCase());
  if (ms !== 0) return ms;
  const fraction = (stamp: string) => (/\.(\d+)/.exec(stamp)?.[1] ?? "").padEnd(9, "0").slice(3, 9);
  return fraction(a) < fraction(b) ? -1 : fraction(a) > fraction(b) ? 1 : 0;
}

/**
 * The container's immutable id when this deployment owns it (the 64-hex id plus the owner, name and prefix labels),
 * undefined when it does not, null when aborted. Logs and metrics read only what this names.
 */
async function ownedContainerId(
  docker: DockerRunner, identity: { readonly owner: string; readonly name: string; readonly prefix: string }, container: string, signal: AbortSignal
): Promise<string | undefined | null> {
  let result: DockerResult;
  try { result = await docker(["container", "inspect", "--format", CONTAINER_IDENTITY, container], { signal }); }
  catch (error) { if (signal.aborted) return null; throw error; }
  if (signal.aborted) return null;
  if (localField(result, "code") !== 0) return undefined;
  try {
    const inspected = inspectionObject(localField(result, "stdout"), container);
    const labels = inspectionObject(JSON.stringify(localField(inspected, "labels")) ?? "", container);
    const candidate = localField(inspected, "id");
    if (typeof candidate === "string" && /^[0-9a-f]{64}$/.test(candidate) &&
      localField(labels, LABELS.owner) === identity.owner && localField(labels, LABELS.name) === identity.name &&
      localField(labels, LABELS.prefix) === identity.prefix) return candidate;
  } catch { /* Invalid or incomplete ownership evidence is not permission to read logs. */ }
  return undefined;
}

export function localDockerLogs(options: {
  readonly projectRoot: string; readonly name: string; readonly revision?: number;
  readonly tail?: number; readonly follow?: boolean; readonly docker?: DockerRunner;
  /** An RFC3339 time: Docker starts there, and earlier timestamped lines are dropped; undated lines remain. */
  readonly since?: string;
}): AsyncIterable<LocalLogEvent> {
  const controller = new AbortController(), iterator = localDockerLogStream(options, controller);
  const close = iterator.return.bind(iterator), fail = iterator.throw.bind(iterator);
  // Abort before queuing closure: a generator may be awaiting inspection or its next log line. Defined as own properties: the
  // omega CLI freezes the built-in prototypes, so an assignment over the inherited read-only methods would throw.
  Object.defineProperty(iterator, "return", { value: (value: undefined) => { controller.abort(); return close(value); }, writable: true, configurable: true });
  Object.defineProperty(iterator, "throw", { value: (error: unknown) => { controller.abort(); return fail(error); }, writable: true, configurable: true });
  return iterator;
}

async function* localDockerLogStream(options: Parameters<typeof localDockerLogs>[0], controller: AbortController): AsyncGenerator<LocalLogEvent> {
  const { projectRoot, name, record } = localManagementRecord(options);
  const tail = Object.hasOwn(options, "tail") ? options.tail : undefined;
  if (tail !== undefined && (!Number.isInteger(tail) || tail < 0 || tail > 100000)) {
    throw new LocalDeployError("Docker log tail must be an integer from 0 to 100000.");
  }
  const since = Object.hasOwn(options, "since") ? options.since : undefined;
  const bound = since === undefined ? undefined : typeof since === "string" && RFC3339.exec(since)?.[0] === since ? Date.parse(since.toUpperCase()) : NaN;
  if (bound !== undefined && !Number.isFinite(bound)) throw new LocalDeployError("Docker log since must be an RFC3339 time.");
  if (record === undefined) { yield { kind: "end", reason: "no container" }; return; }
  const explicit = Object.hasOwn(options, "revision") ? options.revision : undefined;
  const selected = explicit ?? localField(record, "current");
  const item = localField(record, "revisions").find((entry) => localField(entry, "revision") === selected);
  if (item === undefined) { yield { kind: "end", reason: "no such revision" }; return; }
  let revision = localField(item, "revision");
  const docker = (Object.hasOwn(options, "docker") ? options.docker : undefined) ?? spawnDocker();
  const follow = Object.hasOwn(options, "follow") && options.follow === true;
  const owner = createHash("sha256").update(realpathSync(projectRoot)).digest("hex"), prefix = localField(record, "prefix");
  const ownedId = (container: string) => ownedContainerId(docker, { owner, name, prefix }, container, controller.signal);
  let id = await ownedId(localField(item, "container"));
  if (id === null) return;
  if (id === undefined) {
    // A revision that failed: its container was removed, and its last output was kept beside the record. A revision the
    // record says is live did not fail, whatever file is there.
    const kept = localField(item, "status") === "live" ? undefined : readRevisionLog(projectRoot, name, revision);
    if (kept === undefined) { yield { kind: "end", reason: "no container" }; return; }
    yield { kind: "line", stream: "stderr", line: `[omega: revision ${revision} failed and its container was removed; its last output follows]` };
    for (const line of tail === undefined ? kept : kept.slice(Math.max(0, kept.length - tail))) yield { kind: "line", stream: "stderr", line };
    yield { kind: "end", reason: "complete" };
    return;
  }
  // lastStamp: the latest Docker stamp read from the current container (stdout or stderr), from the daemon's clock,
  // cleared when the follow switches revisions; resumeAfter: on a resumed container,
  // lines stamped at or before it were already read (Docker's --since is inclusive).
  let logSince = since, lastStamp: string | undefined, resumeAfter: string | undefined;
  for (let first = true; ; first = false) {
    // Only the first container takes --tail; a later revision is read from its start, a restored one from where it left.
    const args = ["logs", ...(first && tail !== undefined ? ["--tail", String(tail)] : []), ...(follow ? ["--follow"] : []), ...(logSince === undefined ? [] : ["--since", logSince]), "--timestamps", id];
    let pending: LocalLogEvent[] = [], wake: (() => void) | undefined, done = false, missing = false, active = true, failure: unknown, dropped = 0;
    // Drain arriving lines while the process is alive; never wait for or replay its captured output.
    const task = docker(args, { signal: controller.signal, onStreamLine: (stream, line) => {
      if (!active || controller.signal.aborted) return;
      const stamp = RFC3339.exec(line);
      if (stamp !== null && resumeAfter !== undefined && stampOrder(stamp[0], resumeAfter) <= 0) return;
      // stdout and stderr arrive on separate pipes, so only a later stamp moves the resume point.
      if (stamp !== null && (lastStamp === undefined || stampOrder(stamp[0], lastStamp) > 0)) lastStamp = stamp[0];
      if (stamp !== null && bound !== undefined && Date.parse(stamp[0].toUpperCase()) < bound) return;
      if (pending.length === 1000) { pending.shift(); dropped += 1; }
      // A pending drop marker occupies one of the 1000 slots, ahead of retained lines.
      if (dropped > 0 && pending.length === 999) { pending.shift(); dropped += 1; }
      pending.push({ kind: "line", stream, line }); wake?.();
    } })
      .then((logged) => {
        if (localField(logged, "code") !== 0) {
          missing = /No such container/i.test(localField(logged, "stderr"));
          if (!missing) failure = new LocalDeployError("Could not read Docker logs.");
        }
      }).catch((error: unknown) => { failure = error ?? new LocalDeployError("Could not read Docker logs."); })
      .finally(() => { done = true; wake?.(); });
    try {
      while (!controller.signal.aborted && (!done || pending.length > 0)) {
        if (pending.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        else if (dropped > 0) {
          const count = dropped; dropped = 0;
          yield { kind: "line", stream: "stderr", line: `[omega: ${count} log lines dropped while the reader was slow]` };
        } else yield pending.shift()!;
      }
      if (controller.signal.aborted) return;
    } finally { active = false; pending = []; if (!done) controller.abort(); }
    await task;
    if (failure !== undefined) throw failure;
    const endedAt = new Date().toISOString();
    let stopped = false;
    if (follow && !missing) {
      // A completed logs process must leave the shared signal live for this inspection.
      let state: DockerResult;
      try { state = await docker(["container", "inspect", "--format", "{{.State.Running}}", id], { signal: controller.signal }); }
      catch (error) { if (controller.signal.aborted) return; throw error; }
      if (controller.signal.aborted) return;
      missing = localField(state, "code") !== 0;
      stopped = !missing && localField(state, "stdout").trim() === "false";
    }
    // Following "current" (no explicit --revision) moves to the revision a redeploy made current, as fly logs does.
    let next = follow && explicit === undefined ? await nextLocalRevision(projectRoot, name, revision, controller.signal) : undefined;
    if (controller.signal.aborted) return;
    if (next !== undefined && localField(next, "revision") === revision) {
      // A restore that is not running ends the follow as a stopped container does, with no marker for the revision already followed.
      let restoredState: DockerResult;
      try { restoredState = await docker(["container", "inspect", "--format", "{{.State.Running}}", id], { signal: controller.signal }); }
      catch (error) { if (controller.signal.aborted) return; throw error; }
      if (controller.signal.aborted) return;
      if (localField(restoredState, "code") !== 0) { missing = true; next = undefined; }
      else if (localField(restoredState, "stdout").trim() !== "true") { stopped = true; next = undefined; }
    }
    if (next !== undefined) {
      // The same revision again means a failed redeploy restored it: resume where its stream ended, not from its start.
      const restored = localField(next, "revision") === revision;
      const nextId = await ownedId(localField(next, "container"));
      if (nextId === null) return;
      if (nextId !== undefined) {
        yield { kind: "revision", from: revision, to: localField(next, "revision") };
        // A restored container resumes after the latest line read from it, by Docker's own stamp (the host's clock
        // only when none carried one), unless the user's --since is later. A new revision starts with no stamp read.
        const resume = lastStamp ?? endedAt;
        const fromResume = restored && (since === undefined || stampOrder(since, resume) <= 0);
        logSince = fromResume ? resume : since;
        resumeAfter = fromResume && lastStamp !== undefined ? lastStamp : undefined;
        if (!restored) lastStamp = undefined;
        revision = localField(next, "revision"); id = nextId;
        continue;
      }
      missing = true;
    }
    controller.abort();
    yield { kind: "end", reason: missing ? "no container" : stopped ? "container stopped" : "complete" };
    return;
  }
}

/** How long a follow waits for a redeploy holding the lifecycle lock to commit its new revision, and how often it looks. */
const CUTOVER_WAIT_MS = 600_000, CUTOVER_POLL_MS = 250;

/**
 * The revision the record names as current when it is no longer `from`. While a live deploy holds the lifecycle lock
 * (a same-port redeploy stops the old container before it commits the new one), re-read on a short poll; a deploy
 * that ends with `from` still current (a failed redeploy restored it) returns `from`. Otherwise, and after teardown,
 * there is none.
 */
async function nextLocalRevision(projectRoot: string, name: string, from: number, signal: AbortSignal) {
  const until = Date.now() + CUTOVER_WAIT_MS;
  for (let waited = false; ; waited = true) {
    // The lock is read before the record: a deploy that commits and releases in between is still seen.
    const busy = deployInProgress(projectRoot, name);
    let record: LocalDeploymentRecord | undefined;
    try { record = readLocalRecord(projectRoot, name); } catch { return undefined; }
    if (record === undefined) return undefined;
    const current = localField(record, "current");
    if (current !== null && (current !== from || (waited && !busy))) {
      return localField(record, "revisions").find((entry) => localField(entry, "revision") === current);
    }
    if (signal.aborted || Date.now() >= until || !busy) return undefined;
    await new Promise<void>((resolve) => {
      const wake = () => { clearTimeout(timer); signal.removeEventListener("abort", wake); resolve(); };
      const timer = setTimeout(wake, CUTOVER_POLL_MS);
      signal.addEventListener("abort", wake, { once: true });
    });
  }
}

function deployInProgress(projectRoot: string, name: string): boolean {
  try {
    const held: unknown = JSON.parse(readFileSync(path.join(recordDirectory(realpathSync(projectRoot), name), "lifecycle-lock.json"), "utf8"));
    const pid = controlField(held, "pid");
    if (controlField(held, "op") !== "deploy" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return controlField(error, "code") === "EPERM"; }
  } catch { return false; }
}

export interface TeardownReport {
  /** The containers removed, by name. */
  readonly containers: readonly string[];
  /** The tags of the images removed (an untagged image has none: it is in `untaggedImages`). */
  readonly images: readonly string[];
  /** The volumes removed, by name: the run store's and any other of the deployment's (its front's state, a Postgres run store's data). */
  readonly volumes: readonly string[];
  readonly keptData: boolean;
  /** The networks removed, by name. */
  readonly networks: readonly string[];
  /** The access token file, when it was there before the teardown and is gone after it; else null. */
  readonly tokenFile: string | null;
  /** The ids (`sha256:…`) of the removed images that had no tag, so are not in `images`. */
  readonly untaggedImages: readonly string[];
}

/** What a teardown would remove, read from Docker and the record without changing anything (the CLI shows it before it asks). */
export interface TeardownPreview {
  /** True when the record exists or anything was inventoried (containers, images, volumes, networks) or the token file exists. */
  readonly found: boolean;
  readonly containers: readonly string[];
  /** Every image tag, de-duplicated, in the inventory's order (an untagged image has none: it is in `untaggedImages`). */
  readonly images: readonly string[];
  /** How many inventoried images have no tag. */
  readonly untaggedImages: number;
  /** The inventoried images that have no tag, by id (sha256:...), in the inventory's order. */
  readonly untaggedImageIds: readonly string[];
  readonly volumes: readonly string[];
  /** The run store's volume: the record's, else the one the names give. */
  readonly runStoreVolume: string;
  readonly networks: readonly string[];
  /** The access token file's path when it exists, else null. */
  readonly tokenFile: string | null;
}

function keptSecretsOf(projectRoot: string, prefix: string, name: string, readNames: boolean) {
  if (!existsSync(projectRoot)) return undefined;
  const scope = { projectRoot, prefix, name };
  const file = localDeploySecretsPath(scope);
  if (!readNames) checkLocalDeploySecrets(scope);
  const names = readNames ? Object.keys(readLocalDeploySecrets(scope)).sort() : [];
  return existsSync(file) ? { scope, file, names } : undefined;
}

/** Strictly read-only: the same ownership check and inventory `teardownLocalDocker` removes from, without removing, pruning, stopping or writing anything. */
export async function previewTeardownLocalDocker(options: {
  readonly projectRoot: string; readonly name: string; readonly prefix?: string; readonly docker?: DockerRunner;
  readonly onKeptSecrets?: (file: string, names: readonly string[]) => void;
  readonly deploymentEnvironment?: LocalDeploymentEnvironment;
}): Promise<TeardownPreview> {
  const docker = options.docker ?? spawnDocker();
  const record = readLocalRecord(options.projectRoot, options.name);
  if (Object.hasOwn(options, "deploymentEnvironment")) assertLocalDeploymentEnvironment(options.name, record, options.deploymentEnvironment);
  const prefix = record?.prefix ?? options.prefix ?? DEFAULT_RESOURCE_PREFIX;
  const inventory: NamespaceInventory = { containers: [], images: [], volumes: [], networks: [] };
  await checkLocalNamespaceOwner(docker, options.projectRoot, prefix, options.name, record, inventory);
  const kept = options.onKeptSecrets === undefined ? undefined : keptSecretsOf(options.projectRoot, prefix, options.name, true);
  if (kept !== undefined) options.onKeptSecrets?.(kept.file, kept.names);
  const tokenFile = tokenFileOf(options.projectRoot, options.name), tokenExists = existsSync(tokenFile);
  const containers = inventory.containers.map((item) => item.name), volumes = inventory.volumes.map((item) => item.name), networks = inventory.networks.map((item) => item.name);
  const images = [...new Set(inventory.images.flatMap((item) => item.tags))];
  return {
    found: record !== undefined || containers.length > 0 || inventory.images.length > 0 || volumes.length > 0 || networks.length > 0 || tokenExists || kept !== undefined,
    containers, images, untaggedImages: inventory.images.filter((item) => item.tags.length === 0).length,
    untaggedImageIds: inventory.images.filter((item) => item.tags.length === 0).map((item) => item.id), volumes,
    runStoreVolume: record?.volume ?? localNames(prefix, options.name).volume, networks, tokenFile: tokenExists ? tokenFile : null
  };
}

export async function teardownLocalDocker(options: {
  readonly projectRoot: string; readonly name: string; readonly prefix?: string; readonly keepData?: boolean; readonly docker?: DockerRunner;
  readonly deploymentEnvironment?: LocalDeploymentEnvironment;
  /** Optional human-output observations, separate from the stable JSON report. Never changes deletion decisions. */
  readonly onObserved?: (facts: { found: boolean; dataRetained: boolean; nothingFound: boolean }) => void;
  readonly manageKeptSecrets?: boolean;
  readonly onKeptSecrets?: (file: string) => void;
}): Promise<TeardownReport> {
  options = { ...options };
  const keepData = Object.hasOwn(options, "keepData") && options.keepData === true;
  const docker = options.docker ?? spawnDocker();
  const record = readLocalRecord(options.projectRoot, options.name);
  if (Object.hasOwn(options, "deploymentEnvironment")) assertLocalDeploymentEnvironment(options.name, record, options.deploymentEnvironment);
  const prefix = record?.prefix ?? options.prefix ?? DEFAULT_RESOURCE_PREFIX;
  const inventory: NamespaceInventory = { containers: [], images: [], volumes: [], networks: [] };
  await checkLocalNamespaceOwner(docker, options.projectRoot, prefix, options.name, record, inventory);
  const keptSecrets = Object.hasOwn(options, "manageKeptSecrets") && options.manageKeptSecrets === true ? keptSecretsOf(options.projectRoot, prefix, options.name, false) : undefined;
  const filters = labelFilters(prefix, options.name);
  // Best-effort read-only observations cannot turn a successful teardown into a failure. Unknown is
  // not empty: without a complete observation the CLI must retain its old, unqualified counts.
  const observe = async (args: readonly string[]): Promise<string[] | undefined> => {
    if (options.onObserved === undefined) return undefined;
    try { const result = await docker(args); return result.code === 0 ? lines(result.stdout) : undefined; }
    catch { return undefined; }
  };
  const imageQuery = ["image", "ls", "--all", ...filters, "--format", "{{.ID}}"];
  const volumeQuery = ["volume", "ls", ...filters, "--format", "{{.Name}}"];
  const beforeImages = await observe(imageQuery);
  const beforeVolumes = keepData ? await observe(volumeQuery) : undefined;
  const observedToken = () => {
    if (options.onObserved === undefined || !keepData) return undefined;
    try { return readTokenFile(tokenFileOf(options.projectRoot, options.name)); } catch { return undefined; }
  };
  if (Object.hasOwn(options, "deploymentEnvironment")) {
    assertLocalDeploymentEnvironment(options.name, readLocalRecord(options.projectRoot, options.name), options.deploymentEnvironment);
  }
  const beforeToken = observedToken();
  const tokenFile = tokenFileOf(options.projectRoot, options.name), tokenBefore = existsSync(tokenFile);
  const containers = inventory.containers.map((item) => item.name);
  if (containers.length > 0) await dockerOk(docker, ["rm", "--force", ...inventory.containers.map((item) => item.id)]);
  for (const network of inventory.networks) await dockerOk(docker, ["network", "rm", network.id]);
  const networks = inventory.networks.map((item) => item.name);
  const runStore = localNames(prefix, options.name).volume;
  const keepImages = keepData && (record !== undefined || inventory.volumes.some(volume => volume.name === runStore));
  const images = keepImages ? [] : [...new Set(inventory.images.flatMap((item) => item.tags))];
  const removedImages = keepImages ? [] : await removeCapturedImages(docker, inventory.images.map((item) => item.id));
  const volumes: string[] = [];
  if (!keepData) {
    for (const volume of inventory.volumes) {
      const identity = await dockerOk(docker, ["volume", "inspect", "--format", VOLUME_IDENTITY, volume.name]);
      if (identity.trim() !== volume.identity) {
        throw new LocalDeployError(`Docker volume ${volume.name} changed since ownership verification; no replacement volume was removed. Pass a distinct --name or --prefix.`);
      }
      await dockerOk(docker, ["volume", "rm", "--force", volume.name]);
      volumes.push(volume.name);
    }
    // The run store's volume (and with it the deployment's mask rows) is gone: so is its mask key, whatever history is retained.
    rmSync(maskKeyFileOf(options.projectRoot, options.name), { force: true });
    removeLocalRecord(options.projectRoot, options.name);
  } else if (record !== undefined) {
    // The volume and token stay; no removed boot may retain control or cutover authority.
    const own = { ...options };
    if (Object.hasOwn(record, "managed") || Object.hasOwn(record, "pendingCutover") || Object.hasOwn(record, "front")) {
      retireManagedBoots(own.projectRoot, own.name, localRecordGeneration(record));
    } else {
      writeLocalRecord(own.projectRoot, { ...record, current: null, revisions: record.revisions.map((item) => item.status === "failed" ? item : ({ ...item, status: "replaced" as const })) }, localRecordGeneration(record));
    }
  }
  if (keepData) {
    const own = { ...options }, directory = recordDirectory(own.projectRoot, own.name);
    for (const file of existsSync(directory) ? readdirSync(directory) : []) {
      // A kept revision log holds a revision's raw output (logs masks only the serve token): it goes with the credentials.
      if (/^control-r.*\.credential$/.test(file) || file === RETIRED_STOP_MARKER || REVISION_LOG_FILE.test(file)) rmSync(path.join(directory, file), { force: true });
    }
  }
  if (options.onObserved !== undefined) {
    const afterImages = await observe(imageQuery);
    const afterContainers = await observe(["container", "ls", "--all", ...filters, "--format", "{{.Names}}"]);
    const afterVolumes = await observe(volumeQuery);
    const prunedImage = beforeImages?.some((id) => afterImages !== undefined && !afterImages.includes(id)) === true;
    const found = record !== undefined || containers.length > 0 || images.length > 0 || removedImages.length > 0 || volumes.length > 0 || prunedImage || keptSecrets !== undefined;
    const dataRetained = keepData && record !== undefined && beforeVolumes?.includes(record.volume) === true &&
      afterVolumes?.includes(record.volume) === true && beforeToken !== undefined && observedToken() === beforeToken;
    const nothingFound = !found && beforeImages?.length === 0 && afterImages?.length === 0 &&
      afterContainers?.length === 0 && afterVolumes?.length === 0 && (!keepData || beforeVolumes?.length === 0);
    options.onObserved({ found, dataRetained, nothingFound });
  }
  const untaggedImages = inventory.images.filter((item) => item.tags.length === 0 && removedImages.includes(item.id)).map((item) => item.id);
  if (keptSecrets !== undefined) {
    if (!keepData) clearLocalDeploySecrets(keptSecrets.scope);
    options.onKeptSecrets?.(keptSecrets.file);
  }
  return { containers, images, volumes, keptData: keepData, networks, tokenFile: tokenBefore && !existsSync(tokenFile) ? tokenFile : null, untaggedImages };
}

// Unlike label-scoped pruning, retries are restricted to this invocation's checked IDs. --no-prune
// also prevents Docker from implicitly deleting untagged parents outside the captured inventory.
async function removeCapturedImages(docker: DockerRunner, ids: readonly string[]): Promise<string[]> {
  const removed: string[] = [];
  let left = [...ids];
  for (let pass = 0; pass < IMAGE_REMOVAL_PASSES && left.length > 0; pass += 1) {
    const retry: string[] = [];
    for (const id of left) {
      if ((await docker(["image", "rm", "--force", "--no-prune", id])).code === 0) removed.push(id);
      else retry.push(id);
    }
    const progress = retry.length < left.length;
    left = retry;
    if (!progress) break;
  }
  if (left.length > 0) {
    throw new LocalDeployError(`Teardown could not remove ${left.length} image(s) of this deployment (${left.join(", ")}); ` +
      "another image is probably built on them. Remove that image, then run teardown again.");
  }
  return removed;
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}
