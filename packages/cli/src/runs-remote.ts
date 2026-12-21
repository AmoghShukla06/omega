import { constants } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { envProxyFetch, maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { captureProfileRequester, loadProfileRegistry, profileConnection, profileHome, type ProfileConnection } from "./chat/profiles.js";
import { ProfileTokenFileError, readProfileTokenFile, type ProfileTokenHome } from "./profile-token-file.js";
import { credentialOriginUrl } from "./store-environment.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import { readRunStream, type RunStreamFrame } from "./runs-stream.js";
import { maskProjectAuth, maskProjectAuthJson, projectAuthFlag, projectAuthHeaders, projectAuthHint, ProjectAuthUsageError, resolveProjectAuth } from "./runs-project-auth.js";
import { FilterError, filterServerStatus, filterUsesLatency, parseFilter, type FilterNode } from "./runs-filter.js";
import { scanFilteredRuns, type FilterPage } from "./runs-filter-remote.js";
// runs-cost imports this module too; the cycle is safe because neither module calls the other while it loads.
import { readTotals } from "./runs-cost.js";
import { RUNS_TABLE_DEFAULT_WIDTH, runsTableLines, type RunsTableRow } from "./runs-list-table.js";
import { askedByLine, missingRunMessage, noTokenReports, runAskedLines, tokenWords, UNKNOWN_USAGE_COST } from "./run-trace-words.js";
import { channelRoleLine, channelRoleListLine, isChannelListRow } from "./run-channel-role.js";

const CAP = 1048576, MAX_ROWS = 1000;
/** The longest delayed start a run may ask for: STUDIO_MAX_AFTER_SECONDS in packages/studio-protocol/src/stream-modes.ts. */
export const RUNS_MAX_AFTER_SECONDS = 3_155_760_000;
/** Studio entry ids: STUDIO_ENTRY_ID_PATTERN in packages/studio-protocol/src/manifest.ts. */
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?![\s\S])/;
/** Studio's Idempotency-Key rule (packages/studio/src/threads/idempotency.ts): 1 to 255 visible ASCII characters, minus reserved forms. */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}(?![\s\S])/;
const RESERVED_IDEMPOTENCY_KEY = /^(?:batch-[0-9a-f]{64}-(?:0|[1-9][0-9]*)(?![\s\S])|p\.v1\.)/;
/** `list --filter` and the options that only it reads. */
const FILTER_OPTIONS = ["--filter", "--ids", "--max-scan", "--concurrency", "--timeout"];
const STATUSES = ["queued", "running", "paused", "waiting", "interrupted", "succeeded", "failed", "cancelled"]; const READ_STATUSES = [...STATUSES, "refused"]; // plus `refused`, a run a refusal stopped (Studio's run status follows the workflow run's)
/** The remote verbs that act on one run by id. */
const ONE_RUN = ["get", "join", "stream", "cancel", "rerun", "steer", "pause", "resume"];
/** The longest `steer` message, as the server takes it (STUDIO_RUN_STEER_MAX_CHARS in studio-protocol). */
const STEER_MAX_CHARS = 2000;
/** `join --timeout` seconds: default and maximum. */
const JOIN_TIMEOUT_DEFAULT = 300, JOIN_TIMEOUT_MAX = 86400;
/** The longest one join request of create --wait waits: under fetch's default 300 s limit for response headers. */
const JOIN_REQUEST_MS = 240_000;
/** `stream --max-events`: default and maximum. */
const STREAM_EVENTS_DEFAULT = 10000, STREAM_EVENTS_MAX = 1_000_000;
export class UsageError extends Error {}
export class RemoteError extends Error {}
/** A refused run list (HTTP 401 or 403): the message names the status and the server's reason; `hint` says what to send next. */
export class RunListRefusal extends RemoteError {
  constructor(status: number, serverMessage: string | undefined, readonly hint: string | undefined) {
    super(`Run list refused: HTTP ${status}${serverMessage === undefined || serverMessage === "" ? "." : ` ${serverMessage}`}`);
  }
}
class RunLookupError extends RemoteError {}
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function date(value: unknown): boolean { return text(value) && Number.isFinite(Date.parse(value)); }
function nullableText(value: unknown): boolean { return value === null || typeof value === "string"; }
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function validRow(value: unknown): boolean {
  return text(field(value, "id")) && text(field(value, "workflowId")) && READ_STATUSES.includes(field(value, "status") as string)
    && date(field(value, "createdAt")) && date(field(value, "updatedAt"))
    && nullableText(field(value, "threadId")) && nullableText(field(value, "entryId"));
}
// Bound and validate untrusted server JSON before projecting it.
export function boundedJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === "string") return true; // The transport already enforces the aggregate byte cap.
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 10000 && value.every((item) => boundedJson(item, depth + 1));
  return !object(value) || Object.keys(value).every((key) => key.length <= 4096 && boundedJson(field(value, key), depth + 1));
}
function validate(answer: unknown, action: string, id: string | undefined): void {
  let valid = boundedJson(answer);
  if (action === "list") {
    const rows = field(answer, "runs"), next = field(answer, "nextOffset"), total = field(answer, "total");
    valid &&= Array.isArray(rows) && rows.length <= MAX_ROWS && rows.every(validRow)
      && count(total) && (next === null || count(next))
      // Studio's offset-zero page: total covers the rows, and the cursor is exactly the first omitted row.
      && total >= rows.length && (rows.length < total ? rows.length > 0 && next === rows.length : next === null);
  } else {
    valid &&= validRow(answer) && field(answer, "id") === id && typeof field(answer, "traceId") === "string"
      && date(field(answer, "startedAt")) && (field(answer, "endedAt") === null || date(field(answer, "endedAt")))
      && object(answer) && Object.hasOwn(answer, "output")
      && count(field(answer, "supersteps")) && Array.isArray(field(answer, "steps")) && Array.isArray(field(answer, "checkpoints"));
  }
  if (!valid) throw new RemoteError("Invalid run response.");
}
/**
 * One page of the run list read at `offset` (a `--filter` scan, which pages): the rows are valid, there are at most `limit`
 * of them, and a cursor, when there is one, moves forward. Studio's offset-zero rule on `total` does not hold for a later
 * page of a live list, so it is not asked here.
 */
function validatePage(answer: unknown, offset: number, limit: number): FilterPage {
  const rows = field(answer, "runs"), next = field(answer, "nextOffset"), total = field(answer, "total");
  if (!(boundedJson(answer) && Array.isArray(rows) && rows.length <= limit && rows.every(validRow) && count(total)
    && (next === null || (count(next) && next > offset && rows.length > 0)))) throw new RemoteError("Invalid run response.");
  return { rows: rows as Record<string, unknown>[], nextOffset: next as number | null };
}
/** A run start answers with the run's view; only its id and status are required here. */
function validateCreated(answer: unknown): void {
  if (!(boundedJson(answer) && object(answer) && text(field(answer, "id")) && (field(answer, "id") as string).length <= 4096
    && READ_STATUSES.includes(field(answer, "status") as string))) throw new RemoteError("Invalid run response.");
}
const FILTER_SCAN_DEFAULT = 1000, FILTER_SCAN_MAX = 50000;
function parseFilterOption(source: string): FilterNode {
  try { return parseFilter(source); } catch (error) {
    if (error instanceof FilterError) throw new UsageError(`Invalid --filter: ${error.message}.`);
    throw error;
  }
}
/** The most entry ids a run-create 404 names. */
const SHOWN_ENTRIES = 20;
/** `value` as one POSIX shell word for a printed command: bare when it has only plain characters, else single-quoted. */
function shellWord(value: string): string {
  return regExpTest(/^[A-Za-z0-9_.\/:@%+=,-]+(?![\s\S])/, value) ? value : `'${value.split("'").join("'\\''")}'`;
}
/**
 * The entry ids of a GET /studio/v1/entries answer (packages/studio/src/routes/entries.ts), only those shaped like an
 * entry id, and the first runnable one; undefined when the answer is not an entries list.
 */
function entryList(answer: unknown): { ids: string[]; runnable: string | undefined } | undefined {
  const list = field(answer, "entries");
  if (!Array.isArray(list) || list.length > 10000) return undefined;
  const valid = list.filter((item) => typeof field(item, "id") === "string" && regExpTest(ENTRY_ID, field(item, "id") as string));
  const runnable = valid.find((item) => field(item, "runnable") === true);
  return { ids: valid.map((item) => field(item, "id") as string), runnable: runnable === undefined ? undefined : field(runnable, "id") as string };
}
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
const TOKEN_KEYS = ["input", "output", "reasoning", "total", "reportedCalls"];
const SHOWN_TOTALS = ["runId", "status", "live", "startedAt", "endedAt", "wallMs", "agentMs", "humanWaitMs", "idleMs", "waits",
  "modelCalls", "toolCalls", "models", "tokens", "cost"];
/**
 * StudioRunTotals (packages/studio-protocol/src/run-totals.ts) for this run, without its step rows; undefined when the
 * answer is not one, so a get never fails on its totals.
 */
function validTotals(answer: unknown, id: string): Record<string, unknown> | undefined {
  if (!(boundedJson(answer) && object(answer) && SHOWN_TOTALS.every((key) => Object.hasOwn(answer, key)) && Array.isArray(field(answer, "steps")))) return undefined;
  const tokens = field(answer, "tokens"), cost = field(answer, "cost"), unpriced = field(cost, "unpriced"), usd = field(cost, "usd");
  const models = field(answer, "models");
  const valid = field(answer, "runId") === id && text(field(answer, "status")) && typeof field(answer, "live") === "boolean"
    && nullableText(field(answer, "startedAt")) && nullableText(field(answer, "endedAt"))
    && ["wallMs", "agentMs", "humanWaitMs", "idleMs"].every((key) => finite(field(answer, key)))
    && ["waits", "modelCalls", "toolCalls"].every((key) => count(field(answer, key)))
    && Array.isArray(models) && models.every((model) => typeof model === "string")
    && exactKeys(tokens, TOKEN_KEYS) && TOKEN_KEYS.every((key) => count(field(tokens, key)))
    && exactKeys(cost, ["usd", "pricedCalls", "unpriced"]) && (usd === null || finite(usd)) && count(field(cost, "pricedCalls"))
    && Array.isArray(unpriced) && unpriced.every((item) => exactKeys(item, ["model", "calls", "reason", "pricedNow"])
      && typeof field(item, "model") === "string" && count(field(item, "calls"))
      && (field(item, "reason") === "no-price" || field(item, "reason") === "no-usage") && typeof field(item, "pricedNow") === "boolean");
  return valid ? Object.fromEntries(SHOWN_TOTALS.map((key) => [key, field(answer, key)])) : undefined;
}
/** `totals: tokens 1200 (input 1000, output 150, reasoning 50)  cost $0.0123 over 3 priced calls  calls 3 model, 2 tool`. */
function totalsLine(totals: Record<string, unknown>): string {
  const tokens = field(totals, "tokens"), cost = field(totals, "cost"), usd = field(cost, "usd");
  const unpricedCalls = (field(cost, "unpriced") as unknown[]).reduce<number>((sum, item) => sum + (field(item, "calls") as number), 0);
  const calls = field(totals, "modelCalls");
  const usage = tokenWords(calls, tokens, `${field(tokens, "total")} (input ${field(tokens, "input")}, output ${field(tokens, "output")}, reasoning ${field(tokens, "reasoning")})`);
  return "totals: " + [usage,
    noTokenReports(calls, tokens) ? UNKNOWN_USAGE_COST : `cost ${usd === null ? "unpriced" : `$${usd as number} over ${field(cost, "pricedCalls")} priced calls`}${unpricedCalls > 0 ? `, ${unpricedCalls} unpriced calls` : ""}`,
    `calls ${calls} model, ${field(totals, "toolCalls")} tool`
  ].filter((part) => part !== undefined).join("  ");
}
const RECORD_STATUSES = ["queued", "running", "waiting_approval", "paused", "interrupted", "done", "failed", "stopped", "refused"];
const RECORD_STEPS = ["total", "finished", "failed", "running", "waitingApproval", "timedOut"];
const REFUSAL_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/, REASON_WORD = /^(?:[a-z][a-z0-9_]*|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)$/, AMOUNT = /^\d+(?:\.\d{1,12})?$/;
/**
 * The run's record (omega.run-record/v1, RunRecordV1 in packages/studio-protocol/src/run-record.ts) as the server sent it,
 * for the run with this id; undefined when there is none or it is not one, so the row falls back to the server status.
 */
function validRecord(value: unknown, id: unknown): Record<string, unknown> | undefined {
  const record = field(value, "runRecord");
  if (!object(record) || field(record, "schema") !== "omega.run-record/v1" || field(record, "runId") !== id || !RECORD_STATUSES.includes(field(record, "status") as string)) return undefined;
  const steps = field(record, "steps"), tokens = field(record, "tokens"), cost = field(record, "cost"), refusal = field(record, "refusal"), reason = field(record, "statusReason");
  const valid = RECORD_STEPS.every((key) => count(field(steps, key)))
    && (field(steps, "total") as number) === ["finished", "failed", "running", "waitingApproval"].reduce((sum, key) => sum + (field(steps, key) as number), 0)
    && (tokens === undefined || (count(field(tokens, "input")) && count(field(tokens, "output")) && count(field(tokens, "total"))))
    && (cost === undefined || (field(cost, "scope") === "run" && ["live_meter", "billed"].includes(field(cost, "basis") as string)
      && typeof field(cost, "amount") === "string" && regExpTest(AMOUNT, field(cost, "amount") as string) && field(cost, "currency") === "USD"))
    && (reason === undefined || (typeof reason === "string" && reason.length <= 100 && regExpTest(REASON_WORD, reason)))
    && (refusal === undefined || (typeof field(refusal, "code") === "string" && regExpTest(REFUSAL_CODE, field(refusal, "code") as string)
      && typeof field(refusal, "cause") === "string" && typeof field(refusal, "next") === "string"));
  return valid ? record : undefined;
}
/** `cost $0.0048 this run (live meter)`, `(billed)` only on a billed figure; `cost unknown` when the record has none. */
function recordCost(record: Record<string, unknown>): string {
  const cost = field(record, "cost");
  return cost === undefined ? "cost unknown" : `cost $${field(cost, "amount") as string} this run (${field(cost, "basis") === "billed" ? "billed" : "live meter"})`;
}
/** A list row's figures from the record: `steps 3  tokens 1900  cost $0.0048 this run (live meter)`. */
function recordFigures(record: Record<string, unknown>): string {
  const tokens = field(record, "tokens");
  return `steps ${field(field(record, "steps"), "total") as number}  tokens ${tokens === undefined ? "unknown" : field(tokens, "total") as number}  ${recordCost(record)}`;
}
/** `record: done  steps 3 (3 finished)  tokens 1900 (input 1600, output 300)  cost $0.0048 this run (live meter)`, and a refusal line. */
function recordLines(record: Record<string, unknown>): string[] {
  const steps = field(record, "steps"), tokens = field(record, "tokens"), refusal = field(record, "refusal"), reason = field(record, "statusReason");
  const parts = ([["finished", "finished"], ["failed", "failed"], ["timedOut", "timed out"], ["running", "running"], ["waitingApproval", "waiting approval"]] as const)
    .filter(([key]) => (field(steps, key) as number) > 0).map(([key, label]) => `${field(steps, key) as number} ${label}`);
  const status = `${field(record, "status") as string}${reason === undefined ? "" : ` (${reason as string})`}`;
  const tokenText = tokens === undefined ? "tokens unknown" : `tokens ${field(tokens, "total") as number} (input ${field(tokens, "input") as number}, output ${field(tokens, "output") as number})`;
  return [`record: ${status}  steps ${field(steps, "total") as number}${parts.length === 0 ? "" : ` (${parts.join(", ")})`}  ${tokenText}  ${recordCost(record)}`,
    ...(refusal === undefined ? [] : [`refusal: ${field(refusal, "code") as string}: ${field(refusal, "cause") as string} Next: ${field(refusal, "next") as string}`])];
}
// Keep shared durable-summary names, without inventing agent/session ids for workflow runs.
function summary(value: unknown): Record<string, unknown> {
  const keys = ["id", "status", "agentId", "sessionId", "traceId", "runtimeRunId", "runtimeTraceId", "createdAt", "updatedAt", "startedAt", "endedAt", "error", "output", "checkpoints", "metadata", "workflowId", "threadId", "entryId"];
  const policy = field(value, "policy");
  // Why Studio cancelled the run itself, as its policy view reports it; passed through as the server sent it.
  const cancellation = ["cancellationReason", "cancellationMessage"].filter((key) => object(policy) && Object.hasOwn(policy, key));
  const record = validRecord(value, field(value, "id"));
  return Object.fromEntries([...keys.filter((key) => object(value) && Object.hasOwn(value, key)).map((key) => [key, field(value, key)]),
    ...cancellation.map((key) => [key, field(policy, key)]), ...(record === undefined ? [] : [["runRecord", record]])]);
}
function detailSummary(value: unknown): Record<string, unknown> {
  const details = ["askCalls", "pendingAsks", "askedBy"].filter((key) => object(value) && Object.hasOwn(value, key));
  const steps = field(value, "steps"), agentRuns = new Map<string, { nodeId: string; runId: string }>();
  if (Array.isArray(steps)) for (const step of steps) {
    const nodeId = field(step, "nodeId"), runId = field(step, "runtimeRunId");
    if (text(nodeId) && text(runId) && runId !== field(value, "id")) agentRuns.set(runId, { nodeId, runId });
  }
  return { ...summary(value), ...Object.fromEntries(details.map((key) => [key, field(value, key)])),
    ...(agentRuns.size === 0 ? {} : { agentRuns: [...agentRuns.values()] }) };
}

const EXPORT_COLUMNS = ["source", "id", "status", "agent_id", "agent_name", "model", "session_id", "trace_id",
  "created_at", "updated_at", "started_at", "ended_at", "error", "input", "output", "metadata"] as const;
function exportCsvField(value: unknown): string {
  const text = value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value);
  const guarded = regExpTest(/^(?:\s*[=+\-@]|[\t\r])/, text) ? `'${text}` : text;
  return regExpTest(/[",\r\n]/, guarded) ? `"${regExpReplace(guarded, /"/g, "\"\"")}"` : guarded;
}
function exportCsvRow(row: unknown): string {
  const metadata = field(row, "metadata"), agentId = field(row, "agentId"), agentName = field(row, "agentName");
  return ["run", field(row, "id"), field(row, "status"), agentId, agentName, field(row, "model") ?? field(metadata, "model"),
    field(row, "sessionId"), field(row, "traceId"), field(row, "createdAt"), field(row, "updatedAt"), field(row, "startedAt"),
    field(row, "endedAt"), field(row, "error"), field(row, "input"), field(row, "output"), metadata].map(exportCsvField).join(",");
}
function exportTime(value: string, flag: string): number {
  if (!regExpTest(/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/, value)) {
    throw new UsageError(`${flag} needs an ISO date or timestamp with timezone.`);
  }
  const day = splitDate(value), time = Date.parse(value);
  if (!Number.isFinite(time) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new UsageError(`${flag} needs a valid calendar date.`);
  }
  return time;
}
function splitDate(value: string): Date { return new Date(`${value.slice(0, 10)}T00:00:00.000Z`); }
function matchesRemoteExport(row: unknown, since: number | undefined, until: number | undefined, agent: string | undefined,
  model: string | undefined, failedOnly: boolean): boolean {
  const started = field(row, "startedAt"), created = field(row, "createdAt");
  const time = Date.parse(typeof started === "string" && started ? started : typeof created === "string" ? created : "");
  return (since === undefined || time >= since) && (until === undefined || time < until)
    && (agent === undefined || field(row, "agentId") === agent || field(row, "agentName") === agent)
    && (model === undefined || field(row, "model") === model || field(field(row, "metadata"), "model") === model)
    && (!failedOnly || (typeof field(row, "error") === "string" && (field(row, "error") as string).length > 0));
}
/** StudioRunCancellationReason in packages/studio-protocol/src/stream-modes.ts. */
const CANCELLATION_REASONS = ["interrupted", "studio_restart_before_start", "studio_restart_queued"];
/** `cancelled: <reason> — <message>` for a cancelled run with a known reason; an unknown reason shows nothing. */
function cancellationLine(run: unknown): string | undefined {
  const policy = field(run, "policy"), reason = field(policy, "cancellationReason"), message = field(policy, "cancellationMessage");
  if (field(run, "status") !== "cancelled" || typeof reason !== "string" || !CANCELLATION_REASONS.includes(reason)) return undefined;
  return `cancelled: ${reason}${text(message) ? ` — ${message}` : ""}`;
}
/** Maximum per-run view reads in flight when enriching shown channel rows in `omega runs list`. */
const CHANNEL_VIEW_CONCURRENCY = 6;
/**
 * Reads each shown channel run's view (`GET /studio/v1/runs/{id}`), at most 6 in flight, to build its indented
 * `Channel:` line. Studio list rows carry `startedBy.channel` without `metadata`; a failed read omits words for that row.
 */
async function readChannelRoleLines(
  rows: readonly unknown[],
  readView: (id: string) => Promise<unknown>,
  signal?: AbortSignal
): Promise<(string | undefined)[]> {
  const lines: (string | undefined)[] = Array.from({ length: rows.length }, () => undefined);
  const targets: Array<{ readonly index: number; readonly id: string }> = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!isChannelListRow(row)) continue;
    const id = field(row, "id");
    if (typeof id === "string" && id.length > 0 && id.length <= 4096 && id !== "." && id !== ".." && !id.includes("/")) {
      targets.push({ index, id });
    }
  }
  if (targets.length === 0) return lines;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (signal?.aborted !== true) {
      const slot = cursor;
      if (slot >= targets.length) return;
      cursor += 1;
      const target = targets[slot]!;
      try {
        const view = await readView(target.id);
        if (boundedJson(view) && field(view, "id") === target.id) lines[target.index] = channelRoleListLine(view);
      } catch {
        // A failed view read prints no channel words for that row and lets the list succeed.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHANNEL_VIEW_CONCURRENCY, targets.length) }, () => worker()));
  return lines;
}
/** Every spelling of the bearer with any mix of literal and %XX (either hex case) characters. */
/** `text` with every copy of the bearer `token` (any spelling) as [redacted]; a cut taken after this splits no copy. */
function redactBearer(text: string, token: string): string {
  if (token === "") return text;
  return regExpReplace(maskKnownSecretSpellings(text, secretValueSpellings([token])), new RegExp(bearerSource(token), "g"), "[redacted]");
}

export function bearerSource(token: string): string {
  const hexDigit = (digit: string) => digit >= "A" && digit <= "F" ? `[${digit}${digit.toLowerCase()}]` : digit;
  return [...token].map((ch) => {
    const hex = ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
    const literal = (ch >= "0" && ch <= "9") || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") ? ch : `\\x${hex}`;
    return `(?:${literal}|%${hexDigit(hex[0]!)}${hexDigit(hex[1]!)})`;
  }).join("");
}
/** The server URL exactly as written: no authority the WHATWG parser would repair, then HTTPS or loopback HTTP. */
export function serverUrl(raw: string): URL {
  const refuse = () => new UsageError("Server must be an unambiguous HTTPS URL (HTTP only on loopback), without credentials, query or fragment.");
  let url: URL;
  try { url = credentialOriginUrl(raw, true); } catch { throw refuse(); }
  const authority = raw.slice(raw.indexOf("://") + 3).split("/")[0]!;
  if (authority.toLowerCase() !== url.host.toLowerCase()) throw refuse();
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw refuse();
  return url;
}
export function jsonLine(value: unknown, token: string, redact: (s: string) => string): string {
  // JSON.parse may have rounded a numeric bearer or changed its spelling to exponent notation.
  const numeric = regExpTest(/^\d+(?![\s\S])/, token) ? Number(token) : undefined;
  function redactValue(item: unknown): unknown {
    if (typeof item === "string") return redact(item);
    if (typeof item === "number" && (item === numeric || String(item).includes(token))) return "[redacted]";
    if (Array.isArray(item)) return item.map(redactValue);
    if (!object(item)) return item;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(item)) {
      const safeKey = redact(key);
      if (Object.hasOwn(result, safeKey)) throw new RemoteError("Run response keys collide after redaction.");
      result[safeKey] = redactValue(field(item, key));
    }
    return result;
  }
  return `${regExpReplace(JSON.stringify(redactValue(value)), /[\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}
/**
 * A refused HTTP status; `status` lets a command name a missing resource (404) in its own words. `code` is the server's
 * error code (`{"error": {"code"}}`), read only when the request asked for it on a 4xx, or on a 503 that names a stopped deployment
 * (`deployment_stopped`), and only when it is a plain snake_case word.
 */
export class RemoteStatusError extends RemoteError {
  /**
   * The server's own `{"error": {"message"}}` text, kept only when the request asked for the error body (`errorCode` or
   * `errorMessage`) on a 4xx, or on a 503 that names a stopped deployment (`deployment_stopped`). `decision` is its `details.decision`, the policy decision that refused it (such as `runs:read`); `refusal` its `details.refusal` (an approvals refusal: code, cause, next).
   * `workflowRunId` is the workflow run a 404 for an internal agent run names, kept only when the request asked for the run hint.
   */
  constructor(message: string, readonly status: number, readonly code?: string, readonly serverMessage?: string, readonly decision?: string, readonly refusal?: RemoteRefusal,
    readonly workflowRunId?: string) { super(message); }
}
/** The most of an error body read to find its code. */
const ERROR_BODY_CAP = 65536;
async function errorBody(response: Response): Promise<{ code: string | undefined; message: string | undefined; decision?: string | undefined; refusal?: RemoteRefusal | undefined; workflowRunId: string | undefined }> {
  const none = { code: undefined, message: undefined, workflowRunId: undefined };
  const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
  if (!reader) return none;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > ERROR_BODY_CAP) { await reader.cancel(); return none; }
      chunks.push(value);
    }
  } catch { return none; } finally { reader.releaseLock(); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; } catch { return none; }
  const error = field(body, "error"), code = field(error, "code"), message = field(error, "message"), decision = field(field(error, "details"), "decision"), refusal = field(field(error, "details"), "refusal");
  const id = field(field(error, "details"), "workflowRunId");
  const workflowRunId = typeof id === "string" && regExpTest(/^workflow_run_[A-Za-z0-9_-]{1,128}(?![\s\S])/, id) ? id : undefined;
  return { workflowRunId, code: typeof code === "string" && regExpTest(/^[a-z][a-z0-9_]{0,63}(?![\s\S])/, code) ? code : undefined,
    message: typeof message === "string" && message.length > 0 && message.length <= 2000 ? message : undefined,
    // A policy decision is a resource and an action, such as runs:read; anything else is not shown.
    decision: typeof decision === "string" && regExpTest(/^[a-z][a-z0-9_]{0,31}:[a-z][a-z0-9_]{0,31}(?![\s\S])/, decision) ? decision : undefined, refusal: remoteRefusal(refusal) };
}
/**
 * One GET, or with `body` one POST asking for a background answer (`prefer: respond-async`, 202). `noun` names the
 * resource in diagnostics ("Run" by default). Options are named so a resource noun can never be sent as a POST body.
 * `respondAsync: false` sends a POST that is a plain read: no `prefer` header, and only 200 is accepted.
 * `method: "PUT"` (with `body`) or `"DELETE"` (without) sends that method instead: no `prefer` header, only 200 accepted.
 */
export async function request(url: URL, token: string, options: {
  readonly body?: string; readonly noun?: string; readonly respondAsync?: boolean; readonly idempotencyKey?: string; readonly errorCode?: boolean;
  /** Also keep the server's error message on a 4xx (as RemoteStatusError.serverMessage), whole: the caller redacts it, then cuts it for display. Implies `errorCode`. (A 503 naming a stopped deployment keeps it without asking.) */
  readonly errorMessage?: boolean;
  /** On a 404, read the enclosing workflow ID if this is an internal agent run. */
  readonly errorRunHint?: boolean;
  readonly method?: "PUT" | "DELETE" | "PATCH";
  /** One more status (such as 201) a POST, PUT or PATCH may answer with besides 200; `onStatus` is told the accepted status before the body is read. */
  readonly acceptStatus?: number; readonly onStatus?: (status: number) => void;
  /** Defaults to 30 s; `signal` ends the request early as well. */
  readonly timeoutMs?: number; readonly signal?: AbortSignal;
  /** The most bytes of the answer read, a whole number of MiB; defaults to 1 MiB. */
  readonly maxBytes?: number
} = {}): Promise<unknown> {
  const { body, noun = "Run", idempotencyKey } = options;
  const method = Object.hasOwn(options, "method") ? options.method : undefined, onStatus = Object.hasOwn(options, "onStatus") ? options.onStatus : undefined;
  const cap = Object.hasOwn(options, "maxBytes") && options.maxBytes !== undefined ? options.maxBytes : CAP;
  const respondAsync = method === undefined && body !== undefined && options.respondAsync !== false;
  const response = await envProxyFetch(url, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...projectAuthHeaders(),
      ...(body === undefined ? {} : { "content-type": "application/json", ...(respondAsync ? { prefer: "respond-async" } : {}) }),
      ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }) },
    ...(body === undefined ? {} : { body }),
    redirect: "manual",
    signal: options.signal === undefined ? AbortSignal.timeout(options.timeoutMs ?? 30000)
      : AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 30000), options.signal])
  });
  if (!(response.status === 200 || (respondAsync && response.status === 202) || (options.acceptStatus !== undefined && response.status === options.acceptStatus))) {
    const asked = ((options.errorCode === true || options.errorMessage === true) && response.status >= 400 && response.status < 500)
      || (options.errorRunHint === true && response.status === 404);
    // A 503 body is read (bounded, masked) only to name a stopped deployment; its fields reach the error only for that code, so every
    // other 503 keeps the fields it had (none unless a 4xx asked).
    const none = { code: undefined, message: undefined, decision: undefined, refusal: undefined, workflowRunId: undefined };
    const read = asked || response.status === 503 ? await errorBody(response) : none;
    const stopped = response.status === 503 && read.code === "deployment_stopped";
    const { code, message, decision, refusal, workflowRunId } = asked || stopped ? read : none;
    if (read.code === undefined && read.message === undefined) await response.body?.cancel().catch(() => undefined);
    const action = respondAsync ? `${noun} create failed` : `${noun} request failed`;
    throw new RemoteStatusError(response.status >= 300 && response.status < 400 ? `${noun} redirects are refused.`
      : stopped
        // The CLI cannot tell which kind of deployment answered, so both ways back are named (a local one by its CLI line, as status prints it).
        ? `${action}: this deployment is stopped and starts no new runs (deployment_stopped). Start it again, then retry: for a local deployment, omega deploy start --local-docker --name <name>; for any other, resume it in Studio or with POST /deployment/resume.`
      : body === undefined && method === undefined ? `${noun} request failed.`
      : `${action}: the server answered HTTP ${response.status}.`, response.status, code,
    message === undefined ? undefined : options.errorMessage === true ? cutForDisplay(redactBearer(maskProjectAuth(message), token), 500) : maskProjectAuth(message), decision, refusal,
      options.errorRunHint === true ? workflowRunId : undefined);
  }
  onStatus?.(response.status);
  if (response.status === 204) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
  if (reader) try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > cap) { await reader.cancel(); throw new RemoteError(`Server response exceeds ${cap / CAP} MiB.`); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  // The project credential is masked where the answer enters the CLI, before any line is cut or serialized.
  return maskProjectAuthJson(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
}

/** Read a run by the supplied ID, or retry once against the server's explicitly identified workflow. */
export async function readStudioRunWithAlias<T>(requested: string, read: (id: string) => Promise<T>): Promise<{ id: string; value: T }> {
  let id = requested;
  try { return { id, value: await read(id) }; }
  catch (error) {
    if (!(error instanceof RemoteStatusError) || ownField(error, "status") !== 404) throw error;
    const workflowRunId = ownField(error, "workflowRunId");
    if (requested.startsWith("run_") && ownField(error, "code") === "not_found" && workflowRunId !== undefined) id = workflowRunId;
    else throw new RunLookupError(missingRunMessage(requested));
  }
  try { return { id, value: await read(id) }; }
  catch (error) {
    if (error instanceof RemoteStatusError && ownField(error, "status") === 404) throw new RunLookupError(missingRunMessage(requested, id));
    throw error;
  }
}

interface CreateRequest { entry: string; input: unknown; inputFile: string | undefined; afterSeconds: number | undefined; thread: string | undefined; idempotencyKey: string | undefined }
function parseJsonInput(source: string, flag: string): unknown {
  try { return JSON.parse(source) as unknown; } catch { throw new UsageError(`${flag} must hold JSON, such as '{"name": "Ada"}'.`); }
}
export function checkIdempotencyKey(idempotencyKey: string | undefined): void {
  requireValue(idempotencyKey === undefined || (regExpTest(IDEMPOTENCY_KEY, idempotencyKey) && !regExpTest(RESERVED_IDEMPOTENCY_KEY, idempotencyKey)),
    "--idempotency-key must be 1 to 255 visible ASCII characters, not starting with p.v1. or shaped like batch-<sha256>-<n>.");
}
/** A base-10 integer option from 1 to `max`, or `fallback` when absent. */
function boundedInteger(value: string | undefined, flag: string, max: number, fallback: number): number {
  requireValue(value === undefined || (regExpTest(/^\d{1,7}(?![\s\S])/, value) && Number(value) >= 1 && Number(value) <= max),
    `${flag} must be a base-10 integer from 1 to ${max}.`);
  return value === undefined ? fallback : Number(value);
}
/** The run start body's fields (studio-protocol thread.ts and run.ts): `entry`, `input` (JSON null when omitted) and `afterSeconds`. */
function createRequest(options: ReadonlyMap<string, string>): CreateRequest {
  const entry = options.get("--entry"), inputText = options.get("--input"), inputFile = options.get("--input-file");
  const delay = options.get("--after-seconds"), thread = options.get("--thread"), idempotencyKey = options.get("--idempotency-key");
  requireValue(entry !== undefined, "omega runs create needs --entry <id>.");
  requireValue(regExpTest(ENTRY_ID, entry), "--entry must be an entry id: a letter or digit, then up to 63 letters, digits, '_', '.' or '-'.");
  requireValue(inputText === undefined || inputFile === undefined, "Choose one: --input or --input-file.");
  requireValue(delay === undefined || (regExpTest(/^\d{1,10}(?![\s\S])/, delay) && Number(delay) <= RUNS_MAX_AFTER_SECONDS),
    `--after-seconds must be a base-10 integer from 0 to ${RUNS_MAX_AFTER_SECONDS}.`);
  requireValue(thread === undefined || (thread.length <= 4096 && thread !== "." && thread !== ".."), "Invalid --thread id.");
  if (thread !== undefined) try { encodeURIComponent(thread); } catch { throw new UsageError("Invalid --thread id."); }
  checkIdempotencyKey(idempotencyKey);
  return { entry, input: inputText === undefined ? null : createInput(inputText), inputFile,
    afterSeconds: delay === undefined ? undefined : Number(delay), thread, idempotencyKey };
}
async function readInputFile(path: string): Promise<unknown> { return readJsonInputFile(path, "--input-file"); }
/**
 * Like deploy-cron's --input-file: a regular file of at most 1 MiB, checked before and after a nonblocking open, read at
 * most CAP+1 bytes, and parsed as JSON. `flag` names the option in the refusal, which never echoes the path or contents.
 */
export async function readJsonInputFile(path: string, flag: string): Promise<unknown> {
  return parseJsonInput(await readTextInputFile(path, flag), flag);
}
/** The same bounded read as `readJsonInputFile`, returning the file's text without parsing it. */
export async function readTextInputFile(path: string, flag: string): Promise<string> {
  const refusal = () => new UsageError(`Could not read ${flag}: use a readable regular file of at most 1 MiB.`);
  let source: string;
  try {
    const before = await stat(path);
    if (!before.isFile() || before.size > CAP) throw refusal();
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > CAP) throw refusal();
      const buffer = Buffer.alloc(CAP + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > CAP) throw refusal();
      source = buffer.toString("utf8", 0, length);
    } finally { await handle.close(); }
  } catch { throw refusal(); } // Never echo paths, OS errors, or file contents.
  return source;
}

export function hasRunConnectionFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--server" || arg.startsWith("--server=") || arg === "--token-file" || arg.startsWith("--token-file="));
}

export type PairSource = "flags" | "environment" | "profile";
export interface ConnectionTier { source: PairSource; server: string | undefined; file: string | undefined }

/** Precedence selects inputs, not permission to borrow another destination's credential. */
export function selectPair(tiers: readonly ConnectionTier[], mutating = false, what = "a run"): { raw: string; tokenFile: string; source: PairSource } {
  const destination = tiers.find((tier) => tier.server !== undefined);
  const credential = tiers.find((tier) => tier.file !== undefined);
  requireValue(destination?.server && credential?.file, mutating
    ? "Supply a complete pair: --server and --token-file, or OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE; a profile is never used to change " + what + "."
    : "Supply a complete pair: --server and --token-file, OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, or profile studioServer and tokenFile.");
  requireValue(destination.source === credential.source, `Cannot pair a server from ${destination.source} with a token file from ${credential.source}.`);
  // The project credential follows the same source (the omega runs commands only).
  try { resolveProjectAuth(destination.source); } catch (error) { throw error instanceof ProjectAuthUsageError ? new UsageError(error.message) : error; }
  return { raw: destination.server, tokenFile: credential.file, source: destination.source };
}

/** The active profile's connection (none when it cannot be read) and, when `needHomes`, the profile homes its token file may live in. */
export function activeProfileConnection(needHomes: boolean): { connection: ProfileConnection | undefined; profileHomes: ProfileTokenHome[] } {
  let connection: ProfileConnection | undefined;
  let profileHomes: ProfileTokenHome[] = [];
  const snapshot = { ...process.env }, requester = captureProfileRequester(snapshot);
  // An unknown active profile cannot break an explicit connection.
  try { connection = profileConnection(snapshot, requester.name, requester); } catch { connection = undefined; }
  if (needHomes && connection !== undefined && Object.hasOwn(connection, "tokenFile")) {
    const names = new Set(["default", requester.name]);
    for (const record of loadProfileRegistry(snapshot).profiles) {
      const name = Object.hasOwn(record, "name") ? ownField(record, "name") : undefined;
      if (typeof name === "string") names.add(name.toLowerCase());
    }
    profileHomes = [...names].map((name) => ({ home: profileHome(snapshot, name), active: name === requester.name, isDefault: name === "default" }));
  }
  return { connection, profileHomes };
}

export interface RunsRemoteSettings {
  /** Ends a join or a stream early (Ctrl-C): the command then exits 130 and prints nothing more. */
  readonly signal?: AbortSignal;
  /** Resolves when stdout can take more: a stream reads its next event only then. */
  readonly drain?: () => Promise<void>;
  /** The width list rows are cut to (runs-list-table.ts); 80 when not given. */
  readonly columns?: number;
}

function streamData(data: string): unknown {
  try { const parsed = JSON.parse(data) as unknown; return boundedJson(parsed) ? parsed : data; } catch { return data; }
}

/**
 * Undefined means no remote connection: the existing local command runs entirely unchanged. A mutating verb (cancel,
 * rerun) reads only an explicit flag pair or the OMEGA_RUNS_SERVER environment pair, never the active profile; a cancel
 * with neither (or with an explicit --run-store under the environment pair) is the local one.
 */
export async function runsRemoteCommand(args: readonly string[], stdout: (text: string) => void, stderr: (text: string) => void = stdout,
  settings: RunsRemoteSettings = {}): Promise<number | undefined> {
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  /** Check the whole final output, never splicing into it: a residual bearer or an oversize result writes nothing. */
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Run output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Run output exceeds 1 MiB; nothing was written.");
    stdout(out);
  };
  const human = (s: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const { signal } = settings;
  try {
    const action = args[0];
    const mutating = action === "cancel" || action === "rerun" || action === "steer" || action === "pause" || action === "resume";
    const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    // A declared higher tier (any flag, or an environment server) is complete or refused; it never reads the registry.
    const flagged = hasRunConnectionFlag(args);
    const runStore = args.some((arg) => arg === "--run-store" || arg.startsWith("--run-store="));
    // A cancel names a remote run only explicitly; an ambient environment pair yields to an explicit local store.
    // --reason is local-only, so a cancel with it and no flags is the local one too.
    const reason = args.some((arg) => arg === "--reason" || arg.startsWith("--reason="));
    if (action === "cancel" && !flagged && (!envServer || !envFile || runStore || reason)) return undefined;
    // pause and resume go to a server only with an explicit flag pair: an environment pair or a profile keeps them local.
    if ((action === "pause" || action === "resume") && !flagged) return undefined;
    let connection: ProfileConnection | undefined;
    let profileHomes: ProfileTokenHome[] = [];
    if (!flagged && envServer === undefined && !mutating) {
      ({ connection, profileHomes } = activeProfileConnection(envFile === undefined));
    }
    const profileServer = connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined;
    if (!flagged && envServer === undefined && profileServer === undefined) return undefined;
    requireValue(!runStore, "--run-store cannot be combined with a server connection.");
    requireValue(action === "list" || action === "export" || action === "create" || ONE_RUN.includes(action ?? ""),
      "Remote runs support list, export, get, create, join, stream, cancel, pause, resume and rerun.");
    const allowed = ["--server", "--token-file", "--json", ...(action === "list" ? ["--status", "--limit", ...(args.includes("--filter") ? FILTER_OPTIONS : [])] : [])
      , ...(action === "export" ? ["--status", "--since", "--until", "--agent", "--model", "--error", "--limit", "--offset", "--out", "--format"] : [])
      , ...(action === "create" ? ["--entry", "--input", "--input-file", "--after-seconds", "--thread", "--idempotency-key", "--wait", "--timeout"] : [])
      , ...(action === "rerun" ? ["--idempotency-key"] : []), ...(action === "join" ? ["--timeout"] : []), ...(action === "stream" ? ["--max-events"] : [])
      , ...(action === "cancel" || action === "pause" || action === "resume" ? ["--reason"] : [])];
    const options = new Map<string, string>(), positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireValue(allowed.includes(arg) && !options.has(arg), "Unknown or repeated remote option.");
      const value = arg === "--json" || arg === "--ids" || arg === "--error" || (action === "create" && arg === "--wait") ? "true" : args[++i];
      requireValue(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
      options.set(arg, value);
    }
    const oneRun = ONE_RUN.includes(action!);
    requireValue(positional.length === (action === "steer" ? 2 : oneRun ? 1 : 0), action === "steer" ? "Usage: omega runs steer <runId> \"<message>\" --server <url> --token-file <path>" : action === "create" && !isJsonText(options.get("--input")) ? createInputNotJson() : "Wrong number of remote run arguments.");
    const id = Object.hasOwn(positional, 0) ? positional[0] : undefined;
    requireValue(!oneRun || (text(id) && id.length <= 4096 && id !== "." && id !== ".."), "Invalid run id.");
    const steerMessage = action === "steer" ? positional[1]!.trim() : undefined;
    requireValue(steerMessage === undefined || (steerMessage.length >= 1 && steerMessage.length <= STEER_MAX_CHARS), `A steer message is 1 to ${STEER_MAX_CHARS} characters.`);
    const status = options.get("--status"), limit = options.get("--limit");
    requireValue(status === undefined || READ_STATUSES.includes(status) || status === "waiting_for_input", "Invalid --status for Studio runs.");
    requireValue(limit === undefined || (regExpTest(/^\d+(?![\s\S])/, limit) && Number.isSafeInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= MAX_ROWS), "--limit must be an integer from 1 to 1000.");
    if (action === "export") {
      requireValue(!options.has("--json"), "--json is not valid for export; use --format jsonl or --format csv.");
      requireValue(options.get("--format") === undefined || options.get("--format") === "jsonl" || options.get("--format") === "csv", "--format must be jsonl or csv.");
      requireValue(options.get("--out") === undefined || options.get("--out")!.length > 0, "--out needs a <file>.");
      requireValue(options.get("--since") === undefined || options.get("--until") === undefined || Date.parse(options.get("--since")!) <= Date.parse(options.get("--until")!), "--since must not be after --until.");
    }
    // Every option is checked here, before any token or input file is read and before any request.
    const filterText = options.get("--filter");
    requireValue(!(options.has("--ids") && options.has("--json")), "Choose one: --json or --ids.");
    const filter = filterText === undefined ? undefined : parseFilterOption(filterText);
    const maxScan = boundedInteger(options.get("--max-scan"), "--max-scan", FILTER_SCAN_MAX, FILTER_SCAN_DEFAULT);
    const concurrency = boundedInteger(options.get("--concurrency"), "--concurrency", 16, 4);
    const listTimeout = action === "list" ? boundedInteger(options.get("--timeout"), "--timeout", 3600, 30) : 30;
    const create = action === "create" ? createRequest(options) : undefined;
    // create --wait: the run is joined after it starts, for up to --timeout seconds, and its answer printed as plain text.
    const wait = action === "create" && options.has("--wait");
    requireValue(action !== "create" || wait || !options.has("--timeout"), "--timeout goes with --wait: omega runs create --wait --timeout <s>.");
    const rerunKey = action === "rerun" ? options.get("--idempotency-key") : undefined;
    const controlReason = options.get("--reason"), reasonProblem = runControlReasonProblem(controlReason);
    requireValue(reasonProblem === undefined, `--reason: ${reasonProblem ?? ""}.`);
    checkIdempotencyKey(rerunKey);
    const timeout = boundedInteger(options.get("--timeout"), "--timeout", JOIN_TIMEOUT_MAX, JOIN_TIMEOUT_DEFAULT);
    const maxEvents = boundedInteger(options.get("--max-events"), "--max-events", STREAM_EVENTS_MAX, STREAM_EVENTS_DEFAULT);
    const flagTier: ConnectionTier = { source: "flags", server: options.get("--server"), file: options.get("--token-file") };
    const envTier: ConnectionTier = { source: "environment", server: envServer, file: envFile };
    const { raw, tokenFile, source } = selectPair(flagged ? [flagTier] : envServer !== undefined ? [envTier] : [envTier,
      { source: "profile", server: profileServer, file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined },
    ], mutating);
    const url = serverUrl(raw);
    let token: string;
    try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
      throw error;
    }
    requireValue(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    let path = regExpReplace(url.pathname, /\/+$/, "");
    if (path.endsWith("/studio/v1")) path = path.slice(0, -"/studio/v1".length);
    const runPath = id === undefined ? "" : `${path}/studio/v1/runs/${encodeURIComponent(id)}`;
    const json = options.has("--json");
    /** The connection flags a printed command repeats: only flags typed on this command; an environment or profile pair is ambient. */
    const connectionFlags = source === "flags" ? ` --server ${shellWord(raw)} --token-file ${shellWord(tokenFile)}${projectAuthFlag(shellWord)}` : "";
    const entriesUrl = new URL(url.href); entriesUrl.search = ""; entriesUrl.pathname = `${path}/studio/v1/entries`;
    /** One GET /studio/v1/entries for a message; undefined when it cannot be read. */
    const readEntries = async (timeoutMs: number): Promise<{ ids: string[]; runnable: string | undefined } | undefined> => {
      try { return entryList(await request(entriesUrl, token, { noun: "Entries", timeoutMs })); } catch { return undefined; }
    };
    /** A 404 or 409 from a one-run verb, in its own words. */
    const named = async <T>(work: () => Promise<T>, conflict: string): Promise<T> => {
      try { return await work(); } catch (error) {
        // An environment pair makes cancel remote; a local run's id is then unknown to the server, so say how to reach it.
        if (error instanceof RemoteStatusError && error.status === 404) {
          throw new RemoteError(`No run ${id} on the server.${action === "cancel" && !flagged ? " For a run in a local store, pass --run-store <path>." : ""}`);
        }
        if (error instanceof RemoteStatusError && error.status === 409) throw new RemoteError(conflict);
        throw error;
      }
    };
    /**
     * create --wait: GET /studio/v1/runs/<id>/join until the run stops or --timeout seconds pass. Each request waits at most
     * JOIN_REQUEST_MS (under fetch's 300 s limit for response headers) and the next one picks up the wait. A run that succeeded prints
     * its answer and nothing else (a string as its text, any other output as JSON), so the line reads as the agent's reply; --json
     * prints { store, run } as join does. Any other end (a stop without an answer, the timeout, Ctrl-C, a failed request) names the
     * run on stderr with the command that reads it: the run is started and goes on on the server.
     */
    const waitForAnswer = async (runId: string): Promise<number> => {
      const joinUrl = new URL(url.href); joinUrl.search = ""; joinUrl.pathname = `${path}/studio/v1/runs/${encodeURIComponent(runId)}/join`;
      const check = `omega runs get ${shellWord(runId)}${connectionFlags}`;
      const started = (why: string): number => { stderr(`${human(`Run ${runId} started; ${why}. It goes on on the server; read it with: ${check}`, 4000)}\n`); return 1; };
      const deadline = Date.now() + timeout * 1000;
      let answer: unknown;
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) return started(`it did not stop within ${timeout} s`);
        try { answer = await request(joinUrl, token, { timeoutMs: Math.min(left, JOIN_REQUEST_MS), ...(signal === undefined ? {} : { signal }) }); break; }
        catch (error) {
          if (signal?.aborted === true) { started("waiting for it was stopped"); return 130; }
          if (error instanceof Error && error.name === "TimeoutError") continue;
          return started(`waiting for its answer failed (${error instanceof RemoteError ? error.message : "the join request failed or returned invalid JSON"})`);
        }
      }
      try { validate(answer, "get", runId); } catch (error) { return started(`its join answer could not be read (${error instanceof Error ? error.message : "invalid"})`); }
      const runStatus = field(answer, "status"), output = field(answer, "output");
      const error = runStatus === "failed" ? runFailureOf(answer) : undefined;
      if (json) {
        emit(jsonLine({ store: raw, run: summary(answer), ...(error === undefined ? {} : { error }) }, token, redact));
        return runStatus === "succeeded" ? 0 : 1;
      }
      if (runStatus === "succeeded") {
        const text = output === null || output === undefined ? "" : typeof output === "string" ? output : JSON.stringify(output);
        // Masked whole, then each line made printable: the answer keeps its own line breaks.
        emit(`${maskForDisplay(redact(text)).split(/\r?\n/).map(printable).join("\n")}\n`);
        return 0;
      }
      const reason = cancellationLine(answer);
      let out = `${human(`${runId}  ${runStatus}`)}\n`;
      if (reason !== undefined) out += `${human(reason)}\n`;
      if (error !== undefined) out += `${human(`error: ${error}`)}\n`;
      if (runStatus === "waiting" || runStatus === "waiting_for_input" || runStatus === "paused") {
        out += `${human(`The run is waiting for a person (such as an approval) and has no answer to print. Read it with: ${check}`, 4000)}\n`;
      } else out += `${human(`Read it with: ${check}`, 4000)}\n`;
      stderr(out);
      return 1;
    };
    if (action === "export") {
      const since = options.get("--since") === undefined ? undefined : exportTime(options.get("--since")!, "--since");
      const until = options.get("--until") === undefined ? undefined : exportTime(options.get("--until")!, "--until");
      requireValue(since === undefined || until === undefined || since <= until, "--since must not be after --until.");
      const offsetText = options.get("--offset"), offset = offsetText === undefined ? 0 : Number(offsetText);
      requireValue(offsetText === undefined || (regExpTest(/^\d+$/, offsetText) && Number.isSafeInteger(offset) && offset >= 0), "--offset must be a non-negative integer.");
      const format = options.get("--format") ?? "jsonl", outputLimit = limit === undefined ? undefined : Number(limit);
      const destination = options.get("--out");
      const handle = destination === undefined ? undefined : await open(destination, "wx");
      try {
        const write = async (chunk: string): Promise<void> => {
          if (bearer !== undefined && regExpTest(bearer, chunk)) throw new RemoteError("Run export withheld: it would contain the bearer token.");
          const safe = redact(chunk);
          if (Buffer.byteLength(safe, "utf8") > CAP) throw new RemoteError("Run export row exceeds 1 MiB; nothing was written.");
          if (handle === undefined) stdout(safe); else await handle.write(safe, undefined, "utf8");
        };
        if (format === "csv") await write(`${EXPORT_COLUMNS.join(",")}\r\n`);
        let serverOffset = 0, matched = 0, emitted = 0;
        for (;;) {
          const pageUrl = new URL(url.href); pageUrl.search = ""; pageUrl.pathname = `${path}/studio/v1/runs`;
          if (status !== undefined) pageUrl.searchParams.set("status", status === "waiting_for_input" ? "waiting" : status);
          pageUrl.searchParams.set("limit", String(MAX_ROWS)); pageUrl.searchParams.set("offset", String(serverOffset));
          const page = validatePage(await request(pageUrl, token, { noun: "Run export" }), serverOffset, MAX_ROWS);
          for (const row of page.rows) {
            if (!matchesRemoteExport(row, since, until, options.get("--agent"), options.get("--model"), options.has("--error"))) continue;
            if (matched++ < offset) continue;
            if (format === "csv") await write(`${exportCsvRow(row)}\r\n`);
            else await write(`${JSON.stringify(row)}\n`);
            emitted += 1;
            if (outputLimit !== undefined && emitted >= outputLimit) break;
          }
          if ((outputLimit !== undefined && emitted >= outputLimit) || page.nextOffset === null) break;
          serverOffset = page.nextOffset;
        }
      } finally {
        await handle?.close();
      }
      return 0;
    }
    if (create !== undefined) {
      url.pathname = create.thread === undefined ? `${path}/studio/v1/runs` : `${path}/studio/v1/threads/${encodeURIComponent(create.thread)}/runs`;
      const input = create.inputFile === undefined ? create.input : await readInputFile(create.inputFile);
      const body = JSON.stringify({ entry: create.entry, input, ...(create.afterSeconds === undefined ? {} : { afterSeconds: create.afterSeconds }) });
      let answer: unknown;
      try { answer = await request(url, token, { body, errorCode: true, ...(create.idempotencyKey === undefined ? {} : { idempotencyKey: create.idempotencyKey }) }); }
      catch (error) {
        if (!(error instanceof RemoteStatusError && error.status === 404)) throw error;
        // Studio's codes tell an unknown entry (entry_not_found) from an unknown route (not_found) or thread (thread_not_found).
        // Only an entry 404, or one without a code, reads the entry list: one GET, whose failure never hides the 404.
        const code = error.code, answered = `404${code === undefined ? "" : ` ${code}`}`;
        const listed = code === "entry_not_found" || code === undefined ? await readEntries(10000) : undefined;
        // Never "no entry X" when the server lists X.
        const missing = listed === undefined ? code === "entry_not_found" : !listed.ids.includes(create.entry);
        const lines: string[] = [];
        let message: string;
        if (missing) {
          message = `no entry "${create.entry}" on ${raw} (the server answered ${answered}). Nothing was created.`;
          lines.push(`error: ${message}`);
          if (listed === undefined) {
            // No omega command lists a server's entries. The bin's stderr redactor rewrites "Authorization: Bearer <word>"
            // and masks a token-named variable's value, so the command uses --oauth2-bearer and, from the environment, the name.
            const file = source === "environment" ? `"$OMEGA_RUNS_TOKEN_FILE"` : shellWord(tokenFile);
            lines.push(`List them with: curl -s --oauth2-bearer "$(cat ${file})" ${shellWord(entriesUrl.href)}`);
          } else if (listed.ids.length === 0) lines.push("This server has no entries.");
          else {
            const served = listed.ids.length, more = served - SHOWN_ENTRIES;
            const shown = `${listed.ids.filter((_, i) => i < SHOWN_ENTRIES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
            const has = `This server has ${served} ${served === 1 ? "entry" : "entries"}: ${shown}`;
            if (listed.runnable === undefined) lines.push(`${has}; ${served === 1 ? "it cannot" : "none of them can"} run now.`);
            else {
              // The same command on a runnable entry: its input, delay and thread, never its idempotency key (another entry's key is refused).
              const inputText = options.get("--input"), inputFile = options.get("--input-file");
              const delay = options.get("--after-seconds"), thread = options.get("--thread");
              const quoted = inputText === undefined ? undefined : shellWord(inputText), long = quoted !== undefined && quoted.length > 300;
              const repeat = `${quoted === undefined || long ? "" : ` --input ${quoted}`}${inputFile === undefined ? "" : ` --input-file ${shellWord(inputFile)}`}`
                + `${delay === undefined ? "" : ` --after-seconds ${delay}`}${thread === undefined ? "" : ` --thread ${shellWord(thread)}`}`;
              lines.push(`${has}.`, `Try: omega runs create --entry ${listed.runnable}${repeat}${connectionFlags}${long ? " (with the same --input)" : ""}`);
            }
          }
        } else if (code === undefined ? listed === undefined : code === "not_found") {
          // A missing route, as doctor --server names it: the server answers no run starts at all.
          message = `this server does not serve runs (no route): POST ${url.pathname} on ${raw} answered ${answered}. Nothing was created.`;
          lines.push(`error: ${message}`, `Check it: omega doctor --server ${shellWord(raw)}${source === "flags" ? ` --token-file ${shellWord(tokenFile)}` : ""}`);
        } else if (code === "thread_not_found" && create.thread !== undefined) {
          message = `no thread "${create.thread}" on ${raw} (POST ${url.pathname} answered ${answered}). Nothing was created.`;
          lines.push(`error: ${message}`);
        } else {
          message = `Run create failed: the server answered HTTP 404${code === undefined ? "" : ` (${code})`} for POST ${url.pathname}. Nothing was created.`;
          lines.push(`error: ${message}`);
        }
        let out = lines.map((line) => `${human(line, 4000)}\n`).join("");
        if (json) {
          out += jsonLine({ error: { ...(code === undefined ? {} : { code }), status: 404, message,
            ...(missing && listed !== undefined ? { entries: listed.ids } : {}) } }, token, redact);
        }
        if (bearer && regExpTest(bearer, out)) throw new RemoteError("Run output withheld: it would contain the bearer token.");
        stderr(out);
        return 1;
      }
      validateCreated(answer);
      if (wait) return await waitForAnswer(String(field(answer, "id")));
      if (json) emit(jsonLine({ store: raw, run: summary(answer) }, token, redact));
      // RC walk 4 R7: the line ends with the command that checks this run, on the same connection.
      else emit(`${human(`created ${field(answer, "id")}  ${field(answer, "status")}  ·  check it: omega runs get ${shellWord(String(field(answer, "id")))}${connectionFlags}`, 4000)}\n`);
      return 0;
    }
    if (action === "cancel") {
      // One POST, not retried: the body carries the reason when one is given, and Studio answers with the cancelled run.
      url.pathname = `${runPath}/cancel`;
      const answer = await named(() => request(url, token, { body: controlBody(controlReason), respondAsync: false }),
        `Run ${id} has already ended, or it executes in another omega dev process (HTTP 409).`);
      validate(answer, "get", id);
      const reason = cancellationLine(answer), control = remoteRunControl(answer, "cancel", id!, controlReason);
      if (json) emit(jsonLine({ store: raw, run: summary(answer), control }, token, redact));
      else emit(`${human(`cancelled ${id}  ${field(answer, "status")}`)}\n${reason === undefined ? "" : `${human(reason)}\n`}${human(runControlSummaryLine(control, { viewer: true }))}\n`);
      return 0;
    }
    if (action === "pause" || action === "resume") {
      // One POST, not retried. A pause waits up to 30 s for the step in flight before Studio answers 202 (requested); a resume asks for a background answer (202), as a run start does.
      url.pathname = `${runPath}/${action}`;
      const answer = await named(() => request(url, token, { body: controlBody(controlReason), ...(action === "pause" ? { respondAsync: false, acceptStatus: 202, timeoutMs: 45_000 } : {}) }),
        action === "pause" ? `Run ${id} cannot be paused (HTTP 409): it has ended, or its status does not take a pause.`
          : `Run ${id} cannot be resumed (HTTP 409): it is not paused or waiting, or another resume started it first.`);
      validateCreated(answer);
      const control = remoteRunControl(answer, action, id!, controlReason), runStatus = String(field(answer, "status"));
      const verb = action === "resume" ? "resumed" : runStatus === "paused" ? "paused" : "pause requested";
      if (json) emit(jsonLine({ store: raw, run: summary(answer), control }, token, redact));
      else emit(`${human(`${verb} ${id}  ${runStatus}`)}\n${human(runControlSummaryLine(control, { viewer: true }))}\n`);
      return 0;
    }
    if (action === "steer") {
      // One POST of the message, never retried: the server waits (up to 60 s) for the agent's next step and answers what became of it.
      url.pathname = `${runPath}/steer`;
      const answer = await named(() => request(url, token, { body: JSON.stringify({ message: steerMessage }), respondAsync: false, errorCode: true, timeoutMs: 75_000 }),
        `Run ${id} is not executing on this server, so it takes no steer (HTTP 409).`);
      const status = field(answer, "status"), receipt = field(answer, "receipt"), resend = field(answer, "resend");
      requireValue(text(receipt) && (status === "delivered" || status === "queued" || (status === "not_delivered" && text(resend))), "The server's steer answer was not understood.");
      if (json) emit(jsonLine(answer, token, redact));
      // The resend command goes on its own line, indented, so a long message is never wrapped in the middle of a line.
      // The server sees its own listener, not the address you reached it by: the resend names the server and token file used here.
      else emit(`${human(receipt as string, 4000)}\n${status === "not_delivered" ? `${foldResendCommand(human(`${String(resend).replace(/ --server \S+$/, "")}${connectionFlags}`, 4000))}\n` : ""}`);
      return status === "not_delivered" ? 1 : 0;
    }
    if (action === "rerun") {
      // One respond-async POST of an empty rerun policy: the server replays the run's own input on its thread and entry.
      url.pathname = `${runPath}/rerun`;
      const answer = await named(() => request(url, token, { body: "{}", ...(rerunKey === undefined ? {} : { idempotencyKey: rerunKey }) }),
        rerunKey === undefined
          ? `Run ${id} cannot be run again (HTTP 409): it was not started from an entry, has no stored input, or is an agent session.`
          : `The rerun was refused (HTTP 409): the run cannot be run again, or the same --idempotency-key is still starting its run (then retry shortly).`);
      validateCreated(answer);
      if (json) emit(jsonLine({ store: raw, run: summary(answer) }, token, redact));
      else emit(`${human(`created ${field(answer, "id")}  ${field(answer, "status")}  rerun of ${id}`)}\n`);
      return 0;
    }
    if (action === "join") {
      url.pathname = `${runPath}/join`;
      let answer: unknown;
      try { answer = await named(() => request(url, token, { timeoutMs: timeout * 1000, ...(signal === undefined ? {} : { signal }) }), "Run join refused (HTTP 409)."); }
      catch (error) {
        if (signal?.aborted === true) return 130;
        if (error instanceof Error && error.name === "TimeoutError") {
          throw new RemoteError(`Run ${id} did not stop within ${timeout} s; it goes on on the server (omega runs get ${id}).`);
        }
        throw error;
      }
      validate(answer, "get", id);
      const runStatus = field(answer, "status"), reason = cancellationLine(answer), output = field(answer, "output");
      // Only a failed or refused run has a reason to show, as runs watch reads it.
      const error = runStatus === "failed" || runStatus === "refused" ? runFailureOf(answer) : undefined;
      let out = `${human(`${id}  ${runStatus}`)}\n`;
      if (reason !== undefined) out += `${human(reason)}\n`;
      if (error !== undefined) out += `${human(`error: ${error}`)}\n`;
      if (output !== null && output !== undefined) out += `${human(`output: ${JSON.stringify(output)}`)}\n`;
      emit(json ? jsonLine({ store: raw, run: summary(answer), ...(error === undefined ? {} : { error }) }, token, redact) : out);
      return runStatus === "succeeded" ? 0 : 1;
    }
    if (action === "stream") {
      url.pathname = `${runPath}/stream`;
      const line = (frame: RunStreamFrame) => json
        ? jsonLine({ id: frame.id ?? null, event: frame.event, data: streamData(frame.data) }, token, redact)
        : `${human(`${frame.id ?? "-"}  ${frame.event}  ${frame.data}`, 2000)}\n`;
      const outcome = await readRunStream({ url, token, headers: projectAuthHeaders(), signal: signal ?? new AbortController().signal, maxEvents,
        // The id, data and event name are masked before the line is cut, so no part of the credential is left past the cut.
        onFrame: async (frame) => {
          emit(line({ ...frame, ...(frame.id === undefined ? {} : { id: maskProjectAuth(frame.id) }), data: maskProjectAuth(frame.data), event: maskProjectAuth(frame.event) }));
          await settings.drain?.();
        },
        fail: (message, code) => new RemoteError(code === 404 ? `No run ${id} on the server.` : message) });
      if (outcome === "aborted") return 130;
      if (outcome === "limit") stderr(`stopped after ${maxEvents} events (--max-events).\n`);
      return 0;
    }
    /**
     * One run row as a line: id, status, agent or workflow, last update, an optional channel role line directly underneath,
     * and why a cancelled run was cancelled. With the run's record, its status and its steps, tokens and cost are the record's, as served.
     */
    const line = (row: unknown, channel?: string | undefined) => {
      const reason = cancellationLine(row), record = validRecord(row, field(row, "id"));
      const shownStatus = record === undefined ? String(field(row, "status")) : field(record, "status") as string;
      return human(`${field(row, "id")}  ${shownStatus.padEnd(17)}  ${field(row, "agentId") ?? field(row, "workflowId")}  updated ${field(row, "updatedAt")}`
        + (record === undefined ? "" : `  ${recordFigures(record)}`))
        + (channel === undefined ? "" : `\n${human(channel)}`)
        + (reason === undefined ? "" : `\n${human(reason)}`);
    };
    /**
     * One list row for the table (runs-list-table.ts): status, steps and cost from the run's record when the server sent one;
     * without it the server's status, and steps and cost unknown. A cancelled run's reason goes on the line under it.
     */
    const tableRow = (row: unknown, channel?: string | undefined): RunsTableRow => {
      const reason = cancellationLine(row), record = validRecord(row, field(row, "id"));
      const note = [...(channel === undefined ? [] : [human(channel)]), ...(reason === undefined ? [] : [human(reason)])].join("\n");
      const cell = (value: unknown) => typeof value === "string" && value !== "" ? human(value) : undefined;
      const times = record === undefined ? undefined : field(record, "times"), cost = record === undefined ? undefined : field(record, "cost");
      return { id: human(String(field(row, "id")), 4096), status: cell(record === undefined ? field(row, "status") : field(record, "status")),
        agent: cell(field(row, "agentId") ?? field(row, "workflowId")),
        started: [field(times, "startedAt"), field(row, "startedAt"), field(row, "createdAt")].find((value): value is string => date(value)),
        steps: record === undefined ? undefined : field(field(record, "steps"), "total") as number,
        cost: cost === undefined ? undefined : field(cost, "amount") as string,
        ...(note === "" ? {} : { note }) };
    };
    const columns = settings.columns ?? RUNS_TABLE_DEFAULT_WIDTH;
    const table = (rows: readonly unknown[], channels: readonly (string | undefined)[] = []) => `${runsTableLines(rows.map((row, index) => tableRow(row, channels[index])), columns).join("\n")}\n`;
    if (filter !== undefined) {
      const serverStatus = status === undefined ? filterServerStatus(filter) : status === "waiting_for_input" ? "waiting" : status;
      const target = (suffix: string): URL => { const next = new URL(url.href); next.search = ""; next.pathname = `${path}/studio/v1/runs${suffix}`; return next; };
      // A refused page is named as runs list without --filter names it.
      const read = (target: URL) => request(target, token, { noun: "Run list", errorMessage: true, timeoutMs: listTimeout * 1000, ...(signal === undefined ? {} : { signal }) })
        .catch((error: unknown) => {
          if (!(error instanceof RemoteStatusError && (error.status === 401 || error.status === 403))) throw error;
          throw new RunListRefusal(error.status, error.serverMessage, error.status === 401 ? projectAuthHint(source, error.code) : undefined);
        });
      const scan = await scanFilteredRuns({ filter, limit: limit === undefined ? MAX_ROWS : Number(limit), maxScan, concurrency }, {
        page: async (offset, size) => {
          const page = target("");
          if (serverStatus !== undefined) page.searchParams.set("status", serverStatus);
          page.searchParams.set("limit", String(size)); page.searchParams.set("offset", String(offset));
          return validatePage(await read(page), offset, size);
        },
        // Latency is the run's wall time from GET /studio/v1/runs/{id}/totals, the small route runs cost reads (with its reader):
        // first recorded event to last. A run with no recorded start, or no end yet, has none.
        latency: async (runId) => {
          const answer = await request(target(`/${encodeURIComponent(runId)}/totals`), token, { noun: "Run totals", timeoutMs: listTimeout * 1000, ...(signal === undefined ? {} : { signal }) });
          const totals = readTotals(answer, runId);
          if (totals === undefined) throw new RemoteError("Invalid run totals response.");
          return date(field(answer, "startedAt")) && date(field(answer, "endedAt")) ? totals.wallMs : null;
        }
      });
      if (signal?.aborted === true) return 130;
      const cut = scan.stoppedBy === "max-scan", limited = scan.stoppedBy === "limit";
      const notes = [cut ? `Stopped at --max-scan ${maxScan} after reading ${scan.scanned} runs, newest first; older runs were not checked.` : undefined,
        limited ? `Stopped at --limit ${limit ?? MAX_ROWS}: more runs may match.` : undefined].filter((note): note is string => note !== undefined);
      const plural = (n: number) => `${n} ${n === 1 ? "run" : "runs"}`;
      if (json) {
        // latencyMs: the run's latency, null when it has none, and left out when the list row alone decided the run.
        emit(jsonLine({ store: raw, runs: scan.found.map((found) => ({ ...summary(found.item), ...(filterUsesLatency(filter) && found.latencyMs !== undefined ? { latencyMs: found.latencyMs } : {}) })),
          scan: { scanned: scan.scanned, matched: scan.found.length, cut, limited }, unreadable: scan.unreadable.length }, token, redact));
      } else if (options.has("--ids")) {
        emit(scan.found.map((found) => `${human(String(field(found.item, "id")), 4096)}\n`).join(""));
        for (const note of notes) stderr(`${human(note)}\n`);
      } else {
        const printed = scan.found.slice(0, 50);
        const channelLines = await readChannelRoleLines(
          printed.map((found) => found.item),
          (runId) => request(target(`/${encodeURIComponent(runId)}`), token, { noun: "Run", timeoutMs: listTimeout * 1000, ...(signal === undefined ? {} : { signal }) }),
          signal
        );
        if ((signal?.aborted as boolean | undefined) === true) return 130; // the view reads await, so the signal may fire after the check above
        let out = scan.found.length === 0 ? `(no runs matched in ${human(raw)})\n` : table(printed.map((found) => found.item), channelLines);
        if (scan.found.length > 50) out += `${scan.found.length - 50} more rows; use --json or --ids.\n`;
        if (scan.found.length > 0) out += `${plural(scan.found.length)} matched of ${scan.scanned} read.\n`;
        for (const note of notes) out += `${human(note)}\n`;
        emit(out);
      }
      if (scan.unreadable.length > 0) {
        const named = scan.unreadable.filter((_, index) => index < 20).map((runId) => human(runId, 80));
        stderr(`${plural(scan.unreadable.length)} could not be read for latency and ${scan.unreadable.length === 1 ? "was" : "were"} not matched: ${named.join(", ")}${scan.unreadable.length > named.length ? `, and ${scan.unreadable.length - named.length} more` : ""}.\n`);
        return 1;
      }
      return 0;
    }
    url.pathname = `${path}/studio/v1/runs${action === "get" ? `/${encodeURIComponent(id!)}` : ""}`;
    if (status !== undefined) url.searchParams.set("status", status === "waiting_for_input" ? "waiting" : status);
    if (action === "list") url.searchParams.set("limit", limit ?? String(MAX_ROWS));
    const selected = action !== "get" ? { id, value: await request(url, token, action === "list" ? { errorMessage: true } : {}).catch((error: unknown) => {
      // A refused run list is not an empty one: name the status, the server's own reason and, for a 401, what to send.
      if (!(action === "list" && error instanceof RemoteStatusError && (error.status === 401 || error.status === 403))) throw error;
      throw new RunListRefusal(error.status, error.serverMessage, error.status === 401 ? projectAuthHint(source, error.code) : undefined);
    }) } : await readStudioRunWithAlias(id!, (runId) => {
      url.pathname = `${path}/studio/v1/runs/${encodeURIComponent(runId)}`;
      return request(url, token, { errorRunHint: true });
    });
    const answer = selected.value, canonicalId = selected.id;
    const alias = action === "get" && canonicalId !== id;
    validate(answer, action!, canonicalId);
    // A get also shows the run's totals when the server answers them; any other answer leaves them out.
    let totals: Record<string, unknown> | undefined;
    if (action === "get") {
      const totalsUrl = new URL(url.href); totalsUrl.search = ""; totalsUrl.pathname = `${url.pathname}/totals`;
      try { totals = validTotals(await request(totalsUrl, token, { noun: "Run totals" }), canonicalId!); } catch { totals = undefined; }
    }
    const rows = action === "list" ? field(answer, "runs") as unknown[] : [answer];
    const shown = rows.slice(0, limit === undefined ? MAX_ROWS : Number(limit));
    // The continuation is the first omitted row: a local trim, else the validated server cursor.
    const continuation = shown.length < rows.length ? shown.length : field(answer, "nextOffset");
    if (json) emit(jsonLine(action === "list"
      ? { store: raw, runs: shown.map(summary), total: field(answer, "total"), nextOffset: continuation }
      : { store: raw, run: detailSummary(answer), ...(alias ? { requestedRunId: id } : {}), ...(totals === undefined ? {} : { totals }) }, token, redact));
    else {
      const printed = shown.slice(0, 50);
      const channelLines = action === "list"
        ? await readChannelRoleLines(
          printed,
          (runId) => {
            const viewUrl = new URL(url.href);
            viewUrl.search = "";
            viewUrl.pathname = `${path}/studio/v1/runs/${encodeURIComponent(runId)}`;
            return request(viewUrl, token, { noun: "Run", timeoutMs: listTimeout * 1000, ...(signal === undefined ? {} : { signal }) });
          },
          signal
        )
        : [channelRoleLine(answer)];
      if (action === "list" && signal?.aborted === true) return 130;
      let out = !printed.length ? `(no durable runs in ${human(raw)})\n` : action === "list" ? table(printed, channelLines) : `${printed.map((row, index) => line(row, channelLines[index])).join("\n")}\n`;
      // An unfiltered empty list says how to start the first run. No extra request: the entry stays a literal <entry>.
      if (!shown.length && action === "list" && status === undefined) {
        out = `${human(`(no runs yet on ${raw}; create one: omega runs create --entry <entry>${connectionFlags})`, 4000)}\n`;
      }
      if (shown.length > 50) out += `${shown.length - 50} more rows; use --json.\n`;
      if (action === "list" && continuation !== null) out += "More runs are available on the server; this command shows the returned page.\n";
      if (alias) out += `${human(`internal agent run ${id} → workflow run ${canonicalId}`)}\n`;
      // A get prints the run's record when the server sent one (the numbers every surface shows), then its totals line, which also has the call counts.
      const record = action === "get" ? validRecord(answer, canonicalId) : undefined;
      if (record !== undefined) out += recordLines(record).map((line) => `${human(line, 4000)}\n`).join("");
      if (totals !== undefined) out += `${human(totalsLine(totals))}\n`;
      if (action === "get") {
        const asker = askedByLine(answer), asked = runAskedLines(answer);
        if (asker !== undefined) asked.unshift(asker);
        for (const link of asked) out += `${human(link)}\n`;
      }
      // A run that succeeded with an output shows what it answered, on one masked line cut to 200 characters.
      const answered = action === "get" ? field(answer, "output") : undefined;
      if (action === "get" && field(answer, "status") === "succeeded" && answered !== null && answered !== undefined) {
        // Masked before it is cut; a cut line ends with "…" and stays within 200 characters.
        out += `${cutForDisplay(printable(maskForDisplay(redact(`answer: ${typeof answered === "string" ? answered : JSON.stringify(answered)}`))), 199, "…")}\n`;
      }
      emit(out);
    }
    return 0;
  } catch (error) {
    if (signal?.aborted === true) return 130;
    const usage = error instanceof UsageError;
    const message = usage || error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    if (error instanceof RunListRefusal) {
      stderr(`error: ${human(message, 2000)}\n${error.hint === undefined ? "" : `${human(error.hint, 2000)}\n`}`); return 1;
    }
    stderr(`error: ${human(message, error instanceof RunLookupError ? 4096 : 320)}\n`); return usage ? 2 : 1;
  }
}

/**
 * A failed run's reason from its Studio view (GET /studio/v1/runs/<id>, or its join): the last failed step's `error`. The
 * run's own `error` is sent only for a thread-state failure, as { code, message }. A workflow-level failure, thrown outside
 * any step, has neither: core writes its reason as the run's `output: { error: <string> }`, read last and only as a string.
 * Shared with `omega runs watch`.
 */
export function runFailureOf(run: unknown): string | undefined {
  const steps = field(run, "steps");
  if (Array.isArray(steps)) for (let i = steps.length - 1; i >= 0; i--) {
    const step: unknown = steps[i], message = field(step, "error");
    if (field(step, "status") === "failed" && text(message)) return message;
  }
  const error = field(run, "error"), message = field(error, "message");
  if (text(error)) return error;
  if (text(message)) return message;
  const workflowError = field(field(run, "output"), "error");
  return text(workflowError) ? workflowError : undefined;
}

/**
 * RC walk R7: `omega runs create --input` takes JSON (a contract; plain text is never sent as a string). A refusal says how
 * to quote plain text and never echoes what was typed.
 */
function createInputNotJson(): string {
  return `omega runs create: --input is JSON. For plain text, quote it as a JSON string: --input '"<text>"'. Nothing was created.`;
}
/** True when `source` is absent or parses as JSON; plain words after a non-JSON --input are named by its refusal. */
function isJsonText(source: string | undefined): boolean {
  if (source === undefined) return true;
  try { JSON.parse(source); return true; } catch { return false; }
}
function createInput(source: string): unknown {
  try { return JSON.parse(source) as unknown; } catch { throw new UsageError(createInputNotJson()); }
}
/** An approvals refusal a server sent in `error.details.refusal`: its UPPER_SNAKE code, and why and what to do next in one sentence each. */
export interface RemoteRefusal { readonly code: string; readonly cause: string; readonly next: string }
/** `details.refusal` when its code is an UPPER_SNAKE word and its cause and next are text of 1 to 2000 characters (masked); else undefined. */
function remoteRefusal(value: unknown): RemoteRefusal | undefined {
  const code = field(value, "code"), cause = field(value, "cause"), next = field(value, "next");
  const sentence = (text: unknown): text is string => typeof text === "string" && text.trim().length > 0 && text.length <= 2000;
  if (typeof code !== "string" || !regExpTest(/^[A-Z][A-Z0-9_]{0,63}(?![\s\S])/, code) || !sentence(cause) || !sentence(next)) return undefined;
  return { code, cause: maskProjectAuth(cause), next: maskProjectAuth(next) };
}

/**
 * The resend command for an 80-column terminal: indented, and folded with shell line continuations between its run id,
 * its message and its --server part, so the receipt never wraps in the middle of the command and still pastes as one.
 */
export function foldResendCommand(command: string, width = 80): string {
  const parts = /^(omega runs steer \S+) (.+?)((?: --(?:server|token-file) \S+)*)$/.exec(command);
  if (parts === null) return `  ${command}`;
  const segments = [parts[1]!, parts[2]!, ...(parts[3] === "" ? [] : parts[3]!.trim().split(/ (?=--)/))];
  const lines: string[] = [`  ${segments[0]}`];
  for (const segment of segments.slice(1)) {
    const last = lines.length - 1;
    if (`${lines[last]} ${segment}`.length <= width - 2) lines[last] = `${lines[last]} ${segment}`;
    else { lines[last] = `${lines[last]} \\`; lines.push(`    ${segment}`); }
  }
  return lines.join("\n");
}

import { runControlReasonProblem, runControlRecord, type RunControlRecord } from "@omega/core";
import { RUN_CONTROL_SELF, runControlOfAnswer, runControlSummaryLine } from "./run-control-summary.js";

/** A control route's body: {"reason": <text>} when one is given, else {}. */
function controlBody(reason: string | undefined): string {
  return JSON.stringify(reason === undefined ? {} : { reason });
}

/** The server's run-control record of a cancel, pause or resume answer, or one built here when the server sends none. */
function remoteRunControl(answer: unknown, action: "cancel" | "pause" | "resume", id: string, reason: string | undefined): RunControlRecord {
  return runControlOfAnswer(answer) ?? runControlRecord({ scope: "run", target: id, action, actor: RUN_CONTROL_SELF,
    ...(reason === undefined ? {} : { reason }), at: new Date().toISOString(), result: { status: "applied" } });
}
