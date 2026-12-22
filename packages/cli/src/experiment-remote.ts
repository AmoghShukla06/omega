import { bearerMask, BearerKeyCollision } from "./bearer-spellings.js";
import { isIP } from "node:net";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { cutForDisplay } from "./display-cut.js";
import type { ExperimentCommandIo } from "./experiment-command.js";
import { studioConnection, StudioUsageError as UsageError } from "./studio-connection.js";

export const EXPERIMENT_REMOTE_USAGE = [
  "omega experiment list [--server <url> --token-file <path>] [--timeout <s>] [--json]",
  "omega experiment get <id> [--server <url> --token-file <path>] [--timeout <s>] [--json]",
  "omega experiment compare <id> --baseline <id> [--server <url> --token-file <path>] [--timeout <s>] [--fail-on-regression] [--json]",
  "omega experiment inspect <id> [--baseline <id>] [--regressed] [--server <url> --token-file <path>] [--timeout <s>] [--json]",
];
export class ResponseError extends Error {}
/** The message of a reply over the 1 MiB read cap; experiment start --wait recognizes it to print guidance instead. */
export const RESPONSE_TOO_LARGE = "Server response exceeds 1 MiB.";
/** `experiment get|compare --json` read up to 64 MiB, so a large experiment's full results can still be saved. */
export const JSON_READ_LIMIT = 67108864;
export const JSON_TOO_LARGE = "Server response exceeds 64 MiB.";
function requireUsage(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
// ownField also reads non-Object prototypes; a reply field must be the object's own property.
export function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
export function experimentId(value: unknown): value is string { return typeof value === "string" && regExpTest(/^[A-Za-z0-9_-]{1,128}(?![\s\S])/, value); }
/** Studio entry ids: STUDIO_ENTRY_ID_PATTERN in packages/studio-protocol/src/manifest.ts. */
export function studioEntryId(value: unknown): value is string { return typeof value === "string" && regExpTest(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?![\s\S])/, value); }
function strings(value: unknown, keys: readonly string[]): boolean { return keys.every((key) => typeof field(value, key) === "string"); }
function rows(value: unknown, check: (row: unknown) => boolean): value is unknown[] { return Array.isArray(value) && value.every(check); }
// JSON.parse turns 1e400 into Infinity, which --json would print as null: refuse any non-finite number anywhere in a reply.
export function finiteJson(value: unknown): boolean {
  return typeof value === "number" ? Number.isFinite(value) : Array.isArray(value) ? value.every(finiteJson)
    : object(value) ? Object.keys(value).every((key) => finiteJson(ownField(value, key))) : true;
}
export function experimentSummary(value: unknown): boolean {
  return experimentId(field(value, "id")) && strings(value, ["name", "status", "createdAt", "dataset", "entryId"]);
}
function side(value: unknown): boolean {
  return value === null || (object(value) && (field(value, "score") === null || typeof field(value, "score") === "number")
    && (field(value, "passed") === null || typeof field(value, "passed") === "boolean"));
}
function validate(answer: unknown, verb: string, target: string | undefined, baseline: string | undefined): void {
  let valid = finiteJson(answer) && field(answer, "protocol") === "studio-experiments/1";
  if (verb === "list") valid &&= rows(field(answer, "experiments"), experimentSummary);
  if (verb === "get") valid &&= experimentSummary(answer) && field(answer, "id") === target && Array.isArray(field(answer, "evaluators"))
    && rows(field(answer, "results"), (row) => strings(row, ["rowId", "status"]) && side(row) && Array.isArray(field(row, "judges")));
  if (verb === "compare") valid &&= field(answer, "candidateId") === target && field(answer, "baselineId") === baseline
    && strings(answer, ["verdict", "summary", "status"]) && rows(field(answer, "changes"), (row) => strings(row, ["metric", "direction"]))
    && rows(field(answer, "rows"), (row) => strings(row, ["rowId", "direction"]) && side(field(row, "baseline")) && side(field(row, "candidate")));
  if (!valid) throw new ResponseError("Invalid experiment response.");
}

export interface ExperimentConnection {
  readonly url: URL; readonly collection: string; readonly token: string; readonly timeoutMs: number;
  readonly redact: (text: string) => string; readonly redactValue: (value: unknown) => unknown; readonly serialized: (text: string) => string;
}
/**
 * Resolve and validate the experiment server, the request timeout and the bearer token (read last, after every option
 * check). `timeoutSeconds` replaces `--timeout` when a caller gives that option another meaning.
 */
export async function openExperimentConnection(options: ReadonlyMap<string, string>, timeoutSeconds?: number): Promise<ExperimentConnection> {
  const { server: raw, readToken } = studioConnection("EXPERIMENTS", options);
  let url: URL;
  try { url = new URL(raw); } catch { throw new UsageError("Invalid experiment server URL."); }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
  requireUsage((url.protocol === "https:" || (url.protocol === "http:" && loopback)) && !url.username && !url.password
    && !raw.includes("?") && !raw.includes("#") && !regExpTest(/^[^/]*\/\/[^/]*@/, raw), "Server must use HTTPS (HTTP only on loopback), without credentials, query or fragment.");
  const timeoutMs = Math.ceil((timeoutSeconds ?? Number(options.get("--timeout") ?? "30")) * 1000);
  requireUsage(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, "Invalid --timeout seconds.");
  const token = await readToken();
  requireUsage(regExpTest(/^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/, token), "Token file must contain one bearer token of at least 20 characters.");
  const { redact, redactValue, serialized } = bearerMask(token);
  const base = regExpReplace(url.pathname, /\/+$/, "");
  return { url, collection: `${base.endsWith("/studio/v1") ? base : `${base}/studio/v1`}/experiments`, token, timeoutMs, redact, redactValue, serialized };
}

/** Read a response body of at most `limit` bytes (1 MiB unless given) as JSON; any other size or text is a ResponseError. */
export async function readExperimentJson(response: Response, limit = 1048576): Promise<unknown> {
  const reader = response.body?.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new ResponseError(limit > 1048576 ? JSON_TOO_LARGE : RESPONSE_TOO_LARGE); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * A compare row the baseline passed and the candidate did not: it failed, was not scored, or is missing. Studio reads
 * such a row as `changed` (studio-protocol experiment-compare.ts studioCompareRowDirection), not `regressed`.
 */
function lostBaselinePass(row: unknown): boolean {
  return field(field(row, "baseline"), "passed") === true && field(field(row, "candidate"), "passed") !== true;
}
/** The rows that fail `--fail-on-regression`: every `regressed` row, and every row that lost a baseline pass. */
function gateFailures(rows: unknown): number {
  return Array.isArray(rows) ? rows.filter((row) => field(row, "direction") === "regressed" || lostBaselinePass(row)).length : 0;
}
/**
 * `rows: 2 improved, 1 regressed, 1 unchanged`: the three usual directions always, any other direction (by name) only
 * when present; `changed` adds `(M of them lost a baseline pass)` when M > 0.
 */
function directionCounts(value: unknown, cell: (value: unknown) => string): string {
  const counts = new Map<string, number>([["improved", 0], ["regressed", 0], ["unchanged", 0]]);
  let lost = 0;
  if (Array.isArray(value)) for (let i = 0; i < value.length; i++) {
    const direction = cell(field(value[i], "direction"));
    counts.set(direction, (counts.get(direction) ?? 0) + 1);
    if (field(value[i], "direction") === "changed" && lostBaselinePass(value[i])) lost++;
  }
  return `rows: ${[...counts].map(([name, count]) => `${count} ${name}${name === "changed" && lost > 0 ? ` (${lost} of them lost a baseline pass)` : ""}`).join(", ")}`;
}

function formatDelta(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  const rounded = Number(value.toFixed(6));
  return `${rounded >= 0 ? "+" : ""}${rounded}`;
}

function formatMetricsSummaryLine(metrics: unknown, cell: (value: unknown) => string): string | undefined {
  if (!object(metrics)) return undefined;
  const baseline = field(metrics, "baseline"), candidate = field(metrics, "candidate"), delta = field(metrics, "delta");
  if (!object(baseline) || !object(candidate) || !object(delta)) return undefined;
  const usd = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? `$${v < 0.01 ? v.toFixed(4) : v.toFixed(2)}` : "n/a");
  const usdDelta = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? ` (${v >= 0 ? "+" : "-"}$${Math.abs(v) < 0.01 ? Math.abs(v).toFixed(4) : Math.abs(v).toFixed(2)})` : "");
  const tok = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? `${Math.round(v)}` : "n/a");
  const tokDelta = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? ` (${v >= 0 ? "+" : ""}${Math.round(v)})` : "");
  const ms = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? `${Math.round(v)}ms` : "n/a");
  const msDelta = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? ` (${v >= 0 ? "+" : ""}${Math.round(v)}ms)` : "");
  return cell(`metrics: cost ${usd(field(baseline, "costUsd"))} -> ${usd(field(candidate, "costUsd"))}${usdDelta(field(delta, "costUsd"))}`
    + `  tokens ${tok(field(baseline, "totalTokens"))} -> ${tok(field(candidate, "totalTokens"))}${tokDelta(field(delta, "totalTokens"))}`
    + `  duration ${ms(field(baseline, "durationMs"))} -> ${ms(field(candidate, "durationMs"))}${msDelta(field(delta, "durationMs"))}`);
}

function displayValue(value: unknown, redact: (text: string) => string): string {
  if (value === undefined || value === null) return "-";
  const content = object(value) && typeof field(value, "agentId") === "string" ? field(value, "content") : undefined;
  const target: unknown = typeof content === "string" ? content : value;
  const raw = typeof target === "string" ? target : JSON.stringify(target);
  return redact(cutForDisplay(redact(regExpReplace(redact(raw), /[\p{C}\p{Zl}\p{Zp}]/gu, " ")), 240));
}

async function fetchDatasetInputs(
  baseUrl: URL, collection: string, dataset: unknown, token: string, timeoutMs: number
): Promise<Map<string, unknown>> {
  const inputs = new Map<string, unknown>();
  if (typeof dataset !== "string" || !regExpTest(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/, dataset)) return inputs;
  try {
    const dsUrl = new URL(baseUrl);
    dsUrl.pathname = `${regExpReplace(collection, /\/experiments$/, "")}/datasets/${encodeURIComponent(dataset)}`;
    dsUrl.search = "";
    const response = await fetch(dsUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return inputs;
    }
    const body = await readExperimentJson(response);
    const list = field(body, "rows");
    if (Array.isArray(list)) {
      for (const item of list) {
        const id = field(item, "id");
        if (typeof id === "string" && object(item) && Object.hasOwn(item, "input")) inputs.set(id, ownField(item, "input"));
      }
    }
  } catch {
    /* dataset may have been deleted or unavailable; inspect still renders from experiment/compare payload */
  }
  return inputs;
}

/** Read only Studio verbs. The existing local run path never enters this function. */
export async function experimentRemoteCommand(args: readonly string[], io: ExperimentCommandIo = {}): Promise<number> {
  const out = ownField(io, "stdout") ?? process.stdout, err = ownField(io, "stderr") ?? process.stderr;
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    out.write(`${EXPERIMENT_REMOTE_USAGE.join("\n")}\nUse --server and --token-file together. With neither flag, use OMEGA_EXPERIMENTS_SERVER and OMEGA_EXPERIMENTS_TOKEN_FILE together, or leave both unset to use the active profile's Studio connection. Timeout defaults to 30 seconds. compare prints how many rows improved, regressed and stayed unchanged. --fail-on-regression exits 1 when any row regressed or lost a pass the baseline had (failed, unscored or missing in the candidate). It does so after printing the full result, with --json too, and writes one line to stderr; otherwise it exits 0. inspect lists examples with input, expected output, baseline vs candidate output and score delta; pass --regressed to filter to regressed examples.\n`);
    return 0;
  }
  try {
    const verb = args[0] ?? "";
    requireUsage(["list", "get", "compare", "inspect"].includes(verb), "Expected experiment list, get, compare or inspect.");
    const options = new Map<string, string>(), positional: string[] = [];
    const allowed = [
      "--server", "--token-file", "--timeout", "--json",
      ...(verb === "compare" ? ["--baseline", "--fail-on-regression"] : []),
      ...(verb === "inspect" ? ["--baseline", "--regressed"] : [])
    ];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("-")) { positional.push(arg); continue; }
      requireUsage(verb === "compare" || arg !== "--fail-on-regression", "--fail-on-regression applies to compare only.");
      requireUsage(verb === "inspect" || arg !== "--regressed", "--regressed applies to inspect only.");
      requireUsage(allowed.includes(arg) && !options.has(arg), "Unknown or repeated experiment option.");
      if (arg === "--json" || arg === "--fail-on-regression" || arg === "--regressed") { options.set(arg, "true"); continue; }
      const value = args[++i];
      requireUsage(value !== undefined && value !== "" && !value.startsWith("--"), "An experiment option is missing its value.");
      options.set(arg, value);
    }
    requireUsage(positional.length === (verb === "list" ? 0 : 1), "Expected no ID for list, or one ID for get/compare/inspect.");
    const target = Object.hasOwn(positional, 0) ? positional[0] : undefined, baseline = options.get("--baseline");
    requireUsage(verb === "list" || experimentId(target), "Invalid experiment ID.");
    requireUsage(verb !== "compare" || experimentId(baseline), "compare requires --baseline <experiment-id>.");
    requireUsage(verb !== "inspect" || baseline === undefined || experimentId(baseline), "Invalid --baseline experiment ID.");
    const { url, collection, token, timeoutMs, redact, redactValue, serialized } = await openExperimentConnection(options);
    const cell = (value: unknown): string => {
      const text = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "-";
      return redact(cutForDisplay(redact(regExpReplace(redact(text), /[\p{C}\p{Zl}\p{Zp}]/gu, " ")), 240));
    };
    const isCompareRequest = verb === "compare" || (verb === "inspect" && baseline !== undefined);
    url.pathname = verb === "list" ? collection : `${collection}/${encodeURIComponent(target!)}${isCompareRequest ? "/compare" : ""}`;
    if (baseline !== undefined) url.searchParams.set("baseline", baseline);
    const response = await fetch(url, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      // Error bodies can carry secrets unrelated to this bearer. Report status only, never echo them.
      throw new ResponseError(`request_failed (HTTP ${response.status})`);
    }
    const answer = await readExperimentJson(response, verb !== "list" && options.has("--json") ? JSON_READ_LIMIT : undefined);
    validate(answer, isCompareRequest ? "compare" : verb === "inspect" ? "get" : verb, target, baseline);

    if (verb === "inspect") {
      const regressedOnly = options.has("--regressed");
      const dataset = field(answer, "dataset");
      const rawItems = (isCompareRequest ? field(answer, "rows") : field(answer, "results")) as unknown[];
      const needsDataset = rawItems.some((item) => !(object(item) && Object.hasOwn(item, "input")));
      const datasetInputs = needsDataset ? await fetchDatasetInputs(url, collection, dataset, token, timeoutMs) : new Map<string, unknown>();
      const examples = rawItems.map((item) => {
        const rowId = String(field(item, "rowId") ?? "");
        const input = object(item) && Object.hasOwn(item, "input") ? ownField(item, "input") : datasetInputs.has(rowId) ? datasetInputs.get(rowId) : null;
        const expected = object(item) && Object.hasOwn(item, "reference") ? ownField(item, "reference") : null;
        if (isCompareRequest) {
          const base = field(item, "baseline"), cand = field(item, "candidate");
          const baseScore = field(base, "score"), candScore = field(cand, "score");
          const rawDelta = field(item, "scoreDelta");
          const scoreDelta = typeof rawDelta === "number" && Number.isFinite(rawDelta)
            ? rawDelta
            : typeof baseScore === "number" && typeof candScore === "number"
              ? Math.round((candScore - baseScore) * 1e6) / 1e6
              : null;
          const direction = String(field(item, "direction") ?? "changed");
          const regressed = direction === "regressed" || lostBaselinePass(item);
          return {
            rowId, direction, regressed, input, expected,
            baselineOutput: object(base) && Object.hasOwn(base, "output") ? ownField(base, "output") : null,
            candidateOutput: object(cand) && Object.hasOwn(cand, "output") ? ownField(cand, "output") : null,
            baselineScore: typeof baseScore === "number" ? baseScore : null,
            candidateScore: typeof candScore === "number" ? candScore : null,
            scoreDelta,
            baselinePassed: typeof field(base, "passed") === "boolean" ? field(base, "passed") : null,
            candidatePassed: typeof field(cand, "passed") === "boolean" ? field(cand, "passed") : null,
            baselineCostUsd: typeof field(base, "costUsd") === "number" ? field(base, "costUsd") : null,
            candidateCostUsd: typeof field(cand, "costUsd") === "number" ? field(cand, "costUsd") : null,
            baselineTotalTokens: typeof field(base, "totalTokens") === "number" ? field(base, "totalTokens") : null,
            candidateTotalTokens: typeof field(cand, "totalTokens") === "number" ? field(cand, "totalTokens") : null,
            baselineDurationMs: typeof field(base, "durationMs") === "number" ? field(base, "durationMs") : null,
            candidateDurationMs: typeof field(cand, "durationMs") === "number" ? field(cand, "durationMs") : null
          };
        }
        const status = String(field(item, "status") ?? "");
        const passed = field(item, "passed");
        const score = field(item, "score");
        const regressed = passed === false || status === "failed";
        return {
          rowId, direction: regressed ? "regressed" : "unchanged", regressed, input, expected,
          baselineOutput: null,
          candidateOutput: object(item) && Object.hasOwn(item, "output") ? ownField(item, "output") : null,
          baselineScore: null,
          candidateScore: typeof score === "number" ? score : null,
          scoreDelta: null,
          baselinePassed: null,
          candidatePassed: typeof passed === "boolean" ? passed : null,
          status,
          error: typeof field(item, "error") === "string" ? field(item, "error") : null
        };
      });
      const regressedCount = examples.filter((item) => item.regressed).length;
      const shown = regressedOnly ? examples.filter((item) => item.regressed) : examples;
      if (options.has("--json")) {
        const payload = {
          protocol: "studio-experiments/1",
          mode: isCompareRequest ? "compare" : "single",
          experimentId: target,
          ...(baseline === undefined ? {} : { baselineId: baseline }),
          dataset,
          ...(isCompareRequest ? {
            verdict: field(answer, "verdict"),
            ...(typeof field(answer, "withinNoise") === "boolean" ? { withinNoise: field(answer, "withinNoise") } : {}),
            ...(object(field(answer, "noise")) ? { noise: field(answer, "noise") } : {}),
            ...(object(field(answer, "metrics")) ? { metrics: field(answer, "metrics") } : {})
          } : {
            status: field(answer, "status"),
            ...(typeof field(answer, "datasetVersion") === "number" ? { datasetVersion: field(answer, "datasetVersion") } : {})
          }),
          regressedOnly,
          totalExamples: examples.length,
          regressedCount,
          examples: shown
        };
        out.write(`${serialized(JSON.stringify(redactValue(payload)))}\n`);
        return 0;
      }
      const lines: string[] = [];
      if (isCompareRequest) {
        lines.push(`${cell(target)} vs ${cell(baseline)}: ${cell(field(answer, "verdict"))} (regressed: ${regressedCount}/${examples.length})`);
        if (field(answer, "withinNoise") === true) {
          const reason = field(field(answer, "noise"), "reason");
          lines.push(`noise: within noise${typeof reason === "string" ? ` (${cell(reason)})` : ""}`);
        }
        const metricsLine = formatMetricsSummaryLine(field(answer, "metrics"), cell);
        if (metricsLine !== undefined) lines.push(metricsLine);
      } else {
        const versionText = typeof field(answer, "datasetVersion") === "number" ? ` (dataset v${field(answer, "datasetVersion")})` : "";
        lines.push(`${cell(target)} (${cell(field(answer, "status"))}) dataset: ${cell(dataset)}${versionText}  failed: ${regressedCount}/${examples.length}`);
      }
      if (shown.length === 0) {
        lines.push(regressedOnly ? "(no regressed examples)" : "(no examples)");
      } else {
        for (let i = 0; i < Math.min(shown.length, 100); i++) {
          const ex = shown[i]!;
          if (isCompareRequest) {
            lines.push(`[${cell(ex.direction)}] ${cell(ex.rowId)}  score: ${cell(ex.baselineScore)} -> ${cell(ex.candidateScore)} (delta ${formatDelta(ex.scoreDelta)})  passed: ${cell(ex.baselinePassed)} -> ${cell(ex.candidatePassed)}`);
          } else {
            lines.push(`[${ex.regressed ? "failed" : "passed"}] ${cell(ex.rowId)}  score: ${cell(ex.candidateScore)}  passed: ${cell(ex.candidatePassed)}`);
          }
          lines.push(`  input: ${displayValue(ex.input, redact)}`);
          lines.push(`  expected: ${displayValue(ex.expected, redact)}`);
          if (isCompareRequest) lines.push(`  baseline: ${displayValue(ex.baselineOutput, redact)}`);
          lines.push(`  candidate: ${displayValue(ex.candidateOutput, redact)}`);
        }
        if (shown.length > 100) lines.push(`(${shown.length - 100} more; use --json)`);
      }
      out.write(`${redact(lines.join("\n"))}\n`);
      return 0;
    }

    const failures = options.has("--fail-on-regression") ? gateFailures(field(answer, "rows")) : 0;
    // The gate's verdict comes after the complete output, on stderr, so stdout (and --json) is unchanged.
    const gate = (): number => { if (failures === 0) return 0; err.write(`experiment: ${failures} rows failed the regression gate\n`); return 1; };
    if (options.has("--json")) { out.write(`${serialized(JSON.stringify(redactValue(answer)))}\n`); return gate(); }
    const lines: string[] = [];
    const table = (value: unknown, render: (row: unknown) => string): void => {
      if (!Array.isArray(value)) return;
      for (let i = 0; i < Math.min(value.length, 100); i++) lines.push(render(value[i]));
      if (value.length > 100) lines.push(`(${value.length - 100} more; use --json)`);
    };
    const cells = (row: unknown, keys: readonly string[]): string => keys.map((key) => cell(field(row, key))).join("  ");
    const variant = (preset: unknown): string => preset === null ? "as written" : `${cell(field(preset, "name"))} (${cell(field(preset, "id"))}@${cell(field(preset, "version"))})`;
    if (verb === "list") {
      table(field(answer, "experiments"), (row) => cells(row, ["id", "name", "status", "createdAt"]));
      if (!lines.length) lines.push("(no experiments)");
    } else if (verb === "get") {
      const dsVersion = field(answer, "datasetVersion");
      const versionTag = typeof dsVersion === "number" ? `  datasetVersion: v${dsVersion}` : "";
      lines.push(cells(answer, ["id", "name", "status", "createdAt"]), `dataset: ${cell(field(answer, "dataset"))}${versionTag}  entry: ${cell(field(answer, "entryId"))}`,
        `variant: ${variant(field(answer, "preset"))}`, `done: ${cell(field(answer, "done"))}/${cell(field(answer, "total"))}  score: ${cell(field(answer, "score"))}  passed: ${cell(field(answer, "passed"))}`,
        "CASE  STATUS  SCORE  PASSED  RUN  ERROR");
      table(field(answer, "results"), (row) => cells(row, ["rowId", "status", "score", "passed", "runId", "error"]));
      if (field(answer, "problem") !== null) lines.push(`problem: ${cell(field(answer, "problem"))}`);
    } else {
      lines.push(`${cell(field(answer, "candidateId"))} vs ${cell(field(answer, "baselineId"))}: ${cell(field(answer, "verdict"))}`,
        cell(field(answer, "summary")), directionCounts(field(answer, "rows"), cell), `baseline variant: ${variant(field(answer, "baselinePreset"))}  candidate variant: ${variant(field(answer, "candidatePreset"))}`);
      if (field(answer, "withinNoise") === true) {
        const reason = field(field(answer, "noise"), "reason");
        lines.push(`noise: within noise${typeof reason === "string" ? ` (${cell(reason)})` : ""}`);
      }
      const metricsLine = formatMetricsSummaryLine(field(answer, "metrics"), cell);
      if (metricsLine !== undefined) lines.push(metricsLine);
      lines.push("CASE  BASE SCORE  CANDIDATE SCORE  BASE PASSED  CANDIDATE PASSED  DIRECTION");
      table(field(answer, "rows"), (row) => [field(row, "rowId"), field(field(row, "baseline"), "score"), field(field(row, "candidate"), "score"),
        field(field(row, "baseline"), "passed"), field(field(row, "candidate"), "passed"), field(row, "direction")].map(cell).join("  "));
      lines.push("METRIC  FROM  TO  DELTA  DIRECTION");
      table(field(answer, "changes"), (row) => cells(row, ["metric", "from", "to", "delta", "direction"]));
    }
    out.write(`${redact(lines.join("\n"))}\n`);
    return gate();
  } catch (error) {
    err.write(`experiment: ${error instanceof UsageError || error instanceof ResponseError || error instanceof BearerKeyCollision ? error.message : "Request failed, timed out, returned invalid JSON, or token file could not be read."}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}
