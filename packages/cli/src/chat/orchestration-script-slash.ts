/**
 * `/scripts`: the orchestration-script runs of this workspace. `/scripts` (or `/scripts list`) shows numbered rows: the
 * session's live runs first, as their progress chip, then the runs whose journals sit under
 * `<workspaceRoot>/.omega/orchestration-scripts/`, newest first. `/scripts inspect <runId|row number|last>` rebuilds one
 * run from its journal (attempts with their recorded approvers, limits, step rows and the final outcome) and adds the
 * phase, counts and active lane IDs of a live run. An existing journal that cannot reconstruct an attempt is reported as
 * unreadable (`journal_unreadable` in JSON if there is no live run); the list shows such a run with that state and
 * the file to check, as it shows a copied journal with `journal_mismatch`. `/scripts cancel <runId>` stops a live run of
 * this session: lanes are cancelled and the run settles paused with reason `cancelled`, which its journal records.
 * The command is registered whether or not orchestration scripts are on, so every surface answers it; with scripts
 * off it says how to turn them on and still reads the journals on disk. Every journal-derived string is shown
 * through escapeOrchestrationScriptText. Row references and plain wording live in orchestration-script-slash-rows.ts.
 */
import { stringifyTerminalSafeJson } from "./terminal-text-sanitizer.js";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, type JsonValue, type OmegaDurableTaskJournalRecord } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField, regExpTest } from "../own-fields.js";
import {
  ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID,
  ORCHESTRATION_SCRIPT_RUN_ID_PATTERN,
  orchestrationJournalPath,
  type OrchestrationRunApprover,
  type OrchestrationSandboxReceipt
} from "./orchestration-script-journal.js";
import { escapeOrchestrationScriptText } from "./orchestration-script-escape.js";
import { ORCHESTRATION_SCRIPTS_OFF_SWITCH, orchestrationScriptsSwitchedOff } from "./orchestration-script-limits.js";
import { formatOrchestrationChip } from "./orchestration-script-chip.js";
import { cancelIndexedOrchestrationLanes, indexedOrchestrationLaneTaskIds } from "./orchestration-script-lanes.js";
import type { OrchestrationLiveRun, OrchestrationRunRegistry, OrchestrationRunRegistryEvent } from "./orchestration-script-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import * as rows from "./orchestration-script-slash-rows.js";

export const ORCHESTRATION_SCRIPTS_SLASH_PROTOCOL = "omega-chat-orchestration-scripts/v0";
export const ORCHESTRATION_SCRIPTS_USAGE = "/scripts [on|list|inspect <runId|row number|last>|cancel <runId>] [--json]";
// Keep the v0 usage fields byte-compatible for existing JSON error responses.
const RESULT_PREVIEW_CHARS = 200;
const FINAL_PREVIEW_CHARS = 2_000;
/** How long `/scripts cancel` waits for the run to settle before it answers without the final status. */
const CANCEL_SETTLE_WAIT_MS = 10_000;

export interface OrchestrationScriptSlashInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  /** The session's live runs; undefined when orchestration scripts are off. Read at call time. */
  readonly getRuns: () => OrchestrationRunRegistry | undefined;
  /** Tests only: the clock for elapsed time. */
  readonly now?: () => number;
}

const escapeText = escapeOrchestrationScriptText;

// --- reading journals --------------------------------------------------------------------------------------------

interface DiskAttempt {
  readonly attempt: number;
  readonly scriptHash?: string;
  readonly sandbox?: OrchestrationSandboxReceipt;
  readonly approver?: OrchestrationRunApprover;
  readonly approvedBy?: string;
  readonly limits?: { readonly maxConcurrency?: number; readonly maxAgents?: number; readonly maxItems?: number; readonly stepTimeoutMs?: number };
  readonly status?: string;
  readonly reason?: string;
  readonly error?: string;
  readonly value?: JsonValue;
  readonly hasValue: boolean;
}

interface DiskStep {
  readonly stepId: string;
  readonly attempt: number;
  readonly agent: string;
  /** started, succeeded, failed, cancelled, stale or deferred. */
  readonly status: string;
  readonly laneTaskId?: string;
  readonly seq?: number;
  readonly resultText?: string;
  readonly truncated?: boolean;
  readonly error?: string;
  readonly createdAt: string;
}

interface DiskRun {
  readonly runId: string;
  readonly attempts: readonly DiskAttempt[];
  readonly steps: readonly DiskStep[];
  readonly updatedAt: string;
}

/**
 * A journal in a run's directory whose records name another run (a journal copied or moved under this run id). The
 * run refuses it with `journal_binding_mismatch`, so `/scripts` lists it with that state instead of hiding it.
 */
interface DiskMismatch {
  readonly runId: string;
  /** The run ids the journal's records name, sorted. */
  readonly journalRunIds: readonly string[];
  readonly updatedAt: string;
}

/**
 * A journal in a run's directory that does not read as a run (for example a final or lane record without its attempt
 * header, or a file that does not parse). `/scripts` lists it with the state `journal_unreadable` instead of hiding it.
 */
interface DiskUnreadable {
  readonly runId: string;
  readonly unreadable: true;
  /** The journal file's modification time, or "" when it cannot be read. */
  readonly updatedAt: string;
}

type DiskListed = DiskRun | DiskMismatch | DiskUnreadable;

const isMismatch = (run: DiskListed): run is DiskMismatch => Object.hasOwn(run, "journalRunIds");
const isUnreadable = (run: DiskListed): run is DiskUnreadable => Object.hasOwn(run, "unreadable");

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function sandboxReceipt(value: unknown): OrchestrationSandboxReceipt | undefined {
  if (!isRecord(value)) return undefined;
  const backend = ownField(value, "backend");
  const image = ownField(value, "image");
  const network = ownField(value, "network");
  const probe = ownField(value, "probe");
  if (backend !== "docker" && backend !== "podman" && backend !== "bwrap" && backend !== "darwin" && backend !== "inline" && backend !== null) return undefined;
  if (image !== null && typeof image !== "string") return undefined;
  if (backend === "docker" || backend === "podman"
    ? image === null || !regExpTest(/^[a-z0-9._:/-]{1,256}@sha256:[a-f0-9]{64}$/u, image)
    : image !== null) return undefined;
  if (network !== "none" && network !== null) return undefined;
  if (probe !== "ok" && probe !== "failed" && probe !== "unavailable" && probe !== "not_run" && probe !== "inline") return undefined;
  return { backend, image, network, probe };
}

/** Builds disk views from attempt headers. A final or lane record without its own header makes the journal unreadable. */
function parseRecords(runId: string, records: readonly OmegaDurableTaskJournalRecord[]): DiskRun | undefined {
  const headers = new Map<number, OmegaDurableTaskJournalRecord>();
  const finals = new Map<number, Record<string, unknown>>();
  const steps: DiskStep[] = [];
  let updatedAt = "";
  for (const record of records) {
    const stamp = record.updatedAt ?? record.createdAt ?? "";
    if (stamp > updatedAt) updatedAt = stamp;
    const header = /^run\/attempt\/(\d+)$/u.exec(record.stepId);
    if (header !== null) {
      const attempt = Number(header[1]);
      if (!Number.isSafeInteger(attempt) || attempt < 1) return undefined;
      headers.set(attempt, record);
      continue;
    }
    const final = /^run\/final\/(\d+)$/u.exec(record.stepId);
    if (final !== null) {
      finals.set(Number(final[1]), isRecord(record.result) ? record.result : {});
      continue;
    }
    if (!record.stepId.startsWith("agent/")) continue;
    const input = isRecord(record.input) ? record.input : {};
    const metadata = isRecord(record.metadata) ? record.metadata : {};
    const result = isRecord(record.result) ? record.result : {};
    const laneStatus = str(metadata.laneStatus);
    const status = record.status === "failed" && (laneStatus === "cancelled" || laneStatus === "stale" || laneStatus === "deferred")
      ? laneStatus : record.status;
    const laneTaskId = str(metadata.laneTaskId) ?? str(result.laneTaskId);
    const seq = num(metadata.seq);
    const text = str(result.text);
    steps.push({
      stepId: record.stepId,
      attempt: num(metadata.attempt) ?? 0,
      agent: str(input.agent) ?? "?",
      status,
      ...(laneTaskId !== undefined ? { laneTaskId } : {}),
      ...(seq !== undefined ? { seq } : {}),
      ...(record.status === "succeeded" && text !== undefined ? { resultText: text, truncated: result.truncated === true } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      createdAt: record.createdAt ?? ""
    });
  }
  if (headers.size === 0 || [...finals.keys()].some((attempt) => !headers.has(attempt)) || steps.some((step) => !headers.has(step.attempt))) {
    return undefined;
  }
  const attempts = [...headers].sort(([a], [b]) => a - b).map(([attempt, record]): DiskAttempt => {
    const header = isRecord(record.input) ? record.input : {};
    const final = finals.get(attempt);
    const limits = isRecord(header.limits) ? header.limits : undefined;
    const scriptHash = str(header.scriptHash);
    const sandbox = isRecord(record.result) ? sandboxReceipt(ownField(record.result, "sandbox")) : undefined;
    const approver = ownField(header, "approver");
    const status = str(final === undefined ? undefined : ownField(final, "status"));
    const reason = str(final?.reason);
    const error = str(final?.error);
    const hasValue = final !== undefined && Object.hasOwn(final, "value");
    return {
      attempt,
      ...(scriptHash !== undefined ? { scriptHash } : {}),
      ...(sandbox !== undefined ? { sandbox } : {}),
      ...(approver === "operator" || approver === "auto" ? { approver } : {}),
      ...(ownField(header, "approvedSurface") === "console" && typeof ownField(header, "approvedBy") === "string" && (ownField(header, "approvedBy") as string).length <= 200
        ? { approvedBy: ownField(header, "approvedBy") as string } : {}),
      ...(limits !== undefined ? {
        limits: {
          ...(num(limits.maxConcurrency) !== undefined ? { maxConcurrency: num(limits.maxConcurrency)! } : {}),
          ...(num(limits.maxAgents) !== undefined ? { maxAgents: num(limits.maxAgents)! } : {}),
          ...(num(limits.maxItems) !== undefined ? { maxItems: num(limits.maxItems)! } : {}),
          ...(num(limits.stepTimeoutMs) !== undefined ? { stepTimeoutMs: num(limits.stepTimeoutMs)! } : {})
        }
      } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(hasValue ? { value: final!.value as JsonValue } : {}),
      hasValue
    };
  });
  steps.sort((a, b) => a.attempt - b.attempt || (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER) || a.createdAt.localeCompare(b.createdAt));
  return { runId, attempts, steps, updatedAt };
}

async function readRun(workspaceRoot: string, runId: string): Promise<DiskRun | DiskMismatch | "unreadable" | undefined> {
  const file = orchestrationJournalPath(workspaceRoot, runId);
  try {
    if (!(await stat(file)).isFile()) return "unreadable";
  } catch (error) {
    return ownField(error, "code") === "ENOENT" ? undefined : "unreadable";
  }
  try {
    // A file journal belongs to one run: records for another run mean a copied or moved journal (as the run reads it).
    const records = await new FileOmegaDurableTaskJournalStore(file).list({ taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID });
    const journalRunIds = [...new Set(records.map((record) => record.epochId).filter((epochId) => epochId !== runId))].sort();
    if (journalRunIds.length > 0) {
      const updatedAt = records.reduce((max, record) => {
        const stamp = record.updatedAt ?? record.createdAt ?? "";
        return stamp > max ? stamp : max;
      }, "");
      return { runId, journalRunIds, updatedAt };
    }
    // The journal is created by the first attempt header, so a present file with no attempts is not a missing run.
    return parseRecords(runId, records) ?? "unreadable";
  } catch {
    return "unreadable";
  }
}

async function journalModifiedAt(workspaceRoot: string, runId: string): Promise<string> {
  try {
    return (await stat(orchestrationJournalPath(workspaceRoot, runId))).mtime.toISOString();
  } catch {
    return "";
  }
}

async function readRuns(workspaceRoot: string): Promise<DiskListed[]> {
  let names: string[];
  try {
    names = await readdir(path.join(workspaceRoot, ".omega", "orchestration-scripts"));
  } catch {
    return [];
  }
  const runs = await Promise.all(names.filter((name) => regExpTest(ORCHESTRATION_SCRIPT_RUN_ID_PATTERN, name)).map(async (name): Promise<DiskListed | undefined> => {
    const run = await readRun(workspaceRoot, name);
    return run === "unreadable" ? { runId: name, unreadable: true, updatedAt: await journalModifiedAt(workspaceRoot, name) } : run;
  }));
  return runs.filter((run): run is DiskListed => run !== undefined).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId));
}

function latest(run: DiskRun): DiskAttempt {
  return run.attempts[run.attempts.length - 1]!;
}

function runScriptHash(run: DiskRun): string | undefined {
  for (let index = run.attempts.length - 1; index >= 0; index -= 1) {
    const hash = run.attempts[index]!.scriptHash;
    if (hash !== undefined) return hash;
  }
  return undefined;
}

/**
 * Steps answered: done = a step with a succeeded record in any attempt; otherwise the step's latest outcome decides,
 * so cancelled = a step whose latest lane was cancelled, and failed = a step whose latest lane failed or went stale.
 * A deferred reservation starts no lane, so it cannot replace the latest outcome.
 */
function stepCounts(run: DiskRun): { readonly done: number; readonly failed: number; readonly cancelled: number } {
  const byStep = new Map<string, { succeeded: boolean; last?: string }>();
  // run.steps is in attempt and sequence order, so the last record seen is the step's latest outcome.
  for (const step of run.steps) {
    const entry = byStep.get(step.stepId) ?? { succeeded: false };
    if (step.status === "succeeded") entry.succeeded = true;
    else if (step.status !== "started" && step.status !== "deferred") entry.last = step.status;
    byStep.set(step.stepId, entry);
  }
  let done = 0;
  let failed = 0;
  let cancelled = 0;
  for (const entry of byStep.values()) {
    if (entry.succeeded) done += 1;
    else if (entry.last === "cancelled") cancelled += 1;
    else if (entry.last !== undefined) failed += 1;
  }
  return { done, failed, cancelled };
}

/** A run with no final record for its latest attempt stopped without settling (the chat exited mid-run). */
function runStatus(run: DiskRun): string {
  return ownField(latest(run), "status") ?? "unfinished";
}

// --- rendering ---------------------------------------------------------------------------------------------------

const shortStep = (stepId: string): string => escapeText(stepId.replace(/^agent\//u, "").slice(0, 12));

function preview(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return escapeText(text);
  return `${escapeText(chars.slice(0, max).join(""))} (+${chars.length - max} characters)`;
}

/** Multi-line text continues on indented lines, so a result cannot pass itself off as another row. */
const indentContinuation = (text: string, indent: string): string => text.split("\n").join(`\n${indent}`);

/** The list line and inspect text of a mismatched journal: its state, the runs it names, and what a run does. */
function mismatchText(run: DiskMismatch): string {
  const named = run.journalRunIds.map(escapeText).join(", ");
  return `${run.runId} · journal_mismatch · its records name run ${named}, so it is a copied or moved journal; ` +
    "a run with this id is refused with journal_binding_mismatch. " +
    "Find the original matching journal to relaunch, or start a new run without runId.";
}

/** The list line of a journal that does not read as a run: its state and what to do with the file. */
function unreadableText(run: DiskUnreadable): string {
  return `${run.runId} · journal_unreadable · its journal could not be read as a run; ` +
    `check .omega/orchestration-scripts/${run.runId}/journal.json, or move it aside and start a new run without runId`;
}

function diskRunLine(run: DiskListed): string {
  if (isMismatch(run)) return mismatchText(run);
  if (isUnreadable(run)) return unreadableText(run);
  const counts = stepCounts(run);
  const hash = runScriptHash(run);
  return [
    run.runId,
    escapeText(runStatus(run)),
    `attempt ${latest(run).attempt}`,
    // "0 lanes" for a run that started none; otherwise "lanes: N done · N failed[ · N cancelled]".
    rows.orchestrationLaneCountsText(counts, run.steps),
    // The row number is added by the list, so inspect and the JSON views keep the plain line.
    `script ${hash !== undefined ? escapeText(hash.slice(0, 12)) : "–"}`,
    ...networkRowText(run)
  ].join(" · ");
}

/** A refused network script says it was not run; a failed one says it ran and was stopped. */
function networkRowText(run: DiskRun): readonly string[] {
  const last = latest(run), status = ownField(last, "status");
  if (last.reason !== ORCHESTRATION_NETWORK_NOT_RUN_REASON) return [];
  if (status === "refused") return [ORCHESTRATION_NOT_RUN_ROW_TEXT];
  return status === "failed" ? [ORCHESTRATION_NETWORK_STOPPED_TEXT.toLowerCase()] : [];
}

function stepLine(step: DiskStep): string {
  const head = [
    `  ${shortStep(step.stepId)}`,
    escapeText(step.agent),
    escapeText(step.status),
    `lane ${step.laneTaskId !== undefined ? escapeText(step.laneTaskId) : "–"}`,
    `seq ${step.seq !== undefined ? String(step.seq) : "–"}`
  ].join(" · ");
  const indent = "      ";
  if (step.resultText !== undefined) {
    const text = preview(step.resultText, RESULT_PREVIEW_CHARS) + (step.truncated === true ? " (cut at 16 KiB in the journal)" : "");
    return `${head}\n${indent}${indentContinuation(text, indent)}`;
  }
  if (step.error !== undefined) return `${head}\n${indent}error: ${indentContinuation(preview(step.error, RESULT_PREVIEW_CHARS), indent)}`;
  return head;
}

function attemptLine(attempt: DiskAttempt, isLive: boolean): string {
  return [
    `Attempt ${attempt.attempt}`,
    escapeText(ownField(attempt, "status") ?? (isLive ? "running" : "unfinished")),
    ...(attempt.reason !== undefined ? [`reason ${escapeText(attempt.reason)}`] : []),
    ...(attempt.approver !== undefined ? [attempt.approvedBy !== undefined ? `approved by ${escapeText(attempt.approvedBy)} (Console)` : rows.orchestrationApproverText(attempt.approver)] : [])
  ].join(" · ");
}

function sandboxLine(run: DiskRun): string | undefined {
  const sandbox = latest(run).sandbox;
  if (sandbox === undefined) return undefined;
  // The reader accepts only pinned refs; omit the final 52 hex characters from the display.
  const image = sandbox.image === null ? "image none" : sandbox.image.slice(0, -52);
  return `Sandbox: ${sandbox.backend ?? "no backend"} · ${image} · network ${sandbox.network ?? "unverified"} · probe ${sandbox.probe}. ` +
    `${sandbox.image === null ? "Run" : "The image digest is shortened here; run"} /scripts inspect ${run.runId} --json for ${sandbox.image === null ? "" : "the full digest and "}receipts by attempt.`;
}

function limitsLine(run: DiskRun): string | undefined {
  for (let index = run.attempts.length - 1; index >= 0; index -= 1) {
    const limits = run.attempts[index]!.limits;
    if (limits === undefined) continue;
    const part = (value: number | undefined, text: string): string[] => (value !== undefined ? [text.replace("#", String(value))] : []);
    return `Limits: ${[
      ...part(limits.maxAgents, "up to # lanes in total"),
      ...part(limits.maxConcurrency, "# at once"),
      ...part(limits.maxItems, "# items per parallel or pipeline"),
      ...part(limits.stepTimeoutMs, "step timeout # ms")
    ].join(" · ")}`;
  }
  return undefined;
}

function finalLine(run: DiskRun): string | undefined {
  const last = latest(run);
  if (last.hasValue) return `Result: ${indentContinuation(preview(JSON.stringify(last.value) ?? "null", FINAL_PREVIEW_CHARS), "  ")}`;
  if (last.error !== undefined) return `Error: ${indentContinuation(preview(last.error, FINAL_PREVIEW_CHARS), "  ")}`;
  return undefined;
}

// Pair indexed running tasks with their latest started record, including lanes adopted from earlier attempts.
function withLiveLaneIds(disk: DiskRun, journalPath: string): DiskRun {
  const laneIds = indexedOrchestrationLaneTaskIds(disk.runId, journalPath);
  if (laneIds.size === 0) return disk;
  const latestStarted = new Map<string, DiskStep>();
  for (const step of disk.steps) {
    if (step.status === "started" && step.attempt > (latestStarted.get(step.stepId)?.attempt ?? 0)) latestStarted.set(step.stepId, step);
  }
  return {
    ...disk,
    steps: disk.steps.map((step) => {
      if (latestStarted.get(step.stepId) !== step || step.laneTaskId !== undefined) return step;
      const laneTaskId = laneIds.get(step.stepId);
      return laneTaskId === undefined ? step : { ...step, laneTaskId };
    })
  };
}

function renderInspect(runId: string, disk: DiskRun | undefined, live: OrchestrationLiveRun | undefined, nowMs: number): string {
  const lines = [`Orchestration script run ${runId}`];
  const sha = live?.scriptSha256 ?? (disk !== undefined ? runScriptHash(disk) : undefined);
  lines.push(`sha256 ${sha !== undefined ? escapeText(sha) : "–"}`);
  if (live !== undefined) lines.push(`Live: ${formatOrchestrationChip(live, nowMs).slice(`script ${live.runId} · `.length)}`);
  if (disk !== undefined) {
    for (const attempt of disk.attempts) {
      lines.push(attemptLine(attempt, live !== undefined && attempt === latest(disk)));
    }
    const limits = limitsLine(disk);
    if (limits !== undefined) lines.push(limits);
    const sandbox = sandboxLine(disk);
    if (sandbox !== undefined) lines.push(sandbox);
    lines.push(disk.steps.length > 0 ? "Steps:" : "Steps: none journaled");
    let attempt = -1;
    for (const step of disk.steps) {
      if (step.attempt !== attempt && disk.attempts.length > 1) lines.push(` attempt ${step.attempt}`);
      attempt = step.attempt;
      lines.push(stepLine(step));
    }
    const final = finalLine(disk);
    if (final !== undefined) lines.push(final);
  }
  return `${lines.join("\n")}\n`;
}

// --- JSON views --------------------------------------------------------------------------------------------------

function liveJson(run: OrchestrationLiveRun, nowMs: number) {
  return {
    runId: run.runId,
    scriptSha256: run.scriptSha256,
    status: run.snapshot.status,
    attempt: run.snapshot.attempt,
    ...(run.phase !== undefined ? { phase: run.phase } : {}),
    counts: { ...run.snapshot.counts },
    elapsedMs: Math.max(0, nowMs - run.startedAtMs)
  };
}

function mismatchJson(run: DiskMismatch) {
  return { runId: run.runId, status: "journal_mismatch", reason: "journal_binding_mismatch", journalRunIds: [...run.journalRunIds], updatedAt: run.updatedAt };
}

function unreadableJson(run: DiskUnreadable) {
  return { runId: run.runId, status: "journal_unreadable", reason: "journal_unreadable", updatedAt: run.updatedAt };
}

function diskJson(run: DiskRun, withSteps: boolean) {
  const counts = stepCounts(run);
  const hash = runScriptHash(run);
  return {
    runId: run.runId,
    status: runStatus(run),
    attempt: latest(run).attempt,
    ...(hash !== undefined ? { scriptSha256: hash } : {}),
    done: counts.done,
    failed: counts.failed,
    cancelled: counts.cancelled,
    updatedAt: run.updatedAt,
    ...(withSteps ? { attempts: run.attempts.map(({ hasValue: _hasValue, ...attempt }) => attempt), steps: run.steps } : {})
  };
}

const writeJson = (io: ChatCommandIo, scripts: Record<string, unknown>): void => {
  writeOut(io, `${stringifyTerminalSafeJson({ protocol: ORCHESTRATION_SCRIPTS_SLASH_PROTOCOL, scripts })}\n`);
};

// --- the command -------------------------------------------------------------------------------------------------

const OFF_NOTICE = "Code scripts are off in this chat. To turn them on, /exit and run omega chat --orchestration-scripts.";
const ON_NOTICE = "Code scripts are on: each runs in a sandbox with the network off, after you approve its card (full-access skips the card).\nNext: ask for an exact answer, such as \"What is the sum of the first 20 primes? Use code.\"";
const ON_LIST_NOTICE = "Code scripts are on in this chat: each runs in a sandbox with the network off, after you approve its card (full-access skips the card).";

/**
 * The `/scripts` notice when scripts are off. When the env switch holds an off value it outranks
 * `--orchestration-scripts`, so the notice names that setting and how to change it instead of the start flag.
 */
function offNotice(env: Readonly<Record<string, string | undefined>>): string {
  if (!orchestrationScriptsSwitchedOff(env, [])) return OFF_NOTICE;
  const name = ORCHESTRATION_SCRIPTS_OFF_SWITCH.env;
  const setting = `${name}=${escapeText((env[name] ?? "").trim())}`;
  return `Code scripts are off: ${setting} is set in the environment, and it outranks --orchestration-scripts.\n` +
    `To turn them on, /exit, unset ${name} (or set ${name}=1) and start omega chat again.`;
}
const NO_RUNS = "No orchestration script runs in this workspace.";
const badIdText = (id: string): string => `${escapeText(id)} is not an orchestration script run id (osr- and 16 characters from a-z and 2-7).`;

type Parsed =
  | { readonly ok: true; readonly action: "on"; readonly json: boolean }
  | { readonly ok: true; readonly action: "list"; readonly json: boolean }
  | { readonly ok: true; readonly action: "inspect" | "cancel"; readonly runId: string; readonly json: boolean }
  | { readonly ok: false; readonly json: boolean; readonly reason: "missing-arguments" | "invalid-arguments" | "unexpected-arguments" | "invalid-run-id"; readonly error: string };

function parse(line: string, jsonDefault: boolean): Parsed {
  const tokens = line.trim().split(/\s+/u).slice(1);
  const json = jsonDefault || tokens.includes("--json");
  const rest = tokens.filter((token) => token !== "--json");
  const usage = `Usage: ${ORCHESTRATION_SCRIPTS_USAGE}`;
  const action = (rest[0] ?? "list").toLowerCase();
  if (action === "on") {
    return rest.length > 1 ? { ok: false, json, reason: "unexpected-arguments", error: usage } : { ok: true, action, json };
  }
  if (action === "list") {
    return rest.length > 1 ? { ok: false, json, reason: "unexpected-arguments", error: usage } : { ok: true, action, json };
  }
  if (action !== "inspect" && action !== "cancel") return { ok: false, json, reason: "invalid-arguments", error: usage };
  if (rest.length < 2) return { ok: false, json, reason: "missing-arguments", error: usage };
  if (rest.length > 2) return { ok: false, json, reason: "unexpected-arguments", error: usage };
  const runId = rest[1]!;
  if (!regExpTest(ORCHESTRATION_SCRIPT_RUN_ID_PATTERN, runId) && (action === "cancel" || !rows.isOrchestrationScriptRowRef(runId))) return { ok: false, json, reason: "invalid-run-id", error: badIdText(runId) + (action === "inspect" ? rows.ORCHESTRATION_SCRIPTS_INSPECT_REF_HINT : "") };
  return { ok: true, action, runId, json };
}

function waitForSettle(registry: OrchestrationRunRegistry, runId: string, maxMs: number): Promise<OrchestrationLiveRun | undefined> {
  return new Promise((resolve) => {
    let unsubscribe: () => void = () => undefined;
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(undefined);
    }, maxMs);
    timer.unref?.();
    unsubscribe = registry.subscribe((event: OrchestrationRunRegistryEvent) => {
      if (event.kind !== "settled" || event.run.runId !== runId) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(event.run);
    });
    if (registry.get(runId) === undefined) {
      clearTimeout(timer);
      unsubscribe();
      resolve(undefined);
    }
  });
}

export function createOrchestrationScriptSlashCommands<Ctx>(input: OrchestrationScriptSlashInput): readonly ChatSlashCommand<Ctx>[] {
  const now = input.now ?? Date.now;
  return [
    {
      name: "/scripts",
      summary: "code scripts: on, list, inspect or cancel runs — /scripts [on|list|inspect <runId|row number|last>|cancel <runId>]",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const registry = input.getRuns();
        const parsed = await rows.resolveOrchestrationScriptRowRef(parse(line, input.json), registry, () => readRuns(input.workspaceRoot));
        if (!parsed.ok) {
          if (parsed.json) writeJson(input.io, { ok: false, reason: parsed.reason, error: parsed.error, usage: ORCHESTRATION_SCRIPTS_USAGE });
          else writeOut(input.io, `${parsed.error}\n`);
          return;
        }
        if (parsed.action === "on") {
          const enabled = registry !== undefined;
          if (parsed.json) {
            writeJson(input.io, { ok: true, action: "on", enabled });
          } else {
            writeOut(input.io, `${enabled ? ON_NOTICE : offNotice(input.io.env ?? process.env)}\n`);
          }
          return;
        }
        const nowMs = now();
        if (parsed.action === "list") {
          const live = registry?.list() ?? [];
          const liveIds = new Set(live.map((run) => run.runId));
          const disk = (await readRuns(input.workspaceRoot)).filter((run) => !liveIds.has(run.runId));
          if (parsed.json) {
            writeJson(input.io, { ok: true, action: "list", enabled: registry !== undefined, live: live.map((run) => liveJson(run, nowMs)), runs: disk.map((run) => (isMismatch(run) ? mismatchJson(run) : isUnreadable(run) ? unreadableJson(run) : diskJson(run, false))) });
            return;
          }
          const lines = [
            registry === undefined ? offNotice(input.io.env ?? process.env) : ON_LIST_NOTICE,
            ...live.map((run, index) => rows.numberedOrchestrationRow(index + 1, formatOrchestrationChip(run, nowMs))),
            ...disk.map((run, index) => rows.numberedOrchestrationRow(live.length + index + 1, diskRunLine(run)))
          ];
          lines.push(live.length === 0 && disk.length === 0 ? NO_RUNS : rows.ORCHESTRATION_SCRIPTS_LIST_HINT);
          writeOut(input.io, `${lines.join("\n")}\n`);
          return;
        }
        if (parsed.action === "inspect") {
          const journal = await readRun(input.workspaceRoot, parsed.runId);
          if (journal !== undefined && journal !== "unreadable" && isMismatch(journal)) {
            if (parsed.json) writeJson(input.io, { ok: false, action: "inspect", ...mismatchJson(journal), error: mismatchText(journal) });
            else writeOut(input.io, `${mismatchText(journal)}\n`);
            return;
          }
          const journalError = journal === "unreadable" ? `Journal for orchestration script run ${parsed.runId} could not be read.` : undefined;
          const live = registry?.get(parsed.runId);
          const disk = journal === "unreadable" || journal === undefined ? undefined
            : live === undefined || live.tracksScriptLanes === true
              ? withLiveLaneIds(journal, orchestrationJournalPath(input.workspaceRoot, parsed.runId))
              : journal;
          if (live === undefined && disk === undefined) {
            if (parsed.json) {
              writeJson(input.io, {
                ok: false, action: "inspect", runId: parsed.runId,
                ...(journalError === undefined ? { reason: "not_found" } : { reason: "journal_unreadable", error: journalError })
              });
            } else {
              writeOut(input.io, `${journalError ?? `No orchestration script run ${parsed.runId} in this workspace.`}\n`);
            }
            return;
          }
          if (parsed.json) {
            writeJson(input.io, {
              ok: true, action: "inspect",
              run: {
                runId: parsed.runId, ...(disk !== undefined ? diskJson(disk, true) : {}),
                ...(live !== undefined ? { live: liveJson(live, nowMs) } : {}), ...(journalError !== undefined ? { journalError } : {})
              }
            });
            return;
          }
          writeOut(input.io, renderInspect(parsed.runId, disk, live, nowMs) + (journalError === undefined ? "" : `${journalError}\n`));
          return;
        }
        const { runId } = parsed;
        const live = registry?.get(runId);
        const settledPromise = registry !== undefined && live !== undefined
          ? waitForSettle(registry, runId, CANCEL_SETTLE_WAIT_MS)
          : undefined;
        const cancelled = settledPromise !== undefined && registry?.cancel(runId) === true;
        const indexed = cancelIndexedOrchestrationLanes(runId, orchestrationJournalPath(input.workspaceRoot, runId));
        const stopping = indexed + (live?.tracksScriptLanes === true ? 0 : live?.snapshot.counts.running ?? 0);
        if (!cancelled && indexed === 0) {
          if (parsed.json) writeJson(input.io, { ok: false, action: "cancel", reason: "not_running", runId });
          else writeOut(input.io, `${runId} is not running in this session.\n`);
          return;
        }
        if (!parsed.json) {
          writeOut(input.io, `Cancelling ${runId}: ${stopping} ${stopping === 1 ? "lane" : "lanes"} stopping.\n`);
          if (!cancelled) {
            writeOut(input.io, `No live script run for ${runId} in this session; cancellation was sent to its background lanes.\n`);
            return;
          }
        }
        const settled = cancelled ? await settledPromise : undefined;
        if (parsed.json) {
          writeJson(input.io, {
            ok: true, action: "cancel", runId, lanesStopping: stopping,
            ...(!cancelled ? { liveInSession: false } : {}),
            ...(settled !== undefined ? { status: settled.snapshot.status, ...(settled.snapshot.reason !== undefined ? { reason: settled.snapshot.reason } : {}) } : {})
          });
          return;
        }
        writeOut(input.io, settled !== undefined
          ? `${parsed.runId} stopped: ${escapeText(settled.snapshot.status)}${settled.snapshot.reason !== undefined ? `, reason ${escapeText(settled.snapshot.reason)}` : ""}. /scripts inspect ${parsed.runId} shows its journal.\n`
          : `${parsed.runId} is stopping; /scripts inspect ${parsed.runId} shows its journal.\n`);
      }
    }
  ];
}
import { ORCHESTRATION_NETWORK_NOT_RUN_REASON, ORCHESTRATION_NETWORK_STOPPED_TEXT, ORCHESTRATION_NOT_RUN_ROW_TEXT } from "./orchestration-script-network-refusal.js";
