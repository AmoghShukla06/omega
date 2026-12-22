import { readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_RESOURCE_PREFIX, deploymentNameFrom, localDockerEnv, LocalDeployError, readLocalBuildLog, readLocalReleaseLog, localDockerLogs, localDockerMetrics, localDockerRevisions, readLocalRecord, tokenFileOf, restartLocalDocker, resumeLocalDocker, rollbackLocalDocker, stopLocalDocker, rotateLocalDockerToken, localDockerSizes, scaleLocalDocker, KEPT_REVISION_IMAGES, rollbackTargets, type LocalRollback, LocalSecretsNeededError, recordRelease, assertLocalDeploymentEnvironment, localDeploymentEnvironmentKey, type LocalDeploymentEnvironment
} from "@omega/agent-server";
import { LiveRevisionUnproven, LocalDeploySecretsRefused, localActorName, localDeploySecretsPath } from "@omega/agent-server";
import { DeployConfirmationRequired, requireDeployConfirmation, requireResumeConfirmation, requireUnreadStopConfirmation, type ResumeStop } from "./deploy-confirmation.js";
import { failureMessage, releaseFailureLines, retryScope, timedOutWords } from "./deploy-release.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";

/** Default local Docker health/cutover retry window in seconds when `--timeout` is omitted (matches `LOCAL_HEALTH_TIMEOUT_S`). */
const DEFAULT_LOCAL_TIMEOUT_S = 120;
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { logFilters } from "./deploy-logs.js";
import { format } from "./deploy-metrics.js";
import { cutForDisplay, cutShaped, HEX_SHAPE, maskForDisplay } from "./display-cut.js";
import { mayBePrinted, mayReadFromEnvironment, revisionIsThisMachines, WITHHELD_NAMES_NOTE } from "./deploy-local-record-proof.js";

import { announceKept, keptValues, LocalSecretInputRefused, secretScope } from "./deploy-local-kept-secrets.js";
import { projectEnvironment } from "./deploy-project-env.js";

function own<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

/** The IMAGE cell of a revision whose image a deploy removed (it fell out of the kept history): a rollback to it is refused. Said once, here
 * and nowhere else in the row. (A redeploy builds the current source as a new revision; it does not bring this one back.) */
export const IMAGE_REMOVED = "image removed";

/** The line under the revision rows when a row's IMAGE shows `(image from rN)`: what that marks. */
export const IMAGE_FROM_NOTE = `"(image from rN)": the image deploy rN built, re-tagged by env set, env unset, scale or rollback.`;

/**
 * The line after the revision rows: `Rollback targets: r10, r11, r12, r13 (r14 is live)`, or `Rollback targets: none (r2 is live)`. The
 * revisions are `rollbackTargets`, the list a refused rollback prints after `Valid rollback targets:` (rollbackTargetsSentence), in its order.
 */
export function rollbackTargetsLine(record: Parameters<typeof rollbackTargets>[0]): string {
  const targets = rollbackTargets(record), live = typeof record.current === "number" ? ` (r${record.current} is live)` : "";
  return `Rollback targets: ${targets.length === 0 ? "none" : targets.map((n) => `r${n}`).join(", ")}${live}`;
}

/** The header of `omega deploy revisions --local-docker`'s text output: one IMAGE column says what is served and whether a rollback has an image to
 * serve; CHANGE, last, says what made the revision. */
export const REVISIONS_HEADER = ["REV", "STATUS", "DEPLOYED", "IMAGE", "BUNDLE", "CHANGE"] as const;

/** A replaced revision whose container still runs while no deploy is stopping it. */
export const RETIRED_RUNNING = "retired, still running (the next deploy stops it)";

/** A replaced revision whose container a deploy is stopping reads as draining, with its window when it is known. */
export function drainingStatus(seconds: unknown): string {
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? `draining (stop window ${seconds} s)` : "draining";
}

/** A recorded bundle hash's first 12 hex digits; a record can hold any text, so anything else prints as the placeholder. */
function shortSha(value: unknown): string {
  return typeof value === "string" ? cutShaped(value, 12, HEX_SHAPE) : "-";
}

/** A container's uptime as a person reads it: `42s`, `7m`, `1h2m`, `2d3h`; never `0h0m` for one that started seconds ago. */
export function uptimeWords(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  if (whole < 60) return `${whole}s`;
  if (whole < 3600) return `${Math.floor(whole / 60)}m`;
  if (whole < 86400) return `${Math.floor(whole / 3600)}h${Math.floor(whole / 60) % 60}m`;
  return `${Math.floor(whole / 86400)}d${Math.floor(whole / 3600) % 24}h`;
}

/** Labelled lines in one block: two spaces, the label padded to the longest one, two spaces, the value. */
export function labelledBlock(rows: readonly (readonly [label: string, value: string])[]): string[] {
  const width = Math.max(0, ...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`);
}

/**
 * status's Revisions value: the current revision (`rN live`, `rN stopped` when stopped, the missing-container line, or `none live`), then counts of earlier ones (draining or
 * still running, replaced, image removed, failed), then the list command: `r11 live; 10 earlier: 6 replaced, 3 image removed, 1 failed; see omega
 * deploy revisions ...`. A failed revision counts as failed whether or not its image is gone; one that went live and lost its image counts as image removed.
 */
export function revisionsSummary(record: { readonly current: number | null; readonly revisions: readonly object[] },
  retired: { readonly draining?: number; readonly drainSeconds?: unknown; readonly stuck?: number; readonly missing?: string; readonly stopped?: boolean }, see: string): string {
  // `missing`: the live revision's container is gone (status.state "missing"), so it is not shown as plainly live.
  const live = typeof record.current === "number" ? retired.missing ?? (retired.stopped === true ? `r${record.current} stopped` : `r${record.current} live`) : "none live";
  const earlier = record.revisions.filter((item) => own(item as { revision?: unknown }, "revision") !== record.current);
  if (earlier.length === 0) return live;
  const counts = new Map<string, { rank: number; count: number }>();
  for (const item of earlier) {
    const status = own(item as { status?: unknown }, "status"), revision = own(item as { revision?: unknown }, "revision");
    const [word, rank] = status === "failed" ? ["failed", 4] as const
      : revision === retired.draining ? [drainingStatus(retired.drainSeconds), 0] as const
      : revision === retired.stuck ? [RETIRED_RUNNING, 1] as const
      : own(item as { imageRemoved?: unknown }, "imageRemoved") === true ? [IMAGE_REMOVED, 3] as const
      : status === "replaced" ? ["replaced", 2] as const : [String(status), 5] as const;
    counts.set(word, { rank, count: (counts.get(word)?.count ?? 0) + 1 });
  }
  const parts = [...counts].sort((a, b) => a[1].rank - b[1].rank).map(([word, { count }]) => `${count} ${word}`);
  return `${live}; ${earlier.length} earlier: ${parts.join(", ")}; ${see}`;
}

/**
 * A rollback or scale of a managed deployment (one with a committed managed receipt) must be managed, with or without a front:
 * its managed store refuses an unmanaged stop-then-start, and behind a front the front owns the port. It cuts over at the
 * generation the record last committed, as a default managed redeploy does, and the first such change adds the front. An
 * unmanaged deployment is unchanged, and so is an emergency-stopped one (`stopped` set): with no managed opt-in it reaches the
 * deployer's stopped refusal. Every field is read as own data, so an inherited or getter field gives no managed options.
 */
export function frontManagedRevision(projectRoot: string, name: string): { managedRevision?: { expectedAdmissionGeneration: number; frontCutover: true } } {
  const record: unknown = readLocalRecord(projectRoot, name);
  const field = (value: unknown, key: string): unknown => {
    const descriptor = value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  const generation = field(field(field(record, "managed"), "receipt"), "committedAdmissionGeneration");
  const stopped = field(record, "stopped");
  if ((stopped !== undefined && stopped !== null) || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return {};
  return { managedRevision: { expectedAdmissionGeneration: generation, frontCutover: true } };
}

// Like local status, management needs neither valid project entries nor a credential.
export function localEnvironmentSelection(parsed: DeployArgs, base: string): { name: string; deploymentEnvironment?: LocalDeploymentEnvironment } {
  const environment = own(parsed, "envName");
  if (environment === undefined) return { name: base };
  return { name: localDeploymentEnvironmentKey(base, environment), deploymentEnvironment: { environment, environmentOf: base } };
}

export function checkLocalEnvironment(projectRoot: string, selection: ReturnType<typeof localEnvironmentSelection>): ReturnType<typeof readLocalRecord> {
  const { name, deploymentEnvironment } = selection;
  const record = readLocalRecord(projectRoot, name);
  if (deploymentEnvironment !== undefined || (record !== undefined && own(record, "environment") !== undefined)) assertLocalDeploymentEnvironment(name, record, deploymentEnvironment);
  return record;
}

export function localProjectName(projectRoot: string): string {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path.join(projectRoot, "omega.studio.json"), "utf8"));
    if (manifest !== null && typeof manifest === "object" && Object.hasOwn(manifest, "name")) {
      const candidate = (manifest as { name: unknown }).name;
      if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
    }
  } catch { /* A manifest is optional for local management. */ }
  return path.basename(projectRoot);
}

export function location(parsed: DeployArgs): { projectRoot: string; name: string; record: ReturnType<typeof readLocalRecord> } {
  const projectPath = own(parsed, "projectPath") ?? process.cwd();
  const projectRoot = path.basename(projectPath) === "omega.studio.json" ? path.dirname(projectPath) : projectPath;
  const selection = localEnvironmentSelection(parsed, own(parsed, "name") ?? deploymentNameFrom(localProjectName(projectRoot)));
  // The record the environment check read is returned with it, so a caller that reads the record (rerunNotice) uses that one read.
  return { projectRoot, name: selection.name, record: checkLocalEnvironment(projectRoot, selection) };
}

function text(value: string, output: DeployOutputRedactor): string {
  return output.text(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
}
function jsonLine(value: unknown, output: DeployOutputRedactor): string {
  return JSON.stringify(output.value(value)).replace(/[\u007f-\u009f]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
/** An AbortController that aborts on SIGINT and SIGTERM; `stop` removes both handlers. */
function interruption(onAbort?: () => void): { signal: AbortSignal; code: () => number; stop: () => void } {
  const controller = new AbortController();
  let received: "SIGINT" | "SIGTERM" | undefined;
  const handlers = (["SIGINT", "SIGTERM"] as const).map((name) => {
    const handler = () => { received ??= name; controller.abort(); onAbort?.(); };
    process.on(name, handler);
    return [name, handler] as const;
  });
  return { signal: controller.signal, code: () => received === "SIGTERM" ? 143 : 130,
    stop: () => { for (const [name, handler] of handlers) process.off(name, handler); } };
}
const DOCKER_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}) /;
const DROPPED = /^\[omega: \d+ log lines dropped while the reader was slow\]$/;
const HINT = "Deploy with omega deploy --local-docker, or check --project, --name and --revision.";

/** The one "not found" line of a local management command: the deployment's name and folder, then how to deploy it or which flags to check. */
export function notFoundLine(name: string, projectRoot: string): string {
  return `No local Docker deployment named ${name} in ${projectRoot}. Deploy it with omega deploy --local-docker, or check --project and --name.`;
}

type LogEvent = ReturnType<typeof localDockerLogs> extends AsyncIterable<infer Event> ? Event : never;

/** Ctrl-C or SIGTERM closes the reader, which ends the follow; the handlers are removed when the command returns. */
export async function localLogsCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  if (own(parsed, "logSource") === "build") return localBuildLog(parsed, io, output); if (own(parsed, "releaseLog") === true) return localReleaseLog(parsed, io, output); let close: (() => void) | undefined;
  const interrupted = interruption(() => close?.());
  try { return await readLocalLogs(parsed, io, output, interrupted, (iterator) => { close = () => { void iterator.return?.(); }; }); }
  finally { interrupted.stop(); }
}

async function readLocalLogs(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor,
  interrupted: { signal: AbortSignal; code: () => number }, onReader: (iterator: AsyncIterator<LogEvent>) => void): Promise<number> {
  const revision = own(parsed, "revision"), tail = own(parsed, "tail"), json = own(parsed, "json") === true;
  // The control plane's filters: a duration becomes one absolute time here; --grep matches the redacted line.
  const { since, grep } = logFilters(parsed), filtered = since !== undefined || grep !== undefined;
  // Match the message, not Docker's --timestamps prefix (the control plane keeps time apart, in at); the reader's
  // dropped-lines notice always shows, so a filtered view still says when lines were lost.
  const matches = (line: string) => grep === undefined || DROPPED.test(line) || line.replace(DOCKER_TIME, "").includes(grep);
  const iterator = localDockerLogs({
    ...(({ projectRoot, name }) => ({ projectRoot, name }))(location(parsed)), follow: own(parsed, "follow") === true,
    ...(revision === undefined ? {} : { revision }), ...(tail === undefined ? {} : { tail }),
    ...(since === undefined ? {} : { since: new Date(Math.max(since, 0)).toISOString() })
  })[Symbol.asyncIterator]();
  onReader(iterator);
  if (interrupted.signal.aborted) { void iterator.return?.(); return interrupted.code(); }
  for (;;) {
    const step = await iterator.next();
    if (step.done === true) break;
    const event: LogEvent = step.value;
    const isLine = Object.hasOwn(event, "kind") && event.kind === "line";
    const isEnd = Object.hasOwn(event, "kind") && event.kind === "end";
    if (json) {
      // Filtered JSON holds matching line records only, not end records, as on the control plane; a revision switch
      // (following the current revision across a redeploy) always shows.
      const rendered = jsonLine(event, output);
      if (isLine ? matches(own(JSON.parse(rendered) as { line?: string }, "line") ?? "") : !(isEnd && filtered)) io.print(rendered);
    }
    if (isLine) {
      if (!json) { const rendered = text(own(event, "line") ?? "", output); if (matches(rendered)) io.print(rendered); }
    } else if (Object.hasOwn(event, "kind") && event.kind === "revision") {
      if (!json) io.print(text(`--- now following revision ${own(event, "to")} ---`, output));
    } else if (Object.hasOwn(event, "kind") && event.kind === "end") {
      const reason = own(event, "reason");
      const success = reason === "complete" || reason === "container stopped";
      if (!success) io.printError(text(`Log ended: ${reason}. ${HINT}`, output));
      else if (!json && reason !== "complete") io.printError(text(`Log ended: ${reason}`, output));
      return success ? 0 : 1;
    }
  }
  if (interrupted.signal.aborted) return interrupted.code();
  io.printError(text(`Log ended without a completion event. ${HINT}`, output));
  return 1;
}

export async function localRevisionsCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const options = location(parsed), revisions = await localDockerRevisions(options);
  if (revisions === undefined) {
    io.printError(text(notFoundLine(options.name, options.projectRoot), output));
    return 1;
  }
  if (own(parsed, "json") === true) {
    for (const item of revisions) io.print(jsonLine(item, output));
    return 0;
  }
  if (revisions.length === 0) return 0;
  // One header, then a row per revision with its columns aligned (the last one is not padded); `*` marks the live revision.
  const entries = recordedEntries(options.projectRoot, options.name);
  // Recorded secret names are named in CHANGE only for a revision proven written on this machine; asked only of a revision whose secrets changed.
  const proven = new Set<number>();
  for (const item of revisions) {
    const revision = own(item, "revision"), imageOf = own(item, "imageOf");
    if (typeof revision !== "number" || typeof imageOf !== "number" || !secretsDiffer(entries?.get(imageOf), entries?.get(revision))) continue;
    if (await revisionIsThisMachines(options.projectRoot, options.name, revision)) proven.add(revision);
  }
  const rows = [{ marker: " ", cells: [...REVISIONS_HEADER] as string[] }, ...revisions.map((item) => ({
    marker: own(item, "current") === true ? "*" : " ",
    cells: [`r${own(item, "revision")}`, revisionStatus(item), String(own(item, "createdAt")), revisionImage(item, revisions),
      shortSha(own(item, "bundleSha256")), revisionChange(item, entries, proven, revisions)].map((cell) => text(cell, output))
  }))];
  const widths = REVISIONS_HEADER.map((_, column) => Math.max(...rows.map((row) => row.cells[column]!.length)));
  for (const row of rows) {
    io.print(`  ${row.marker} ${row.cells.map((cell, column) => column === row.cells.length - 1 ? cell : cell.padEnd(widths[column]!)).join("  ")}`);
  }
  // The views carry the record's revision, status and imageRemoved fields that rollbackTargets reads, and which one is current.
  const current = revisions.find((item) => own(item, "current") === true);
  io.print(text(rollbackTargetsLine({ current: current === undefined ? null : own(current, "revision") ?? null,
    revisions: revisions as unknown as Parameters<typeof rollbackTargets>[0]["revisions"] }), output));
  if (rows.some((row) => / \(image from r\d+\)$/u.test(row.cells[3]!))) io.print(IMAGE_FROM_NOTE);
  return 0;
}

type RevisionView = NonNullable<Awaited<ReturnType<typeof localDockerRevisions>>>[number];

/** STATUS: live, replaced (draining or still running while retired), or failed; then, in parentheses, why it failed. What made the revision
 * (an env set, a scale or a rollback) is CHANGE's, said once; an older record's in-place rollback marks are not shown. */
function revisionStatus(item: RevisionView): string {
  const status = own(item, "status");
  const word = status !== "replaced" ? String(status) : own(item, "draining") === true ? drainingStatus(own(item, "drainSeconds"))
    : own(item, "retiredRunning") === true ? RETIRED_RUNNING : status;
  const notes: string[] = [];
  const failure = own(item, "failure");
  if (typeof failure === "string") notes.push(failure);
  return notes.length === 0 ? word : `${word} (${notes.join("; ")})`;
}

/** IMAGE: `image removed` when a deploy removed the revision's image (a rollback to it is refused), else the tag actually served, then
 * `(image from r1)` for an env set or scale revision whose tag differs from the image's first tag: the chain of re-tags (r4 from r3, r3 from
 * r2, r2 from r1) is followed to the revision a deploy made the image for, or, when the chain leaves the record, to the last revision it
 * names. A revision's rollback answer is this cell together with STATUS: an image shown, and neither live nor failed, can be rolled back to. */
function revisionImage(item: RevisionView, all: readonly RevisionView[]): string {
  if (own(item, "imageRemoved") === true) return IMAGE_REMOVED;
  const image = String(own(item, "image")), origin = imageOrigin(item, all);
  if (origin === undefined) return image;
  return origin.view !== undefined && own(origin.view, "image") === own(item, "image") ? image : `${image} (image from r${origin.revision})`;
}

/** The revision an env set, scale or rollback revision's image comes from: `imageOf` followed through every env set, scale or rollback
 * revision on the way (a loop in a damaged record stops where it closes). Undefined for a revision a deploy made its own image for. */
function imageOrigin(item: RevisionView, all: readonly RevisionView[]): { readonly revision: number; readonly view?: RevisionView } | undefined {
  const sourceOf = (view: RevisionView): number | undefined => {
    const imageOf = own(view, "imageOf"), change = own(view, "change");
    return typeof imageOf === "number" && (change === "env" || change === "scale" || change === "rollback") ? imageOf : undefined;
  };
  let revision = sourceOf(item);
  if (revision === undefined) return undefined;
  const seen = new Set<unknown>([own(item, "revision")]);
  for (;;) {
    const at: number = revision, view = all.find((other) => own(other, "revision") === at);
    const next = view === undefined || seen.has(at) ? undefined : sourceOf(view);
    if (next === undefined) return { revision: at, ...(view === undefined ? {} : { view }) };
    seen.add(at);
    revision = next;
  }
}

/** The revisions whose image the record marks removed, those that went live (`failed: false`, the default) or the failed ones (`failed:
 * true`); undefined when the record cannot be read. A deploy reads this before and after it runs: the difference is what that deploy removed
 * (`removedImagesLine`, `removedFailedImagesLine`). */
export function removedImageRevisions(projectRoot: string, name: string, failed = false): ReadonlySet<number> | undefined {
  const entries = recordedEntries(projectRoot, name);
  if (entries === undefined) return undefined;
  return new Set([...entries].filter(([, entry]) => own(entry as { imageRemoved?: unknown }, "imageRemoved") === true &&
    (own(entry as { status?: unknown }, "status") === "failed") === failed).map(([revision]) => revision));
}

/** The revisions in `after` and not in `before`, ascending; none when the record could not be read before or after. */
function newlyRemoved(before: ReadonlySet<number> | undefined, after: ReadonlySet<number> | undefined): number[] {
  return before === undefined || after === undefined ? [] : [...after].filter((revision) => !before.has(revision)).sort((a, b) => a - b);
}

/** Inside a deploy's summary: what it pruned from rollback history, if the before and after records show a difference. */
export function removedImagesLine(before: ReadonlySet<number> | undefined, after: ReadonlySet<number> | undefined,
  keepImages = KEPT_REVISION_IMAGES): string | undefined {
  const removed = newlyRemoved(before, after);
  if (removed.length === 0) return undefined;
  const one = removed.length === 1;
  return `  Removed the image${one ? "" : "s"} of ${removed.map((revision) => `r${revision}`).join(", ")} (the ${keepImages} most recent distinct images are kept); ` +
    `${one ? "it" : "they"} cannot be rolled back to.`;
}

/** Inside a deploy's summary: the failed revisions whose image it just removed (a failed revision's image goes at the next successful
 * deploy), or undefined when it removed none: `  Removed the image of failed revision r5.` */
export function removedFailedImagesLine(before: ReadonlySet<number> | undefined, after: ReadonlySet<number> | undefined): string | undefined {
  const removed = newlyRemoved(before, after);
  if (removed.length === 0) return undefined;
  const one = removed.length === 1;
  return `  Removed the image${one ? "" : "s"} of failed revision${one ? "" : "s"} ${removed.map((revision) => `r${revision}`).join(", ")}.`;
}

/** The latest rollback the record holds (the revision it made live again and the one it replaced, which its printed To undo rolls back to),
 * or undefined when there is none or the record cannot be read. A deploy reads it before it runs (`undoTargetRemovedLine`). */
export function latestRollbackUndo(projectRoot: string, name: string): { readonly to: number; readonly undo: number } | undefined {
  const entries = recordedEntries(projectRoot, name);
  let latest: { to: number; undo: number; at: number } | undefined;
  for (const [revision, entry] of entries ?? []) {
    const at = own(entry as { rolledBackAt?: unknown }, "rolledBackAt"), from = own(entry as { rolledBackFrom?: unknown }, "rolledBackFrom");
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
    if (Number.isFinite(time) && typeof from === "number" && Number.isSafeInteger(from) && from > 0 && (latest === undefined || time > latest.at)) latest = { to: revision, undo: from, at: time };
    // A rollback recorded as its own revision (`change: "rollback"`, `imageOf` its target): its To undo rolls back to the revision it
    // replaced, the newest one below it that did not fail.
    const target = own(entry as { imageOf?: unknown }, "imageOf"), made = own(entry as { createdAt?: unknown }, "createdAt");
    // A failed rollback printed no To undo.
    if (own(entry as { change?: unknown }, "change") !== "rollback" || own(entry as { status?: unknown }, "status") === "failed" ||
      typeof target !== "number" || !Number.isSafeInteger(target)) continue;
    const replaced = [...(entries ?? new Map<number, object>())].filter(([other, item]) => other < revision &&
      own(item as { status?: unknown }, "status") !== "failed").map(([other]) => other).sort((a, b) => b - a)[0];
    const madeAt = typeof made === "string" ? Date.parse(made) : Number.NaN;
    if (replaced !== undefined && (latest === undefined || (Number.isFinite(madeAt) ? madeAt > latest.at : revision > latest.to))) latest = { to: target, undo: replaced, at: Number.isFinite(madeAt) ? madeAt : 0 };
  }
  return latest === undefined ? undefined : { to: latest.to, undo: latest.undo };
}

/** After a deploy's summary, one line when that deploy removed the image of the revision the latest rollback's To undo rolls back to (read
 * before the deploy): `  Warning: the To undo printed by the rollback to r5 cannot be used: r6's image was removed.` Undefined otherwise. */
export function undoTargetRemovedLine(rollback: { readonly to: number; readonly undo: number } | undefined, before: ReadonlySet<number> | undefined,
  after: ReadonlySet<number> | undefined): string | undefined {
  if (rollback === undefined || before === undefined || after === undefined || before.has(rollback.undo) || !after.has(rollback.undo)) return undefined;
  return `  Warning: the To undo printed by the rollback to r${rollback.to} cannot be used: r${rollback.undo}'s image was removed.`;
}

/** The deployer's own progress line naming the revisions whose image a deploy removed: a deploy that prints `removedImagesLine` after its
 * summary leaves it out of the progress, so it is said once. */
export const REMOVED_IMAGES_PROGRESS = /^r\d+(?:(?:, r\d+)* and r\d+)? cannot be rolled back to \((?:its image was|their images were) removed; /u;

/** The record's own entries by revision number: undefined when the record cannot be read (CHANGE then says less, and a deploy names no removed image). */
function recordedEntries(projectRoot: string, name: string): ReadonlyMap<number, object> | undefined {
  try {
    const record = readLocalRecord(projectRoot, name);
    const revisions: unknown = record === undefined ? undefined : own(record, "revisions");
    if (!Array.isArray(revisions)) return undefined;
    const found = new Map<number, object>();
    for (const entry of revisions as unknown[]) {
      const revision = typeof entry === "object" && entry !== null ? own(entry as { revision?: unknown }, "revision") : undefined;
      if (typeof revision === "number") found.set(revision, entry as object);
    }
    return found;
  } catch { return undefined; }
}

/** A name from a revision's recorded environment, printable as it is (a damaged record's other text is not printed). */
const PRINTABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** A recorded environment's setting values by name and its secret names; undefined when absent or malformed. The values are only
 * compared, never printed. */
function environmentOf(entry: object | undefined): { readonly env: ReadonlyMap<string, string>; readonly secrets: ReadonlySet<string> } | undefined {
  const environment: unknown = entry === undefined ? undefined : own(entry as { environment?: unknown }, "environment");
  if (typeof environment !== "object" || environment === null) return undefined;
  const env: unknown = own(environment as { env?: unknown }, "env"), secrets: unknown = own(environment as { secrets?: unknown }, "secrets");
  if (typeof env !== "object" || env === null || Array.isArray(env) || !Array.isArray(secrets) || !secrets.every((key) => typeof key === "string")) return undefined;
  const values = new Map<string, string>();
  for (const key of Object.keys(env)) {
    const value: unknown = own(env as Record<string, unknown>, key);
    if (typeof value !== "string") return undefined;
    values.set(key, value);
  }
  return { env: values, secrets: new Set(secrets as string[]) };
}

/** A revision's recorded limit as printed: memory as `768m`, cpus as a decimal, `none` when it has none; undefined when unprintable. */
function limitOf(entry: object, key: "memory" | "cpus"): string | undefined {
  const resources: unknown = own(entry as { resources?: unknown }, "resources");
  const value: unknown = typeof resources === "object" && resources !== null ? own(resources as Record<string, unknown>, key) : undefined;
  if (value === undefined) return "none";
  if (key === "memory") return typeof value === "string" && /^\d{1,12}[bkmg]$/iu.test(value) ? value : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1000 ? String(value) : undefined;
}

/** A revision's replica count: its recorded replicas, else one. */
function replicaCount(entry: object): number {
  const replicas: unknown = own(entry as { replicas?: unknown }, "replicas");
  return Array.isArray(replicas) && replicas.length > 0 ? replicas.length : 1;
}

/**
 * CHANGE: what made the revision. A deploy's own build is `deploy (built)` (`deploy (image given)` with --image); an env set or unset names
 * the settings it set and unset and the secrets it added or removed, by diffing the recorded environment against the revision whose image it
 * was given (`env set: FEATURE, LOG_LEVEL; env unset: X`); a scale names the limits it changed (`scale: memory 768m`). Names and limits only:
 * a setting's or secret's value is never printed. When the record does not tell (an entry missing, or no recorded environment), it says
 * `env set or unset` or `scale` alone. A rollback is `rollback to rN`, then `(image from rM)` when rN's image is a re-tag of the image deploy rM
 * made (the IMAGE column's chain).
 */
function revisionChange(item: RevisionView, entries: ReadonlyMap<number, object> | undefined, proven: ReadonlySet<number> = new Set(),
  all: readonly RevisionView[] = []): string {
  const imageOf = own(item, "imageOf"), change = own(item, "change"), revision = own(item, "revision");
  if (typeof imageOf === "number" && change === "rollback") {
    const origin = imageOrigin(item, all)?.revision;
    return origin === undefined || origin === imageOf ? `rollback to r${imageOf}` : `rollback to r${imageOf} (image from r${origin})`;
  }
  if (typeof imageOf !== "number" || (change !== "env" && change !== "scale")) return own(item, "source") === "image" ? "deploy (image given)" : "deploy (built)";
  const entry = typeof revision === "number" ? entries?.get(revision) : undefined, source = entries?.get(imageOf);
  const settings = settingsChange(source, entry, typeof revision === "number" && proven.has(revision));
  if (change === "env") {
    if (settings === undefined) return "env set or unset";
    return settings.length === 0 ? "env set or unset (no name changed)" : settings.join("; ");
  }
  if (entry === undefined || source === undefined) return "scale";
  const parts: string[] = [];
  for (const key of ["memory", "cpus"] as const) {
    const was = limitOf(source, key), now = limitOf(entry, key);
    if (was !== now) parts.push(now === undefined ? `${key} changed` : `${key} ${now}`);
  }
  if (replicaCount(source) !== replicaCount(entry)) parts.push(`replicas ${replicaCount(entry)}`);
  // A scale given --env, --env-file or --secret changed settings or secrets too: named after the limits, as an env revision names them.
  const head = parts.length === 0 ? "scale" : `scale: ${parts.join(", ")}`;
  return [head, ...(settings ?? [])].join("; ");
}

/** Whether revision `entry` recorded a different set of secret names than `source`, the revision whose image it reused. */
function secretsDiffer(source: object | undefined, entry: object | undefined): boolean {
  const before = environmentOf(source), after = environmentOf(entry);
  if (before === undefined || after === undefined) return false;
  return [...after.secrets].some((key) => !before.secrets.has(key)) || [...before.secrets].some((key) => !after.secrets.has(key));
}

/** The names a re-tag changed against the revision whose image it reused, as CHANGE clauses (`env set: A`, `env unset: B`, `secret added: C`,
 * `secret removed: D`), or undefined when either environment is not recorded. Settings are named; values never. Recorded secret names are
 * named only for a revision proven written on this machine (revisionIsThisMachines) and only those mayBePrinted lets through; otherwise a
 * change of secrets reads `secrets changed (names not shown)`, as env list withholds them. */
function settingsChange(source: object | undefined, entry: object | undefined, secretNamesProven: boolean): string[] | undefined {
  const before = environmentOf(source), after = environmentOf(entry);
  if (before === undefined || after === undefined) return undefined;
  const named = (items: readonly string[]) => items.filter((key) => regExpTest(PRINTABLE_NAME, key)).sort().join(", "); // the captured RegExp test, not one resolved at call time
  const added = [...after.secrets].filter((key) => !before.secrets.has(key)), removed = [...before.secrets].filter((key) => !after.secrets.has(key));
  const secretParts: (readonly [string, readonly string[]])[] = secretNamesProven
    ? [["secret added", added.filter((key) => mayBePrinted(key))], ["secret removed", removed.filter((key) => mayBePrinted(key))]] : [];
  const parts = ([
    ["env set", [...after.env.keys()].filter((key) => !before.env.has(key) || before.env.get(key) !== after.env.get(key))],
    ["env unset", [...before.env.keys()].filter((key) => !after.env.has(key))],
    ...secretParts
  ] as const).map(([label, keys]) => [label, named(keys)] as const).filter(([, list]) => list !== "").map(([label, list]) => `${label}: ${list}`);
  if (!secretNamesProven && (added.length > 0 || removed.length > 0)) parts.push("secrets changed (names not shown)");
  return parts;
}

/** `omega deploy rollback <n> --local-docker`: --yes first, then serve revision n's recorded image again. Secret values
 * come from explicit inputs, the deployment store or this shell. Docker receives them through its environment. */
export async function localRollbackCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor,
  secrets: () => Record<string, string>): Promise<number> {
  requireDeployConfirmation({ action: "rollback", target: "local-docker", yes: own(parsed, "yes") });
  const { projectRoot, name } = location(parsed), json = own(parsed, "json") === true, timeout = own(parsed, "timeoutSeconds"), prefix = own(parsed, "prefix");
  const revision = own(parsed, "revision")!;
  const supplied = secrets();
  let done: Awaited<ReturnType<typeof rollbackLocalDocker>>, fromEnvironment: readonly string[];
  try {
    ({ result: done, fromEnvironment } = await callWithEnvironmentSecrets(parsed, io, output, supplied, (withSecrets, keptSecretNames) => rollbackLocalDocker({ projectPath: projectRoot, name, revision, keepSecretValues: true, ...(keptSecretNames.length === 0 ? {} : { keptSecretNames }), ...(prefix === undefined ? {} : { prefix }),
      ...frontManagedRevision(projectRoot, name),
      env: own(parsed, "env") ?? {}, secrets: withSecrets, healthTimeoutMs: (timeout ?? DEFAULT_LOCAL_TIMEOUT_S) * 1000,
      ...(json ? {} : { log: (line: string) => io.print(text(`  ${line}`, output)) }) })));
  } catch (error) {
    // A target revision whose record is not proven this machine's own is refused before anything starts: a refusal (its text is fixed).
    if (error instanceof LiveRevisionUnproven) { io.printError(text(error.message, output)); return 2; }
    // A secrets refusal always goes through withSecretsInvocation (below): its raw message names every recorded secret, and a name that
    // reads like a refusal reason must not route it around that.
    const next = error instanceof LocalDeployError && !(error instanceof LocalSecretsNeededError) ? await refusedRollbackNext(parsed, projectRoot, name, revision, error.message) : undefined;
    if (next === undefined || !(error instanceof LocalDeployError)) {
      const refusal = await withSecretsInvocation(error, parsed, supplied, projectRoot, name);
      // An invalid target (no such revision, already live, never served, image gone, nothing live) changed nothing: a refusal, exit 2.
      if (!(refusal instanceof LocalSecretsNeededError)) {
        if (!isRollbackTargetRefusal(refusal)) throw refusal;
        io.printError(output.text(refusal.message));
        return 2;
      }
      // A secrets refusal changed nothing: after its own text (multi-line, printed as the top level prints it), the revision that keeps
      // serving (when one is live), exit 2.
      const serving = liveRevisionOf(projectRoot, name);
      io.printError(output.text(refusal.message));
      if (serving !== undefined && serving !== revision) io.printError(text(`Revision ${serving} keeps serving.`, output));
      return 2;
    }
    // A refusal about the target revision itself (refusedRollbackNext matched it): nothing changed, exit 2.
    io.printError(text(error.message, output));
    for (const line of next) io.printError(text(line, output));
    return 2;
  }
  // A rollback records a new revision (`done.revision`) serving the target's recorded image; `to` stays the revision rolled back to.
  const target = Object.hasOwn(done, "rollbackTarget") ? done.rollbackTarget : undefined;
  if (json) io.print(JSON.stringify(output.value({ deployment: done, rollback: { from: done.previousRevision, to: target?.revision ?? revision, revision: done.revision, completed: true }, secretsFromEnvironment: fromEnvironment }), null, 2)
    .replace(/[\u007f-\u009f]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`));
  else {
    // "Rolled forward" when the target's content is newer than the replaced revision's (the deployer's rollsForward rule), else "Rolled back".
    io.print(text(target === undefined ? `Rolled back ${done.name} to revision ${revision}: revision ${done.revision} is live (revision ${done.previousRevision} was live).`
      : `Rolled ${target.forward ? "forward" : "back"} ${done.name} to revision ${target.revision}: revision ${done.revision} is live (it serves revision ${target.revision}'s image ${target.image}; revision ${done.previousRevision} was live).`, output));
    // The address users reach (behind a front, the front's port), never the revision's own loopback port.
    io.print(text(`Serving at ${done.url}`, output));
    // A release command ran against the deployment's data, not inside a revision: serving an earlier image leaves its migrations applied.
    let release: ReturnType<typeof recordRelease>;
    try { release = recordRelease(readLocalRecord(projectRoot, done.name)); } catch { release = undefined; }
    if (release !== undefined) io.print(text("A rollback does not undo the release command's migrations.", output));
    // Each printed command is one line that runs as printed. It names each recorded secret it may print with --secret NAME, as the
    // refusal for missing secrets does (so the two commands agree); what it reads from the environment is said on the line below it.
    const printed = async (command: (secretArgs: readonly string[]) => string, revision: number): Promise<boolean> => {
      const recorded = await recordedSecretNames(projectRoot, done.name, revision);
      const missing = namesWithoutKeptValues(recorded, secretScope(projectRoot, done.name, prefix));
      io.print(text(command(missing.flatMap((key) => ["--secret", key])), output));
      if (missing.length > 0) io.print(text(environmentNote(missing), output));
      return recorded.withheld;
    };
    let withheld = false;
    if (keepLimitsHint(done, parsed, projectRoot) !== undefined) withheld = await printed((secretArgs) => keepLimitsHint(done, parsed, projectRoot, secretArgs)!, done.revision);
    // The undo: the same command back to the revision that was live. It runs as printed: --yes always, --project and --prefix when they
    // are not this directory and the default.
    if (typeof done.previousRevision === "number") {
      const back = done.previousRevision;
      withheld = await printed((secretArgs) => `To undo: ${localCommand(["rollback", String(back)], parsed, projectRoot, done.name, secretArgs)}`, back) || withheld;
    }
    if (withheld) io.print(text(WITHHELD_NAMES_NOTE, output));
  }
  return 0;
}

/** The record's live revision; undefined when none is live or the record cannot be read. */
function liveRevisionOf(projectRoot: string, name: string): number | undefined {
  try { const current = readLocalRecord(projectRoot, name)?.current; return typeof current === "number" ? current : undefined; } catch { return undefined; }
}

/**
 * After a refused rollback to a revision the record shows as live, failed, or with its image removed: the revision of `rollbackTargets`
 * nearest the live one, which is where a user steps back from (a tie goes to the more recent; with none live, the most recent), and the
 * command that serves it, with this command's --project (when it is not this directory) and --prefix (when not the default), and the target's
 * recorded secrets as every printed rollback carries them (rollbackLines: --secret NAME, the environment note, the withheld note). For the live
 * revision with no target, the line saying no earlier revision served. Undefined for any other refusal (unknown revision, Docker could not
 * inspect) and when no revision can be rolled back to.
 */
async function refusedRollbackNext(parsed: DeployArgs, projectRoot: string, name: string, revision: number, message: string): Promise<readonly string[] | undefined> {
  const refusalIsAboutRevision = /never served|image was removed|is already live/.test(message);
  let record: ReturnType<typeof readLocalRecord>;
  try { record = readLocalRecord(projectRoot, name); } catch { return undefined; }
  if (record === undefined) return undefined;
  const live = record.current === revision, item = record.revisions.find((candidate) => candidate.revision === revision);
  // Only the refusals about the revision itself (never served, image removed, already live); a held lock or a namespace refusal keeps its own text.
  if (!refusalIsAboutRevision) return undefined;
  if (!live && (item === undefined || (item.status !== "failed" && (item as { imageRemoved?: unknown }).imageRemoved !== true))) return undefined;
  const targets = rollbackTargets(record);
  if (targets.length === 0) return live ? [`No earlier revision of ${name} has served; ${localReadCommand(["revisions"], parsed, projectRoot, name)} lists them.`] : undefined;
  // Nearest the live revision, not the refused one: an old refused revision would otherwise point at the oldest target.
  const from = typeof record.current === "number" ? record.current : targets.at(-1)!;
  const back = targets.reduce((best, k) => Math.abs(k - from) < Math.abs(best - from) || (Math.abs(k - from) === Math.abs(best - from) && k > best) ? k : best);
  // The same line every printed command is: each argument through the one shell-word quoting.
  return rollbackLines((secretArgs) => `Roll back to r${back}: ${localCommand(["rollback", String(back)], parsed, projectRoot, name, secretArgs)}`, projectRoot, name, back, own(parsed, "prefix"));
}

/** After a rollback that no longer serves a limit the replaced revision had (the progress names it): the scale command that sets it again. */
function keepLimitsHint(done: LocalRollback, parsed: DeployArgs, projectRoot: string, secretArgs: readonly string[] = []): string | undefined {
  const changes = Object.hasOwn(done, "limitChanges") ? done.limitChanges ?? [] : [];
  const memory = changes.find((item) => item.limit === "memory" && item.was !== null)?.was;
  const cpus = changes.find((item) => item.limit === "cpus" && item.was !== null)?.was;
  if (memory == null && cpus == null) return undefined;
  const kept = [...(memory == null ? [] : [String(memory)]), ...(cpus == null ? [] : [`${cpus} CPU${cpus === 1 ? "" : "s"}`])].join(" and ");
  return `To keep ${kept}: ${localCommand(["scale"], parsed, projectRoot, done.name, [...(memory == null ? [] : ["--memory", String(memory)]), ...(cpus == null ? [] : ["--cpus", String(cpus)]), ...secretArgs])}`;
}

/**
 * The deployer's refusals of a rollback target, made before anything starts (rollbackLocked): nothing is live, the revision is already
 * live, the deployment never had it, it never served, or its image is gone. A refusal, so exit 2; a Docker failure is not one of them.
 */
function isRollbackTargetRefusal(error: unknown): error is LocalDeployError {
  if (!(error instanceof LocalDeployError) || error instanceof LocalSecretsNeededError) return false;
  return /^(?:.+ has no live revision to roll back from; |Revision \d+ of .+ is already live; |.+ has no revision \d+\. |Revision \d+ of .+ never served \(|Revision \d+'s image was removed\b|Revision \d+'s image \S+ is missing; )/su.test(error.message);
}

/**
 * A command this CLI prints, as it runs: `omega deploy <verb> --local-docker [--project <dir>] --name <name> [--prefix <prefix>] <args> --yes`.
 * --project only when it is not this directory, --prefix only when it is not the default, --yes unless `yes` is false (a change asks for
 * it; teardown --keep-data is the one change that runs without it).
 */
export function localCommand(verb: readonly string[], parsed: DeployArgs, projectRoot: string, name: string, args: readonly string[] = [], yes = true): string {
  const environment = own(parsed, "envName");
  const base = environment === undefined ? name : own(parsed, "name") ?? name.slice(0, -(environment.length + 1));
  return commandLine(verb, projectRoot, base, own(parsed, "prefix"), args, yes, environment);
}

/**
 * A read this CLI points at (`omega deploy revisions --local-docker ...`): the same form as `localCommand`, without --yes, which a read
 * does not take. A printed start whose stop needs confirming (startNeedsYes) passes `yes`, so the command runs as printed.
 */
export function localReadCommand(verb: readonly string[], parsed: DeployArgs, projectRoot: string, name: string, args: readonly string[] = [], yes = false): string {
  // A pointer printed in a status block: a control character in the --project path (a terminal escape, a bell) is left out, never printed.
  return localCommand(verb, parsed, projectRoot.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ""), name, args, yes);
}

/**
 * After a stop: whether the start that resumes it needs --yes, for the record's stop or for a stop a replica acknowledged (a managed
 * boot answers with the stop it holds, which is a Studio emergency stop when one came first, under our plain recorded one).
 */
function stopNeedsYes(result: unknown, recorded: ResumeStop | undefined, output: DeployOutputRedactor): boolean {
  const replicas = result !== null && typeof result === "object" && Object.hasOwn(result, "replicas") ? (result as { replicas?: unknown }).replicas : undefined;
  const acknowledged = Array.isArray(replicas) ? replicas.map((replica: unknown) => replica !== null && typeof replica === "object" && Object.hasOwn(replica, "state") ? (replica as { state?: unknown }).state : undefined) : [];
  return [recorded, ...acknowledged.map((state) => describedStop(state, output))].some(startNeedsYes);
}

/**
 * What a printed start command adds where start asks for --yes (an emergency stop, another actor's, or a stop it cannot read).
 * The command itself carries no --yes: pasted as printed, start stops at its confirmation, so the stop is reviewed first.
 */
export const START_ASKS_FOR_YES = "start asks for --yes to clear this stop";

/** Whether a start that clears this stop needs --yes (requireResumeConfirmation): an emergency stop, or another actor's. */
export function startNeedsYes(stop: ResumeStop | undefined): boolean {
  return stop !== undefined && (stop.emergency || !stop.sameActor);
}

/**
 * A stop or start of a deployment whose live container is gone: what status says for it ("but its container is missing; redeploy
 * with: ..."), with the same paste-ready commands. The revision is the deployer's, a positive integer; anything else is left out.
 */
function containerMissingAdvice(verb: string, parsed: DeployArgs, projectRoot: string, name: string, revision: unknown, stop: ResumeStop | undefined, unreadable = false): string {
  const which = typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 ? `the container for revision ${revision}` : "its container";
  const redeploy = localReadCommand([], parsed, projectRoot, name);
  return verb === "start" && stop !== undefined
    ? `Cannot start ${name}: ${which} is missing; nothing changed and the stop is still in place. Redeploy with: ${redeploy} (it comes back stopped; then start it with: ${localReadCommand(["start"], parsed, projectRoot, name)}${startNeedsYes(stop) || unreadable ? ", which asks for --yes to clear this stop" : ""})`
    : `Cannot ${verb} ${name}: ${which} is missing; nothing changed. Redeploy with: ${redeploy}`;
}

/**
 * What a redeploy that did not settle left in the record: a cutover or a boot reservation, with the revision it holds when that is
 * a positive integer. Undefined when the record holds neither (or cannot be read).
 */
function unsettledRedeploy(projectRoot: string, name: string): string | undefined {
  let record: unknown;
  try { record = readLocalRecord(projectRoot, name); } catch { return undefined; }
  if (record === null || typeof record !== "object") return undefined;
  const field = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  const cutover = field(record, "pendingCutover"), bootstrap = field(record, "pendingBootstrap");
  const held = cutover != null ? field(field(cutover, "runtime"), "revision") : bootstrap != null ? field(bootstrap, "revision") : undefined;
  if (cutover == null && bootstrap == null) return undefined;
  return typeof held === "number" && Number.isSafeInteger(held) && held > 0 ? `revision ${held} is held for reconciliation` : "a new revision is held for reconciliation";
}

/** One word as a POSIX shell reads it back: bare when it is plain, else single-quoted. Every argument of a printed command goes through it. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function commandLine(verb: readonly string[], projectRoot: string, name: string, prefix: string | undefined, args: readonly string[] = [], yes = true, environment?: string): string {
  return ["omega deploy", ...verb.map(shellWord), "--local-docker", ...(path.resolve(projectRoot) === process.cwd() ? [] : ["--project", shellWord(projectRoot)]), "--name", shellWord(name),
    ...(environment === undefined ? [] : ["--env-name", shellWord(environment)]),
    ...(prefix === undefined || prefix === DEFAULT_RESOURCE_PREFIX ? [] : ["--prefix", shellWord(prefix)]), ...args.map(shellWord), ...(yes ? ["--yes"] : [])].join(" ");
}

/** The line below a printed command whose revision has recorded secrets: they are read from the environment, so the command needs no --secret. It is its own line, so the command line is only the command. */
function environmentNote(names: readonly string[]): string {
  // Only the names this CLI would read from the environment: a deny-listed or malformed one is never "used from your environment".
  return `  (uses ${names.filter((key) => mayReadFromEnvironment(key)).join(", ")} from your environment)`;
}

/** Human status displays names and the store location, but not values. */
export function localSecretsValue(recorded: { readonly names: readonly string[]; readonly withheld: boolean }, scope: ReturnType<typeof secretScope>): string | undefined {
  if (recorded.withheld) return "recorded, names not shown: the live revision is not proven written on this machine (pass each with --secret NAME on the next deploy, or it is dropped)";
  const names = recorded.names.filter(mayBePrinted);
  if (names.length === 0) return undefined;
  const list = names.join(", "), missing = namesWithoutKeptValues(recorded, scope);
  if (missing.length === 0) return `${list} (values kept in ${localDeploySecretsPath(scope)}; env unset --secret NAME drops one)`;
  if (missing.length === names.length) return `${list} (no kept values; pass --secret for each on the next deploy)`;
  return `${list} (no kept value for ${missing.join(", ")}; pass ${missing.map((key) => `--secret ${key}`).join(" ")} on the next deploy)`;
}

/** Names a follow-up command must supply because the deployment store lacks a value. */
export function namesWithoutKeptValues(recorded: Awaited<ReturnType<typeof recordedSecretNames>>, scope: ReturnType<typeof secretScope>): string[] {
  const names = recorded.names.filter(mayBePrinted), stored = keptValues(scope, names);
  return names.filter((key) => !Object.hasOwn(stored, key));
}

/**
 * The secret NAMES revision `revision` recorded (default: the live one; never a value), for a printed command: none when the record
 * cannot say, and none (`withheld`) when THAT revision is not proven to be this machine's. A record in the project directory can name
 * anything, on any revision, so a name is printed only after that revision's secrets MAC verifies under this user's key and the live
 * container and image prove the deployment is this project's own (see deploy-local-record-proof.ts). `missingLiveContainer` (a plain
 * redeploy only) proves a live revision whose container was removed by hand by its image instead.
 */
export async function recordedSecretNames(projectRoot: string, name: string, revision?: number, filter?: (name: string) => boolean, missingLiveContainer = false): Promise<{ readonly names: readonly string[]; readonly withheld: boolean }> {
  let names: readonly string[], of: number | undefined, record: ReturnType<typeof readLocalRecord>;
  try {
    record = readLocalRecord(projectRoot, name);
    const found = await localDockerEnv({ projectRoot, name, record, ...(revision === undefined ? {} : { revision }) });
    names = found !== undefined && found.recorded ? found.secrets : [];
    if (filter !== undefined) names = names.filter(filter);
    of = found?.revision;
  } catch { return { names: [], withheld: false }; }
  if (names.length === 0) return { names: [], withheld: false };
  // The revision whose names these are: the one asked for, else the live one localDockerEnv answered for.
  return await revisionIsThisMachines(projectRoot, name, revision ?? of, { record, ...(missingLiveContainer ? { missingLiveContainer } : {}) }) ? { names, withheld: false } : { names: [], withheld: true };
}

/** Omit an explicit flag in a confirmation only if pasting the command still supplies its value. */
export async function omittableKeptSecrets(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<ReadonlySet<string>> {
  const given = (own(parsed, "secrets") ?? []).filter(mayBePrinted);
  if (given.length === 0) return new Set();
  const { projectRoot, name } = location(parsed);
  for (const key of given) if (Object.hasOwn(io.env, key)) output.remember(io.env[key]);
  const recorded = await recordedSecretNames(projectRoot, name, own(parsed, "revision"));
  const stored = keptValues(secretScope(projectRoot, name, own(parsed, "prefix")), given.filter((key) => recorded.names.includes(key)));
  for (const value of Object.values(stored)) output.remember(value);
  let dotenv: Readonly<Record<string, string>> | undefined;
  return new Set(Object.keys(stored).filter((key) => {
    if (!Object.hasOwn(io.env, key) || io.env[key] === undefined) return true;
    if (io.env[key] !== stored[key] || own(parsed, "envFile") !== undefined) return false;
    dotenv ??= projectEnvironment(projectRoot, { settings: {}, secrets: {}, noProjectEnv: own(parsed, "noProjectEnv") === true }).secrets;
    return !Object.hasOwn(dotenv, key) || dotenv[key] === stored[key];
  }));
}

/** Resolve missing values only for a revision whose record and Docker ownership are proven. */
export async function callWithEnvironmentSecrets<T>(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, supplied: Record<string, string>,
  call: (secrets: Record<string, string>, keptSecretNames: readonly string[]) => Promise<T>): Promise<{ readonly result: T; readonly supplied: Record<string, string>; readonly fromEnvironment: readonly string[] }> {
  const { projectRoot, name } = location(parsed);
  const scope = secretScope(projectRoot, name, own(parsed, "prefix"));
  const explicitMissing = (own(parsed, "secrets") ?? []).filter((key) => !Object.hasOwn(supplied, key));
  const fromKept: string[] = [], fromEnvironment: string[] = [];
  const next = { ...supplied };
  let dotenv: Readonly<Record<string, string>> | undefined;
  const fill = (names: readonly string[], ambient: boolean): void => {
    if (names.length === 0) return;
    dotenv ??= projectEnvironment(projectRoot, { settings: {}, secrets: {}, noProjectEnv: own(parsed, "noProjectEnv") === true }).secrets;
    const stored = keptValues(scope, names.filter((key) => !Object.hasOwn(dotenv!, key)));
    for (const key of names) {
      if (Object.hasOwn(dotenv, key)) next[key] = dotenv[key]!;
      else if (Object.hasOwn(stored, key)) { next[key] = stored[key]!; fromKept.push(key); }
      else if (ambient && mayReadFromEnvironment(key) && Object.hasOwn(io.env, key) && io.env[key] !== undefined && io.env[key] !== "") {
        next[key] = io.env[key]!; fromEnvironment.push(key);
      }
      if (Object.hasOwn(next, key)) output.remember(next[key]!);
    }
  };
  if (explicitMissing.length > 0) {
    const { names } = await recordedSecretNames(projectRoot, name, own(parsed, "revision"));
    fill(explicitMissing.filter((key) => names.includes(key)), false);
    const absent = explicitMissing.find((key) => !Object.hasOwn(next, key));
    if (absent !== undefined) throw new LocalSecretInputRefused(absent);
  }
  const report = () => {
    if (own(parsed, "json") === true) return;
    announceKept(io, output, fromKept);
    if (fromEnvironment.length > 0) io.print(text(`Using ${fromEnvironment.join(", ")} from your environment.`, output));
  };
  let result: T;
  try { result = await call({ ...next }, [...fromKept]); }
  catch (error) {
    if (!(error instanceof LocalSecretsNeededError) || error.invocation.recordNotProven === true || typeof error.revision !== "number") throw error;
    const eligible = error.missing.filter((key) => !Object.hasOwn(next, key) && mayReadFromEnvironment(key));
    if (eligible.length === 0 || !await revisionIsThisMachines(projectRoot, name, error.revision)) throw error;
    fill(eligible, true);
    if (error.missing.every((key) => !Object.hasOwn(next, key))) throw error;
    if (error.missing.every((key) => Object.hasOwn(next, key))) report();
    return { result: await call(next, fromKept), supplied: next, fromEnvironment };
  }
  report();
  return { result, supplied: next, fromEnvironment };
}

const METRIC_UNITS: Readonly<Record<string, string>> = { cpu_usage: "cores", memory_usage: "bytes", replica_count: "count", in_flight: "count",
  net_rx_bytes: "bytes", net_tx_bytes: "bytes", restart_count: "count" };

/** `omega deploy metrics --local-docker`: the recorded container's docker stats under the control plane's metric names.
 * cpu_usage is a fraction of one CPU, like the control plane's cores. A stopped container exits 1, like local status. */
export async function localMetricsCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const { projectRoot, name } = location(parsed), revision = own(parsed, "revision"), samples = own(parsed, "samples"), metrics = own(parsed, "metrics");
  const start = own(parsed, "start"), end = own(parsed, "end");
  let result;
  const interrupted = interruption();
  try {
    result = await localDockerMetrics({ projectRoot, name, signal: interrupted.signal, ...(revision === undefined ? {} : { revision }),
      ...(samples === undefined ? {} : { samples }), ...(metrics === undefined ? {} : { metrics: metrics.split(",") }),
      ...(start === undefined ? {} : { start: Date.parse(start) }), ...(end === undefined ? {} : { end: Date.parse(end) }) });
  } catch (error) {
    io.printError(text(`${error instanceof Error ? error.message : "Could not read metrics."} ${HINT}`, output));
    return 1;
  } finally { interrupted.stop(); }
  if (result === undefined) {
    io.printError(text(notFoundLine(name, projectRoot), output));
    return 1;
  }
  if (own(parsed, "json") === true) {
    io.print(jsonLine({ deployment: name, revision: result.revision, container: result.container, step: result.step, samples: result.samples,
      ...(result.times === undefined ? {} : { times: result.times.map((at) => new Date(at).toISOString()) }),
      series: result.series.map((item) => ({ metric: item.metric, values: item.values })) }, output));
  } else {
    io.print("metric          unit   points  latest  min  max");
    for (const item of result.series) {
      const unit = METRIC_UNITS[item.metric] ?? "count", values = item.values.filter((value): value is number => value !== null);
      const latest = values.at(-1);
      const show = (value: number | undefined) => value !== undefined && item.metric.startsWith("net_") && value < 1048576
        ? value < 1024 ? `${value.toFixed(0)} B` : `${(value / 1024).toFixed(2)} KiB` : format(value, unit);
      io.print(`${item.metric.padEnd(14)}  ${unit.padEnd(5)}  ${values.length}  ${show(latest)}  ${show(values.length === 0 ? undefined : Math.min(...values))}  ${show(values.length === 0 ? undefined : Math.max(...values))}`);
    }
    if (result.times !== undefined) {
      io.print(text(`Revision ${result.revision}, container ${result.container}: ${result.samples} saved reading${result.samples === 1 ? "" : "s"} from earlier metrics commands (a local container keeps no history of its own; samples exist only when a command took them). in_flight is not reported locally.`, output));
      return 0;
    }
    io.print(text(result.running
      ? `Revision ${result.revision}, container ${result.container}: ${result.samples} reading${result.samples === 1 ? "" : "s"} from docker stats, one second apart; cpu_usage is a fraction of one CPU. in_flight is not reported locally.`
      : `Revision ${result.revision}, container ${result.container} is stopped; no stats were read. in_flight is not reported locally.`, output));
  }
  return result.running ? 0 : 1;
}

/** An RFC 3339 time as the deployer records a stop's `at` ("2026-11-19T10:00:00.000Z"); anything else prints as the placeholder. */
const STOP_TIME_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
/** The most characters of a recorded stop's `by` or `reason` the start confirmation shows. */
const STOP_FIELD_MAX = 160;

/** The actor this CLI's own stops are made by: sent as the stop request's `by` and recorded so in the deployment record. */
const OWN_STOP_ACTOR = "omega deploy";
/** The same actor as the running deployment records it (agent-server serve/revision-control.ts revisionControlActor). */
const OWN_RUNTIME_STOP_ACTOR = `revision-control:${OWN_STOP_ACTOR}`;

/** Stop records and their fields are untrusted; read own data only, never a getter. */
export function stopField(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && Object.hasOwn(field, "value") ? field.value : undefined;
}

/**
 * A stop as the start confirmation shows and judges it: its description "stopped at <time> by <who>: <reason>", the shown
 * actor, whether it was an emergency stop (cancelInFlight neither absent nor false) and whether this CLI made it (`by` exactly
 * OWN_STOP_ACTOR or OWN_RUNTIME_STOP_ACTOR; a missing or non-string `by`, or a stop that is not an object, is not), or
 * undefined when there is none (absent or null). The stop may have been made by anyone with the deployment's control path, an emergency stop from Studio
 * included, and it comes from the record or from the running deployment, so its fields are untrusted data: each is masked
 * for registered credentials, stripped of control characters, its whitespace collapsed and capped before it is shown; the
 * time must have the recorded shape; and a field of the wrong type prints as unknown rather than being guessed at.
 */
export function describedStop(stopped: unknown, output: DeployOutputRedactor): ResumeStop | undefined {
  if (stopped === undefined || stopped === null) return undefined;
  const field = (key: string): unknown => stopField(stopped, key);
  const shown = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const clean = text(maskForDisplay(value), output).replace(/\s+/gu, " ").trim();
    return clean === "" ? undefined : text(cutForDisplay(clean, STOP_FIELD_MAX, "…"), output);
  };
  // Only an absent or false cancelInFlight is a plain stop: anything else (a tampered record) fails safe, as an emergency stop.
  const cancelInFlight = field("cancelInFlight");
  const at = field("at"), actor = field("by"), who = stopActorName(shown(actor)) ?? "an unrecorded operator", reason = shown(field("reason"));
  const when = typeof at === "string" ? cutShaped(at, 35, STOP_TIME_SHAPE) : "an unrecorded time";
  return { description: `stopped at ${when} by ${who}${reason === undefined ? " (no reason was recorded)" : `: ${reason}`}`, who,
    emergency: cancelInFlight !== undefined && cancelInFlight !== false, sameActor: actor === OWN_STOP_ACTOR || actor === OWN_RUNTIME_STOP_ACTOR };
}

/**
 * The name a stop's actor is shown by: agent-server's localActorName, the one the events page and the read API use, so a stop reads the
 * same everywhere. The deployment token with no user known is "the deployment token (Studio or the API)", a signed-in user is named by
 * the id the serve front verified, this CLI is "omega deploy (the command line)", a revision-control copy is named as its actor, and any
 * other actor is shown as recorded (cut at 80 characters). `omega deploy events --local-docker` keeps the record of each stop.
 */
export function stopActorName(shown: string | undefined): string | undefined {
  return shown === undefined ? undefined : localActorName(shown);
}

/** Start and status name each stop once, including the runtime's differently attributed copy of our own plain stop. */
export function distinctLocalStop(): (stop: ResumeStop) => boolean {
  const seen = new Set<string>();
  return stop => {
    const key = stop.sameActor && !stop.emergency ? "own-plain" : `${stop.emergency}:${stop.description}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

/**
 * The stop a deployment's record holds, for the start's early refusal (before the deployer takes its lock or calls Docker).
 * A record that cannot be read gates nothing here: the deployer reads the record again inside its lifecycle lock and hands
 * the stops it would clear (the record's, then for a managed deployment the runtime's own) to the confirmation there, which is authoritative.
 */
function recordedStop(projectRoot: string, name: string, output: DeployOutputRedactor): ResumeStop | undefined {
  let record: unknown;
  try { record = readLocalRecord(projectRoot, name); } catch { return undefined; }
  return describedStop(stopField(record, "stopped"), output);
}

/** `omega deploy stop|start --local-docker`: pause or resume a local deployment (a managed one through the fenced control path,
 * an unmanaged one by stopping and starting its container). Nothing is removed: the volume, runs and token stay. */
export async function localStopStartCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const stopping = parsed.action === "stop", verb = stopping ? "stop" : "start", json = own(parsed, "json") === true;
  if (stopping) requireDeployConfirmation({ action: "stop", yes: own(parsed, "yes") });
  const { projectRoot, name } = location(parsed);
  // A start clears the stop, which may be someone else's emergency stop: it is always named (once, on stderr, so --json stdout
  // stays one document), and an emergency stop or another actor's needs --yes. The record's stop is judged here early; the
  // deployer then confirms again inside its lifecycle lock, after its own record read, with the stops it would actually
  // clear: the record's, then the running deployment's own (a Studio stop is held only there, under ours when it came
  // first), failing closed when that cannot be read.
  const yes = own(parsed, "yes");
  // Every stop the start clears is named; only a repeat is not: the same description again (the record's stop seen by the
  // pre-check and again in the lock), or another plain stop of this CLI's own once one was named (the runtime's copy of it).
  // An emergency stop or another actor's is named even under ours and even with --yes. A stop is named only once the start
  // goes ahead: every confirmation (the pre-check, then each one the deployer asks for in its lock) only checks and queues it,
  // and the queue is printed once the deployer returns, or fails after its confirmations passed. So a start the deployer
  // refuses (its container is missing, or not this deployment's, or a later stop needs --yes) prints no "start clears that stop.".
  const first = distinctLocalStop(), pending: ResumeStop[] = [];
  let confirmedInLock = false;
  const announcePending = (): void => {
    for (const stop of pending.splice(0)) if (first(stop)) io.printError(text(`${name} was ${stop.description}; start clears that stop.`, output));
  };
  let clearedInLock = false;
  const confirmStop = (stop: ResumeStop | undefined): void => {
    requireResumeConfirmation(name, stop, yes, localReadCommand(["start"], parsed, projectRoot, name, [], true));
    if (stop !== undefined) { pending.push(stop); clearedInLock = true; }
  };
  const recorded = stopping ? undefined : recordedStop(projectRoot, name, output);
  if (!stopping) confirmStop(recorded);
  // A stop sent while the record holds one keeps that stop (the deployer and the runtime both return it as it is): say so.
  let priorStop: unknown;
  if (stopping) { try { priorStop = stopField(readLocalRecord(projectRoot, name), "stopped"); } catch { priorStop = undefined; } }
  // Called by the deployer inside its lock, after its own checks (the boot proof, the container's identity) and before anything resumes.
  const confirmResume = (stop: unknown, readable: boolean): void => {
    if (!readable) requireUnreadStopConfirmation(name, yes, localReadCommand(["start"], parsed, projectRoot, name, [], true));
    else confirmStop(describedStop(stop, output));
    confirmedInLock = true;
  };
  let result;
  try {
    result = await (stopping ? stopLocalDocker : resumeLocalDocker)({ projectRoot, name, request: stopRequest(parsed, stopping), ...(stopping ? {} : { confirmResume }) });
  } catch (error) {
    // The in-lock confirmation's refusal: a usage refusal (exit 2), nothing was resumed or started.
    if (error instanceof DeployConfirmationRequired) throw error;
    if (confirmedInLock) announcePending(); // a failure after the start went ahead still names the stops it was clearing
    // The live container is gone (removed by hand): nothing changed, and the way back is the redeploy status prints. Its own exit
    // code, 3 (managed and unmanaged alike), so a script tells it from a start that needs --yes (2) and from other failures (1).
    if (error instanceof Error && own(error as Error & { containerMissing?: unknown }, "containerMissing") === true) {
      // A managed boot's own stop cannot be read while its container is missing: start asks for --yes for that, as status's --json startNeedsYes says.
      io.printError(text(containerMissingAdvice(verb, parsed, projectRoot, name, own(error as Error & { revision?: unknown }, "revision"), recorded, error instanceof LiveRevisionUnproven), output));
      return 3;
    }
    // A managed boot the record names but that is not proven this deployment's is refused before anything is exec'd, stopped or started: a refusal, exit 2.
    if (error instanceof LiveRevisionUnproven) { io.printError(text(error.message, output)); return 2; }
    const message = error instanceof Error ? error.message : `Could not ${verb} the deployment.`;
    // A redeploy that did not settle holds its new revision for reconciliation: say so, and name the deploy that settles it first.
    const unsettled = /^A settled managed deployment is required/u.test(message) ? unsettledRedeploy(projectRoot, name) : undefined;
    if (unsettled !== undefined) {
      io.printError(text(`Cannot ${verb} ${name}: its last redeploy did not settle (${unsettled}); nothing changed. ` +
        `Deploy again, which settles it first: ${localReadCommand([], parsed, projectRoot, name)}`, output));
      return 1;
    }
    io.printError(text(/needs a managed deployment/.test(message)
      ? `omega deploy ${verb} --local-docker needs a managed deployment (deploy it with --managed). ${HINT}` : `${message} ${HINT}`, output));
    return 1;
  }
  announcePending(); // the start went ahead: the stops it cleared are named (once each), before its result
  if (!result.complete) {
    io.printError(text(`The ${verb} of ${name} was not confirmed; run omega deploy ${verb} --local-docker again to settle it.`, output));
    return 1;
  }
  let url: string | undefined, managed = true;
  try {
    const record = readLocalRecord(projectRoot, name), port = record?.port;
    url = typeof port === "number" ? `http://127.0.0.1:${port}` : undefined;
    managed = record === undefined || own(record, "managed") !== undefined;
  } catch { /* the URL is a courtesy */ }
  // The resume command is the one status prints (--project and --prefix where they are not the defaults), with no --yes.
  const resume = `Resume it with: ${localReadCommand(["start"], parsed, projectRoot, name)}${stopNeedsYes(result, recordedStop(projectRoot, name, output), output) ? ` (${START_ASKS_FOR_YES})` : ""}`;
  const kept = describedStop(priorStop, output), keptAt = stopField(priorStop, "at");
  const control = deploymentControl(parsed, name, result, stopping, stopping ? kept !== undefined : recorded === undefined && !clearedInLock);
  if (json) io.print(jsonLine({ deployment: name, [stopping ? "stopped" : "started"]: true, ...(url === undefined ? {} : { url }), control }, output));
  else io.print(text(stopping ? kept !== undefined
    ? `${name} was already stopped at ${typeof keptAt === "string" ? cutShaped(keptAt, 35, STOP_TIME_SHAPE) : "an unrecorded time"} by ${kept.who}; that stop is kept. ${resume}`
    : `Stopped ${name} (${managed ? "new runs refused; the container keeps running" : "its container is stopped"}). ${resume}`
    : `Started ${name}${url === undefined ? "" : `: ${url}`}`, output));
  if (!json) io.print(text(runControlSummaryLine(control, { viewer: true }), output));
  return 0;
}

/** `omega deploy restart --local-docker`: --yes first, then the live revision's container stops with its recorded drain
 * window and starts again in place (same image and revision); /health must answer for that revision. */
export async function localRestartCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  requireDeployConfirmation({ action: "restart", yes: own(parsed, "yes") });
  const { projectRoot, name } = location(parsed), json = own(parsed, "json") === true, timeout = own(parsed, "timeoutSeconds");
  if (own(parsed, "watch") === true) { io.printError("omega deploy restart --local-docker does not take --watch: it returns once /health answers."); return 2; }
  let done;
  try {
    done = await restartLocalDocker({ projectRoot, name, healthTimeoutMs: (timeout ?? DEFAULT_LOCAL_TIMEOUT_S) * 1000,
      ...(json ? {} : { log: (line: string) => io.print(text(`  ${line}`, output)) }) });
  } catch (error) {
    // A live revision not proven this machine's own is refused before the boot stops or anything starts: a refusal, exit 2.
    if (error instanceof LiveRevisionUnproven) { io.printError(text(error.message, output)); return 2; }
    io.printError(text(`${error instanceof Error ? error.message : "Could not restart the container."} ${HINT}`, output));
    return 1;
  }
  if (done === undefined) {
    io.printError(text(notFoundLine(name, projectRoot), output));
    return 1;
  }
  if (json) io.print(jsonLine({ deployment: done.name, revision: done.revision, container: done.container, url: done.url, restarted: true }, output));
  else io.print(text(`Restarted ${done.name}: revision ${done.revision} is serving again at ${done.url} (container ${done.container}).`, output));
  return 0;
}

/** `omega deploy logs --build --local-docker`: the build output kept for a revision (default the current one), from
 * line `--after` on, masked by the output redactor; --json prints {kind:"line", sequence, line} per line then {kind:"end"}. */
async function localBuildLog(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const { projectRoot, name } = location(parsed), after = own(parsed, "after") ?? 0, grep = logFilters(parsed).grep, json = own(parsed, "json") === true;
  let lines: string[];
  try { output.remember(readFileSync(tokenFileOf(projectRoot, name), "utf8").trim()); } catch { /* no token file: nothing to mask */ }
  try {
    const record = readLocalRecord(projectRoot, name);
    if (record === undefined) { io.printError(text(notFoundLine(name, projectRoot), output)); return 1; }
    const revision = own(parsed, "revision") ?? record.current;
    if (revision === null || revision === undefined) throw new Error(`${name} has no current revision; choose one with --revision <n>.`);
    lines = readLocalBuildLog({ projectRoot, name, revision });
  } catch (error) { io.printError(text(`${error instanceof Error ? error.message : "Could not read the build log."} ${HINT}`, output)); return 1; }
  lines.forEach((line, index) => {
    const sequence = index + 1, shown = text(line, output);
    if (sequence <= after || (grep !== undefined && !shown.includes(grep))) return;
    io.print(json ? jsonLine({ kind: "line", sequence, line }, output) : shown);
  });
  if (json && grep === undefined) io.print(jsonLine({ kind: "end", reason: "complete" }, output));
  return 0;
}

/** `omega deploy logs --local-docker --release`: the kept release command run of --revision, else the newest (failed or not): a line
 * with its revision, time and exit code, then its output, masked by the output redactor, or "(it printed nothing)" for a run with no output;
 * --json prints {kind:"release", ...} first. */
async function localReleaseLog(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const { projectRoot, name } = location(parsed), json = own(parsed, "json") === true, revision = own(parsed, "revision");
  try { output.remember(readFileSync(tokenFileOf(projectRoot, name), "utf8").trim()); } catch { /* no token file: nothing to mask */ }
  let run;
  try { run = readLocalReleaseLog({ projectRoot, name, ...(revision === undefined ? {} : { revision }) }); }
  catch (error) { io.printError(text(`${error instanceof Error ? error.message : "Could not read the release log."} ${HINT}`, output)); return 1; }
  const { lines, ...about } = run;
  io.print(json ? jsonLine({ kind: "release", ...about }, output)
    : text(`Release command for revision ${run.revision} at ${run.at}: ${run.exitCode !== null ? `exit ${run.exitCode}`
      : run.timeoutS === undefined ? "timed out" : `${timedOutWords(run.timeoutS)}${run.seconds === undefined ? "" : ` (ran ${run.seconds} s)`}`}`, output));
  // A run with no output says so under its header, so the header alone does not read as cut short. The command text is never shown:
  // the kept log holds only its hash.
  if (!json && lines.length === 0) io.print("(it printed nothing)");
  lines.forEach((line, index) => io.print(json ? jsonLine({ kind: "line", sequence: index + 1, line }, output) : text(line, output)));
  if (json) io.print(jsonLine({ kind: "end", reason: "complete" }, output));
  return 0;
}

/** `omega deploy rotate-token --local-docker`: --yes first, then a new token served by a new container of the live revision.
 * Only the token file's path is printed, never the token. */
export async function localRotateTokenCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  if (own(parsed, "yes") !== true) {
    throw new Error("rotate-token issues a new access token for the served project and replaces its container; the old token stops working. Repeat with --yes to confirm.");
  }
  const { projectRoot, name } = location(parsed), json = own(parsed, "json") === true, timeout = own(parsed, "timeoutSeconds"), prefix = own(parsed, "prefix");
  let done: Awaited<ReturnType<typeof rotateLocalDockerToken>>;
  try {
    done = await rotateLocalDockerToken({ projectPath: projectRoot, name, ...(prefix === undefined ? {} : { prefix }),
      healthTimeoutMs: (timeout ?? DEFAULT_LOCAL_TIMEOUT_S) * 1000, ...(json ? {} : { log: (line: string) => io.print(text(`  ${line}`, output)) }) });
  } catch (error) {
    // The live revision's record not proven this machine's own: refused before the token or anything else changed (fixed text).
    if (error instanceof LiveRevisionUnproven) { io.printError(text(error.message, output)); return 2; }
    throw error;
  }
  if (json) io.print(jsonLine({ deployment: done.name, revision: done.revision, url: done.url, tokenFile: done.tokenFile, rotated: true }, output));
  else io.print(text(`Rotated the access token of ${done.name}: revision ${done.revision} serves the new token at ${done.url}; the old one is refused. Saved to ${done.tokenFile}`, output));
  return 0;
}

/** `omega deploy scale --local-docker`: a new revision from the live image with --memory/--cpus; `--replicas 1` says what already runs. */
export async function localScaleCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, secrets: () => Record<string, string>): Promise<number> {
  const { projectRoot, name } = location(parsed);
  if (own(parsed, "replicas") === 1) {
    io.print(text(`${name} already runs one container: a local deployment runs one, and its front serves one revision at a time. Nothing changed.`, output));
    return 0;
  }
  requireDeployConfirmation({ action: "scale", yes: own(parsed, "yes") });
  const json = own(parsed, "json") === true, timeout = own(parsed, "timeoutSeconds"), prefix = own(parsed, "prefix");
  const memory = own(parsed, "memorySize"), cpus = own(parsed, "cpuLimit"), cleared = [...own(parsed, "clearLimits") ?? []];
  const limits = { ...(memory === undefined ? {} : { memory }), ...(cpus === undefined ? {} : { cpus }), ...(cleared.length === 0 ? {} : { clearLimits: cleared }) };
  let done, supplied: Record<string, string> = {}, fromEnvironment: readonly string[];
  try {
    supplied = secrets();
    ({ result: done, fromEnvironment } = await callWithEnvironmentSecrets(parsed, io, output, supplied, (withSecrets, keptSecretNames) => scaleLocalDocker({ projectPath: projectRoot, name, ...limits, keepSecretValues: true, ...(keptSecretNames.length === 0 ? {} : { keptSecretNames }), ...(prefix === undefined ? {} : { prefix }), ...frontManagedRevision(projectRoot, name),
      env: own(parsed, "env") ?? {}, secrets: withSecrets,
      healthTimeoutMs: (timeout ?? DEFAULT_LOCAL_TIMEOUT_S) * 1000, ...(json ? {} : { log: (line: string) => io.print(text(`  ${line}`, output)) }) })));
  } catch (caught) {
    const error = await withSecretsInvocation(caught, parsed, supplied, projectRoot, name);
    // One printed line per message line: text() drops control characters, a newline among them.
    for (const line of failureMessage(error, retryScope(parsed), "Could not scale the deployment.").split("\n")) io.printError(text(line, output));
    for (const line of releaseFailureLines(error, { scope: retryScope(parsed), output })) io.printError(text(line, output));
    return error instanceof LiveRevisionUnproven || error instanceof LocalSecretsNeededError || error instanceof LocalSecretInputRefused || error instanceof LocalDeploySecretsRefused ? 2 : 1;
  }
  if (json) io.print(jsonLine({ deployment: done, scale: { from: done.previousRevision, to: done.revision, ...limits }, secretsFromEnvironment: fromEnvironment }, output));
  else {
    io.print(text(scaledLine(done, { memory: cleared.includes("memory") ? "none" : memory, cpus: cleared.includes("cpus") ? "none" : cpus }), output));
    await printUndoRollback(io, output, parsed, projectRoot, done.name, done.previousRevision, scaleInverse(done, parsed));
  }
  return 0;
}

/**
 * A printed command that needs revision `revision`'s recorded secrets, as every printed rollback (and a direct inverse in its place) is: the
 * command alone on its line with --secret NAME for each recorded name mayBePrinted lets through, the environment note below it for the names
 * read from the environment, and the withheld note when that revision's names are not proven this machine's.
 */
export async function rollbackLines(command: (secretArgs: readonly string[]) => string, projectRoot: string, name: string, revision: number, prefix?: string): Promise<string[]> {
  const recorded = await recordedSecretNames(projectRoot, name, revision);
  const missing = namesWithoutKeptValues(recorded, secretScope(projectRoot, name, prefix));
  return [command(missing.flatMap((key) => ["--secret", key])),
    ...(missing.length ? [environmentNote(missing)] : []), ...(recorded.withheld ? [WITHHELD_NAMES_NOTE] : [])];
}

/** A change's direct inverse, run against the revision the change made live: `omega deploy <verb> ... <args> [--secret NAME]... <tail> --yes`. */
export interface UndoInverse {
  readonly verb: readonly string[]; readonly args: readonly string[]; readonly tail?: readonly string[]; readonly revision: number;
}

/**
 * After a successful env set, env unset or scale (text output), the line that undoes it. The change's direct inverse when there is one (an
 * env unset of the names it added, an env set of the previous values, a scale back to the previous limits), with the --project/--prefix/--name
 * scoping and the recorded secrets of the revision the change made live (rollbackLines). Otherwise `To undo: omega deploy rollback <previous>
 * --local-docker ... --yes`, printed as the rollback's own undo line is, and only when the record lists that revision as one a rollback can serve.
 */
export async function printUndoRollback(io: DeployCommandIo, output: DeployOutputRedactor, parsed: DeployArgs, projectRoot: string, name: string, previous: unknown,
  inverse?: UndoInverse): Promise<void> {
  let lines: string[];
  if (inverse !== undefined) {
    // An env unset's --secret NAME drops that secret: the undo names none, and the secrets that stay are read from the environment (the note).
    const drops = inverse.verb[0] === "env" && inverse.verb[1] === "unset";
    lines = await rollbackLines((secretArgs) => `To undo: ${localCommand(inverse.verb, parsed, projectRoot, name, [...inverse.args, ...(drops ? [] : secretArgs), ...(inverse.tail ?? [])])}`,
      projectRoot, name, inverse.revision, own(parsed, "prefix"));
  } else {
    if (typeof previous !== "number") return;
    let targets: readonly number[];
    try { const record = readLocalRecord(projectRoot, name); targets = record === undefined ? [] : rollbackTargets(record); } catch { return; }
    if (!targets.includes(previous)) return;
    lines = await rollbackLines((secretArgs) => `To undo: ${localCommand(["rollback", String(previous)], parsed, projectRoot, name, secretArgs)}`, projectRoot, name, previous, own(parsed, "prefix"));
  }
  for (const line of lines) io.print(text(line, output));
}

/** A scale's direct inverse: scale back to the limits the replaced revision had, `none` for a limit it did not set (`--memory none`). None
 * when the scale was also given --env, --env-file or --secret, or when the deployer did not report what changed: the rollback form is printed
 * then. */
function scaleInverse(done: LocalRollback, parsed: DeployArgs): UndoInverse | undefined {
  // A scale also given settings or secrets (--env, --env-file, --secret) changed more than its limits: a scale back would keep them.
  if (Object.keys(own(parsed, "env") ?? {}).length > 0 || own(parsed, "envFile") !== undefined || (own(parsed, "secrets") ?? []).length > 0) return undefined;
  const changes = Object.hasOwn(done, "limitChanges") ? done.limitChanges ?? [] : [];
  const moved = changes.filter((item) => item.serves !== item.was);
  if (moved.length === 0) return undefined;
  const args = (["memory", "cpus"] as const).flatMap((limit) => {
    const change = moved.find((item) => item.limit === limit);
    return change === undefined ? [] : [`--${limit}`, change.was === null ? "none" : String(change.was)];
  });
  return { verb: ["scale"], args, revision: done.revision };
}

/** A scale's last line: `Scaled ux: revision 4 is live (memory 768m, was no limit; cpus unchanged).` One parenthesis of one clause per limit: the
 * value it serves with the one it replaced, or "unchanged" (with the value, when it is set), "no limit" for one not set. */
function scaledLine(done: LocalRollback, given: { readonly memory: string | undefined; readonly cpus: number | string | undefined }): string {
  const limits = Object.hasOwn(done, "limits") ? done.limits : undefined;
  const changes = Object.hasOwn(done, "limitChanges") ? done.limitChanges ?? [] : [];
  const shown = (value: string | number | null) => value === null ? "no limit" : String(value);
  const parts = (["memory", "cpus"] as const).flatMap((limit) => {
    const change = changes.find((item) => item.limit === limit);
    if (change !== undefined) return [`${limit} ${shown(change.serves)}, was ${shown(change.was)}`];
    if (limits != null) return [limits[limit] === null ? `${limit} unchanged` : `${limit} unchanged at ${shown(limits[limit])}`];
    // A deployer that does not report its limits: name only what was asked for.
    return given[limit] === undefined ? [] : [`${limit} ${given[limit]}`];
  });
  return `Scaled ${done.name}: revision ${done.revision} is live${parts.length === 0 ? "" : ` (${parts.join("; ")})`}.`;
}

/** `omega deploy sizes --local-docker`: the Docker host's CPUs and memory, and the live revision's limits. */
export async function localSizesCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const { projectRoot, name } = location(parsed);
  const sizes = await localDockerSizes({ projectRoot, name });
  if (own(parsed, "json") === true) { io.print(jsonLine(sizes, output)); return 0; }
  const gib = sizes.host.memoryBytes / 1024 ** 3, live = sizes.deployment;
  io.print(text(`Docker host: ${sizes.host.cpus} CPUs, ${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB memory`, output));
  io.print(text(live === null ? `No live local deployment named ${name} in ${projectRoot}.`
    : `${live.name} revision ${live.revision}: ${live.memory === undefined ? "no memory limit" : `--memory ${live.memory}`} ${live.cpus === undefined ? "no CPU limit" : `--cpus ${live.cpus}`}`, output));
  return 0;
}

/** `omega deploy redeploy --local-docker`: --yes first, then serve a recorded revision again. The live one (no --revision,
 * or its own number) starts again as a new container (the restart path); another revision is served again in its place
 * (the rollback path, whose refusals cover a revision the deployment never had or that never served). */
export async function localRedeployCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor,
  secrets: () => Record<string, string>): Promise<number> {
  requireDeployConfirmation({ action: "redeploy", yes: own(parsed, "yes") });
  if (own(parsed, "watch") === true) { io.printError("omega deploy redeploy --local-docker does not take --watch: it returns once /health answers."); return 2; }
  // One local call, never retried: an Idempotency-Key would be a promise this machine does not keep.
  if (own(parsed, "idempotencyKey") !== undefined) { io.printError("omega deploy redeploy --local-docker does not take --idempotency-key: it is one local call, not a request a control plane retries."); return 2; }
  const revision = own(parsed, "revision");
  const { projectRoot, name } = location(parsed);
  const live = revision === undefined ? undefined : readLocalRecord(projectRoot, name)?.current;
  if (revision === undefined || revision === live) return localRestartCommand(parsed, io, output);
  // A deployer refusal (no such revision, one that never served) prints as rollback's does, exit 2.
  return localRollbackCommand(parsed, io, output, secrets);
}

/**
 * A refusal for secrets that must be supplied again, its command completed with what this invocation added: --project (unless
 * it is this directory), --env-file and the secret names it gave, --timeout, --json and --yes. Any other error as it is.
 */
export async function withSecretsInvocation(error: unknown, parsed: DeployArgs, supplied: Readonly<Record<string, string>>, projectRoot: string, name: string): Promise<unknown> {
  if (!(error instanceof LocalSecretsNeededError)) return error;
  const project = own(parsed, "projectPath"), envFile = own(parsed, "envFile"), timeout = own(parsed, "timeoutSeconds"), given = own(parsed, "secrets") ?? [];
  // The names in the refusal come from the record: the names of a revision not proven to be this machine's (or of a revision the refusal
  // does not name) are not offered as --secret options, read, or listed.
  const unproven = error.invocation.recordNotProven === true || typeof error.revision !== "number" || !await revisionIsThisMachines(projectRoot, name, error.revision);
  const kept = unproven ? {} : keptValues(secretScope(projectRoot, name, error.command.prefix), error.required.filter(mayBePrinted));
  const keptNames = Object.keys(kept).filter((key) => !Object.hasOwn(supplied, key) || supplied[key] === kept[key]);
  const environment = own(parsed, "envName");
  const scoped = environment === undefined ? error : new LocalSecretsNeededError(error.headline, error.missing, error.required, {
    ...error.command, name: own(parsed, "name") ?? name.slice(0, -(environment.length + 1)), args: ["--env-name", environment, ...(error.command.args ?? [])]
  }, error.invocation, error.revision);
  return scoped.within({ keptNames, ...(project === undefined || path.resolve(project) === process.cwd() ? {} : { project }),
    ...(envFile === undefined ? {} : { envFile: { path: envFile, names: Object.keys(supplied).filter((key) => !given.includes(key)) } }),
    ...(timeout === undefined ? {} : { timeoutSeconds: timeout }), json: own(parsed, "json") === true, yes: own(parsed, "yes") === true,
    ...((parsed as { skipReleaseCommand?: unknown }).skipReleaseCommand === true ? { skipReleaseCommand: true } : {}), ...(unproven ? { recordNotProven: true } : {}) });
}
// Imported last (imports are hoisted) so the line numbers above stay as they were.
import { regExpTest } from "./own-fields.js";

import { runControlRecord, type RunControlActor, type RunControlRecord } from "@omega/core";
import { runControlFromJson, runControlSummaryLine } from "./run-control-summary.js";

/** The actor this CLI's stops and starts are recorded under, as a Studio server derives it from OWN_RUNTIME_STOP_ACTOR. */
const OWN_CONTROL_ACTOR: RunControlActor = { kind: "operator", display: OWN_STOP_ACTOR };

/** The deployer's stop or resume request: `by`, and for a stop the --reason and --emergency (cancelInFlight) given. */
function stopRequest(parsed: DeployArgs, stopping: boolean): { readonly by: string; readonly reason?: string; readonly cancelInFlight?: boolean } {
  const reason = stopField(parsed, "reason"), emergency = stopField(parsed, "emergency") === true;
  return { by: OWN_STOP_ACTOR, ...(stopping && typeof reason === "string" ? { reason } : {}), ...(stopping && emergency ? { cancelInFlight: true } : {}) };
}

/**
 * The run-control record of a stop or start: the one the deployer returns when it returns one (it lists the runs an emergency stop
 * cancelled), else one built here. `noop`: the deployment was already stopped (a stop keeps the earlier one) or had no stop to clear.
 */
function deploymentControl(parsed: DeployArgs, name: string, result: unknown, stopping: boolean, noop: boolean): RunControlRecord {
  const returned = runControlFromJson(stopField(result, "control"));
  if (returned !== undefined) return returned;
  const reason = stopField(parsed, "reason");
  return runControlRecord({ scope: "deployment", target: name, action: stopping ? stopField(parsed, "emergency") === true ? "emergency_stop" : "stop" : "resume",
    actor: OWN_CONTROL_ACTOR, ...(typeof reason === "string" ? { reason } : {}), at: new Date().toISOString(), result: { status: noop ? "noop" : "applied" } });
}
