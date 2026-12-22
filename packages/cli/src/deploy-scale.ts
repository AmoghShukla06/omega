// `omega deploy scale` and `omega deploy sizes` against a control plane that speaks the EE workspace deployments
// contract: set the replica range (one PUT /scaling, fenced on the scale generation read just before), set the size class
// (one POST /revisions/{live}/size, fenced on the live revision read just before; it starts a new revision), read the
// autoscaler's last decisions (--events), and list the size classes. Every argument is checked before the token is read
// or any request is made; a change needs --yes and sends an Idempotency-Key (a fresh UUID, or --idempotency-key to retry
// one). A conflict is reported and never retried.
import { randomUUID } from "node:crypto";
import {
  DEFAULT_DEPLOYMENT_SIZE_OPTIONS,
  DEPLOYMENT_MAX_REPLICAS,
  DEPLOYMENT_SIZES,
  DeploymentClientError,
  listDeploymentSizesWithFallback,
  type DeploymentScale,
  type DeploymentScalingEvent,
  type DeploymentSizeName,
  type DeploymentSizeOption,
} from "@omega/agent-server";
import {
  createDeployOutputRedactor,
  PROFILE_REGISTRY_NOTE,
  type DeployOutputRedactor,
} from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { requireDeployConfirmation } from "./deploy-confirmation.js";
import {
  managementFailure,
  managementName,
  openManagementSession,
  type DeploymentClientFactory,
  type ManagementSession,
} from "./deploy-list.js";
import { ownField, regExpTest } from "./own-fields.js";

/** A scale or sizes argument the command cannot run with: exit 2, before the token is read or any request is made. */
export class DeployScaleUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeployScaleUsageError";
  }
}

/** What the scale flags write: own data on the parsed arguments, as the other management flags do. */
interface ScaleDraft {
  readonly action: string;
}

interface ScaleFlag {
  readonly names: readonly string[];
  readonly value?: string;
  readonly help: string;
  apply(draft: ScaleDraft, value: string): void;
}

const SCALE_USAGE = "--control-plane <url> --token-file <path> --name <name>";

/** `omega deploy scale`'s two forms and `omega deploy sizes`, as the help and refusals print them. */
export function scaleUsage(action: "scale" | "sizes"): string {
  return action === "scale"
    ? `omega deploy scale ${SCALE_USAGE} [--min <n>] [--max <n>] [--size <name>] --yes [--idempotency-key <key>] [--json] [--region <name>]\n` +
        `  omega deploy scale ${SCALE_USAGE} --events [--json] [--region <name>]\n` +
        `  omega deploy scale --local-docker [--project <dir>] [--name <name>] [--prefix <prefix>] [--memory <size>] [--cpus <n>] --yes [--env NAME=value] [--env-file <file>] [--secret <NAME>] [--timeout <seconds>] [--json]`
    : "omega deploy sizes --control-plane <url> --token-file <path> [--json] [--region <name>]\n  omega deploy sizes --local-docker [--project <dir>] [--name <name>] [--json]";
}

export function scaleHelpLines(): string[] {
  return [
    `  ${scaleUsage("scale")}`,
    `                     --min/--max set the replica range (0 <= min <= max <= ${DEPLOYMENT_MAX_REPLICAS}, max >= 1; the control plane's cap may be lower)`,
    "                     with ONE request, fenced on the scale generation read just before: no new revision or restart. A bound",
    `                     not given keeps the current one; the first range needs both. --size ${DEPLOYMENT_SIZES.join("|")} starts a new`,
    "                     revision of the live one with that size (or sets the initial size on omega deploy --control-plane), fenced on the live revision; set it in its own scale command.",
    "                     A conflict prints what is live now and exits 1 without retrying. Each change sends a fresh",
    "                     Idempotency-Key; --idempotency-key <key> repeats an earlier change safely (the key is printed when",
    "                     the outcome is unknown). --events prints the autoscaler's last 50 decisions, newest first.",
    `  ${scaleUsage("sizes")}`,
    "                     list the size classes (CPUs, memory) and whether this control plane's pool has room for each.",
    "                     --local-docker: scale --memory/--cpus starts a new revision from the live revision's image with those",
    "                     limits (a limit not given is kept); sizes prints the Docker host's CPUs and memory and the live limits.",
    "                     --replicas: a local deployment runs one container; its front serves one revision at a time.",
  ];
}

/** The flags only `omega deploy scale` takes. DEPLOY_FLAGS spreads them in while that module loads: rows only, no reads. */
export function scaleFlags(): ScaleFlag[] {
  return [
    {
      names: ["--min"],
      value: "<n>",
      help: `scale: the fewest replicas, 0..${DEPLOYMENT_MAX_REPLICAS} (default: the current minimum)`,
      apply: (d, v) => {
        set(d, "scaleMin", bound(d, "--min", v, 0));
      },
    },
    {
      names: ["--max"],
      value: "<n>",
      help: `scale: the most replicas, 1..${DEPLOYMENT_MAX_REPLICAS} (default: the current maximum)`,
      apply: (d, v) => {
        set(d, "scaleMax", bound(d, "--max", v, 1));
      },
    },
    {
      names: ["--size"],
      value: "<name>",
      help: `deploy, scale: ${DEPLOYMENT_SIZES.join(", ")}; sets the deployment size class (GPU sizes require GPU capacity and never fall back to CPU)`,
      apply: (d, v) => {
        if (d.action !== "scale" && d.action !== "deploy")
          throw new DeployScaleUsageError(
            "--size is for omega deploy scale or omega deploy --control-plane.",
          );
        if (!(DEPLOYMENT_SIZES as readonly string[]).includes(v))
          throw new DeployScaleUsageError(`--size must be one of ${DEPLOYMENT_SIZES.join(", ")}.`);
        set(d, "size", v);
      },
    },
    {
      names: ["--events"],
      help: "scale: print the autoscaler's last decisions instead of changing anything",
      apply: (d) => {
        scaleOnly(d, "--events");
        set(d, "events", true);
      },
    },
    {
      names: ["--replicas"],
      value: "<n>",
      help: "scale --local-docker: the container count; a local deployment runs one container (its front serves one revision at a time)",
      apply: (d, v) => {
        scaleOnly(d, "--replicas");
        const count = regExpTest(/^[0-9]{1,3}$/, v) ? Number(v) : Number.NaN;
        if (!Number.isSafeInteger(count) || count < 1)
          throw new DeployScaleUsageError("--replicas must be a whole number from 1.");
        set(d, "replicas", count);
      },
    },
  ];
}

/** --idempotency-key for scale: the Idempotency-Key to send, to retry an earlier change (default: a fresh UUID). The one
 * --idempotency-key row in deploy-command.ts hands scale and sizes here. */
export function scaleIdempotencyKeyArgument(d: ScaleDraft, v: string): void {
  scaleOnly(d, "--idempotency-key");
  if (!idempotencyKey(v))
    throw new DeployScaleUsageError(
      "--idempotency-key takes 1 to 256 printable ASCII characters without spaces at either end.",
    );
  set(d, "idempotencyKey", v);
}

function set(draft: ScaleDraft, key: string, value: unknown): void {
  Object.defineProperty(draft, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function scaleOnly(draft: ScaleDraft, flag: string): void {
  if (draft.action !== "scale")
    throw new DeployScaleUsageError(`${flag} is for omega deploy scale.`);
}

function bound(draft: ScaleDraft, flag: string, value: string, least: number): number {
  scaleOnly(draft, flag);
  const number = regExpTest(/^[0-9]{1,2}$/, value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < least || number > DEPLOYMENT_MAX_REPLICAS) {
    throw new DeployScaleUsageError(
      `${flag} must be a whole number from ${least} to ${DEPLOYMENT_MAX_REPLICAS}.`,
    );
  }
  return number;
}

function idempotencyKey(value: string): boolean {
  if (value.length === 0 || value.length > 256 || value.trim() !== value) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code > 126) return false;
  }
  return true;
}

/** What `omega deploy scale` and `sizes` need beyond the control plane and a credential: checked before any request. */
export function checkScaleArgs(parsed: DeployArgs): void {
  if (ownField(parsed, "target") === "local-docker") {
    checkLocalScaleArgs(parsed);
    return;
  }
  if (ownField(parsed, "replicas") !== undefined)
    throw new DeployScaleUsageError(
      "--replicas is for omega deploy scale --local-docker; a control plane's replica range is --min and --max.",
    );
  if (parsed.action === "sizes") {
    if (ownField(parsed, "name") !== undefined)
      throw new DeployScaleUsageError(
        `omega deploy sizes lists this control plane's size classes; it takes no --name: ${scaleUsage("sizes")}`,
      );
    return;
  }
  if (parsed.action !== "scale") return;
  const min = ownField(parsed, "scaleMin"),
    max = ownField(parsed, "scaleMax"),
    size = ownField(parsed, "size");
  if (ownField(parsed, "events") === true) {
    if (
      min !== undefined ||
      max !== undefined ||
      size !== undefined ||
      ownField(parsed, "yes") === true ||
      ownField(parsed, "idempotencyKey") !== undefined
    ) {
      throw new DeployScaleUsageError(
        "--events reads the scaling history; it takes no --min, --max, --size, --yes or --idempotency-key.",
      );
    }
    return;
  }
  if (min === undefined && max === undefined && size === undefined) {
    throw new DeployScaleUsageError(
      `omega deploy scale needs --min, --max, --size or --events: ${scaleUsage("scale")}`,
    );
  }
  if (size !== undefined && (min !== undefined || max !== undefined)) {
    throw new DeployScaleUsageError(
      "--size starts a new revision; change --min and --max in a separate omega deploy scale command.",
    );
  }
  if (min !== undefined && max !== undefined && min > max)
    throw new DeployScaleUsageError(`--min ${min} must not exceed --max ${max}.`);
}

/** scale and sizes --local-docker: control-plane options refused by name; more than one replica is the missing capability, named. */
function checkLocalScaleArgs(parsed: DeployArgs): void {
  const local = "with --local-docker use --replicas, --memory and --cpus";
  for (const [key, flag] of [
    ["scaleMin", "--min"],
    ["scaleMax", "--max"],
  ] as const) {
    if (ownField(parsed, key) !== undefined)
      throw new DeployScaleUsageError(`${flag} is a control plane's replica range; ${local}.`);
  }
  for (const [key, flag] of [
    ["size", "--size"],
    ["events", "--events"],
    ["idempotencyKey", "--idempotency-key"],
  ] as const) {
    if (ownField(parsed, key) !== undefined)
      throw new DeployScaleUsageError(
        `${flag} is for a control plane's omega deploy scale; ${local}.`,
      );
  }
  if (parsed.action === "sizes") return;
  const replicas = ownField(parsed, "replicas"),
    limits =
      ownField(parsed, "memorySize") !== undefined ||
      ownField(parsed, "cpuLimit") !== undefined ||
      (ownField(parsed, "clearLimits") ?? []).length > 0;
  if (replicas === undefined && !limits)
    throw new DeployScaleUsageError(
      `omega deploy scale --local-docker needs --memory, --cpus or --replicas: ${scaleUsage("scale")}`,
    );
  if (replicas !== undefined && replicas > 1) {
    throw new DeployScaleUsageError(
      `--replicas ${replicas}: a local deployment runs one container; its front serves one revision at a time.`,
    );
  }
  if (replicas !== undefined && limits)
    throw new DeployScaleUsageError(
      "--replicas 1 changes nothing; scale the limits with --memory and --cpus alone.",
    );
}

/** Runs `omega deploy scale` after parseDeployArgs has checked its arguments. */
export async function deployScaleCommand(
  parsed: DeployArgs,
  io: DeployCommandIo,
  output: DeployOutputRedactor = createDeployOutputRedactor(),
  connect?: DeploymentClientFactory,
): Promise<number> {
  checkScaleArgs(parsed);
  if (ownField(parsed, "events") === true) return scalingEventsCommand(parsed, io, output, connect);
  requireDeployConfirmation({ action: "scale", yes: ownField(parsed, "yes") });
  const name = managementName(parsed);
  const key = ownField(parsed, "idempotencyKey") ?? randomUUID();
  const session = openManagementSession(parsed, io, output, connect);
  try {
    const found = await session.find(name);
    const before = await session.client.get(found.id);
    const size = ownField(parsed, "size");
    if (size !== undefined) return await changeSize(session, name, found.id, before, size, key);
    return await changeScaling(session, parsed, name, found.id, before, key);
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}

async function changeScaling(
  session: ManagementSession,
  parsed: DeployArgs,
  name: string,
  id: string,
  before: { readonly scale?: DeploymentScale | undefined },
  key: string,
): Promise<number> {
  if (session.client.changeScaling === undefined)
    throw new Error("This deployment client cannot change the scale.");
  const current = ownField(before, "scale");
  const givenMin = ownField(parsed, "scaleMin"),
    givenMax = ownField(parsed, "scaleMax");
  const min = givenMin ?? current?.min,
    max = givenMax ?? current?.max;
  if (min === undefined || max === undefined) {
    throw new DeployScaleUsageError(
      `${name} has no replica range yet: give both --min and --max the first time.`,
    );
  }
  if (min > max) {
    throw new DeployScaleUsageError(
      givenMin !== undefined
        ? `--min ${min} is above ${name}'s current maximum ${max}; give --max too.`
        : `--max ${max} is below ${name}'s current minimum ${min}; give --min too.`,
    );
  }
  const generation = current?.generation ?? 0;
  let change;
  try {
    change = await session.client.changeScaling(id, {
      min,
      max,
      expectedGeneration: generation,
      idempotencyKey: key,
    });
  } catch (error) {
    if (error instanceof DeploymentClientError && error.serverCode === "scale_conflict") {
      throw new Error(
        `The scale of ${name} changed while this command ran (generation ${generation} was read); nothing was retried. Read it again with omega deploy status and decide again.`,
      );
    }
    if (error instanceof DeploymentClientError && error.serverCode === "idempotency_conflict")
      throw keyReused(error, name);
    if (error instanceof DeploymentClientError && error.serverCode === "scaling_off") {
      throw new Error(
        "Scaling is off on this control plane: its operator set OMEGA_WORKSPACE_DEPLOY_MAX_REPLICAS to 0, or it predates EE 6fb08253 and has no replica cap set. Ask its operator.",
      );
    }
    throw withRetryKey(error, key);
  }
  const now = change.scale ?? { min, max, generation: generation + 1 };
  session.emit(
    {
      deployment: change.deployment,
      scale: change.scale,
      previous: current ?? null,
      idempotencyKey: key,
    },
    [
      `Scaled ${name}: min ${now.min}, max ${now.max} (was ${current === undefined ? "not configured" : `min ${current.min}, max ${current.max}`}); no new revision or restart.`,
    ],
  );
  return 0;
}

async function changeSize(
  session: ManagementSession,
  name: string,
  id: string,
  before: {
    readonly revision: number;
    readonly liveRevision: number | null;
    readonly size?: string | undefined;
  },
  size: DeploymentSizeName,
  key: string,
): Promise<number> {
  if (session.client.changeSize === undefined)
    throw new Error("This deployment client cannot change the size.");
  // The deployment's size follows its newest revision, not necessarily the live one: it is the live size only when the
  // newest revision is the live one. Otherwise (a resize still building, or one that failed its checks) it is unknown.
  const previous =
    before.liveRevision !== null && before.revision === before.liveRevision
      ? (ownField(before, "size") ?? null)
      : null;
  if (previous === size) {
    session.emit({ deployment: before, size: { requested: size, previous, unchanged: true } }, [
      `${name} is already ${size}; nothing to change.`,
    ]);
    return 0;
  }
  const live = before.liveRevision;
  if (live === null) throw new Error(`${name} has no live revision to resize; deploy it first.`);
  let change;
  try {
    change = await session.client.changeSize(id, live, { size, idempotencyKey: key });
  } catch (error) {
    if (error instanceof DeploymentClientError && error.serverCode === "idempotency_conflict")
      throw keyReused(error, name);
    if (error instanceof DeploymentClientError && error.code === "conflict") {
      const reason =
        error.serverCode === "deployment_busy"
          ? " Another change to this deployment is running; try again once it ends."
          : error.serverCode === "deployment_quarantined"
            ? " Its record is set aside as unreadable: only teardown acts on it."
            : "";
      const now =
        error.liveRevision === null
          ? `live revision ${live} was read, and the control plane did not say which is live now`
          : `revision ${error.liveRevision} is live now (live revision ${live} was read)`;
      throw new Error(
        `The control plane refused to resize ${name} (HTTP 409${error.serverCode === null ? "" : `, ${error.serverCode}`}): ${now}; nothing was retried. Read it again with omega deploy status and decide again.${reason}`,
      );
    }
    if (error instanceof DeploymentClientError && error.serverCode === "sizes_off")
      throw new Error(SIZES_OFF);
    if (error instanceof DeploymentClientError && error.serverCode === "gpu_unsupported") {
      throw new Error(
        `Refused (gpu_unsupported): ${size} requires GPU capacity that this control plane host does not provide; GPU deployments never fall back to CPU. Run omega deploy sizes to inspect available sizes.`,
      );
    }
    if (error instanceof DeploymentClientError && error.serverCode === "size_exceeds_pool") {
      throw new Error(
        `${size} needs more CPU or memory than this control plane's pool has; see omega deploy sizes.`,
      );
    }
    throw withRetryKey(error, key);
  }
  const after = change.deployment;
  const check = session.statusCommand(name);
  const hint =
    check === undefined
      ? ` ${PROFILE_REGISTRY_NOTE}`
      : session.safe(check) === check
        ? ` Check it with: ${check}`
        : "";
  session.emit(
    {
      deployment: after,
      size: { requested: size, previous, fromRevision: live, revision: after.revision },
      idempotencyKey: key,
    },
    [
      `Resizing ${name} to ${size}${previous === null ? "" : ` (was ${previous})`}: revision ${after.revision} (${after.status}) started from live revision ${live}; checks run before it goes live.${hint}`,
    ],
  );
  return 0;
}

/**
 * A change whose outcome is unknown (no answer, or the control plane failed): the key that repeats it. A repeat reads the
 * deployment again, so when the first attempt was made its fence may have moved; the control plane then refuses the
 * repeat (idempotency_conflict or a conflict) rather than changing anything twice, and the message says to check first.
 */
function withRetryKey(error: unknown, key: string): unknown {
  if (
    !(error instanceof DeploymentClientError) ||
    ![
      "network",
      "timeout",
      "server_error",
      "unavailable",
      "invalid_response",
      "rate_limited",
    ].includes(error.code)
  )
    return error;
  return new Error(
    `${error.message} The change may or may not have been made: check it with omega deploy status, and if it was not, repeat the same command with --idempotency-key ${key}; a repeat never changes anything twice.`,
  );
}

/** The control plane holds this key for a different request: most often an earlier attempt that went through. */
function keyReused(error: DeploymentClientError, name: string): Error {
  return new Error(
    `${error.message} This Idempotency-Key was already used for a different request (often an earlier attempt that went through, after which ${name} changed). Check ${name} with omega deploy status; to change it again, run the command without --idempotency-key.`,
  );
}

const SIZES_OFF =
  "Sizes are off on this control plane. They are on by default at EE 6fb08253 or later; ask its operator.";

async function scalingEventsCommand(
  parsed: DeployArgs,
  io: DeployCommandIo,
  output: DeployOutputRedactor,
  connect?: DeploymentClientFactory,
): Promise<number> {
  const name = managementName(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  let events: readonly DeploymentScalingEvent[], deploymentId: string;
  try {
    const found = await session.find(name);
    if (session.client.scalingEvents === undefined)
      throw new Error("This deployment client cannot read scaling events.");
    ({ deploymentId, events } = await session.client.scalingEvents(found.id));
  } catch (error) {
    if (error instanceof DeploymentClientError && error.serverCode === "autoscale_off") {
      throw new Error(
        `Autoscaling is off for ${name} (a fixed, uncapped or disabled scale), so no scaling events are recorded.`,
      );
    }
    throw managementFailure(error, parsed);
  }
  session.emit({ deployment: { id: deploymentId, name }, events }, eventLines(name, events));
  return 0;
}

function eventLines(name: string, events: readonly DeploymentScalingEvent[]): string[] {
  if (events.length === 0) return [`No scaling events recorded for ${name}.`];
  const width = Math.max(24, ...events.map((item) => item.at.length));
  const row = (cells: readonly string[]) =>
    `  ${cells[0]!.padEnd(width)}  ${cells[1]!.padEnd(7)}  ${cells[2]!.padEnd(7)}  ${cells[3]!.padEnd(8)}  ${cells[4]!.padEnd(9)}  ${cells[5]!.padEnd(9)}  ${cells[6]!.padEnd(6)}  ${cells[7]!.padEnd(5)}  ${cells[8]!}`;
  return [
    `${name}: ${events.length} scaling event${events.length === 1 ? "" : "s"}, newest first.`,
    row([
      "at",
      "action",
      "replica",
      "outcome",
      "trigger",
      "in-flight",
      "target",
      "range",
      "clamped",
    ]),
    ...events.map((item) =>
      row([
        item.at,
        item.kind,
        String(item.index),
        item.outcome,
        item.reason.trigger,
        item.reason.inFlightPerReplica.toFixed(2),
        Number.isInteger(item.reason.target)
          ? String(item.reason.target)
          : item.reason.target.toFixed(2),
        `${item.reason.min}-${item.reason.max}`,
        item.reason.clamped ?? "-",
      ]),
    ),
  ];
}

/** Read the live size catalog from EE (`GET sizes?includeGpu=1`) when reachable, falling back to `DEFAULT_DEPLOYMENT_SIZE_OPTIONS` offline. */
export async function fetchAvailableSizes(
  client: Pick<ManagementSession["client"], "sizes"> | undefined,
  includeGpu = true,
): Promise<{
  readonly sizes: readonly DeploymentSizeOption[];
  readonly source: "live" | "fallback";
}> {
  return listDeploymentSizesWithFallback(client, { includeGpu });
}

/** Runs `omega deploy sizes`: the size classes this control plane offers (including GPU presets via `GET sizes?includeGpu=1`). */
export async function deploySizesCommand(
  parsed: DeployArgs,
  io: DeployCommandIo,
  output: DeployOutputRedactor = createDeployOutputRedactor(),
  connect?: DeploymentClientFactory,
): Promise<number> {
  checkScaleArgs(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  let sizes: readonly DeploymentSizeOption[];
  try {
    if (session.client.sizes === undefined)
      throw new Error("This deployment client cannot list sizes.");
    sizes = await session.client.sizes({ includeGpu: true });
  } catch (error) {
    if (error instanceof DeploymentClientError && error.serverCode === "sizes_off")
      throw new Error(SIZES_OFF);
    throw managementFailure(error, parsed);
  }
  session.emit({ sizes }, sizeLines(sizes));
  return 0;
}

/** Exported default catalog reference for callers that need the bundled GPU-aware size list offline. */
export const OFFLINE_DEPLOYMENT_SIZES = DEFAULT_DEPLOYMENT_SIZE_OPTIONS;

function formatGpuCell(item: DeploymentSizeOption): string {
  if (item.gpu === undefined) return "-";
  const vramGiB = Math.round(item.gpu.vramMiB / 1024);
  return `${item.gpu.count}x ${item.gpu.model} (${vramGiB} GiB)`;
}

function sizeLines(sizes: readonly DeploymentSizeOption[]): string[] {
  if (sizes.length === 0) return ["This control plane offers no size classes."];
  const idWidth = Math.max(8, ...sizes.map((item) => item.id.length));
  const memWidth = Math.max(10, ...sizes.map((item) => `${item.memoryMiB} MiB`.length));
  const showGpu = sizes.some(
    (item) => item.gpu !== undefined || item.unavailableReason !== undefined,
  );
  if (!showGpu) {
    const row = (cells: readonly string[]) =>
      `${cells[0]!.padEnd(idWidth)}  ${cells[1]!.padEnd(6)}  ${cells[2]!.padEnd(memWidth)}  ${cells[3]!}`;
    return [
      row(["size", "cpus", "memory", "available"]),
      ...sizes.map((item) =>
        row([item.id, item.cpus, `${item.memoryMiB} MiB`, item.available ? "yes" : "no"]),
      ),
    ];
  }
  const gpuCells = sizes.map(formatGpuCell);
  const gpuWidth = Math.max(3, ...gpuCells.map((cell) => cell.length));
  const row = (cells: readonly string[]) =>
    `${cells[0]!.padEnd(idWidth)}  ${cells[1]!.padEnd(6)}  ${cells[2]!.padEnd(memWidth)}  ${cells[3]!.padEnd(9)}  ${cells[4]!.padEnd(gpuWidth)}${cells[5] ? `  ${cells[5]}` : ""}`;
  return [
    row(["size", "cpus", "memory", "available", "gpu", "notes"]),
    ...sizes.map((item, idx) =>
      row([
        item.id,
        item.cpus,
        `${item.memoryMiB} MiB`,
        item.available ? "yes" : "no",
        gpuCells[idx]!,
        item.unavailableReason ?? "",
      ]),
    ),
  ];
}
