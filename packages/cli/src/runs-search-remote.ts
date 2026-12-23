import { readFile } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { activeProfileConnection, bearerSource, hasRunConnectionFlag, jsonLine, request, selectPair, serverUrl, RemoteError, UsageError, type ConnectionTier } from "./runs-remote.js";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { maskEchoedValue } from "./environment-variable-name.js";
import { ownField, regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
import { pathSegment } from "./path-segment.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";
import { isUnreadableTokenFile, unreadableTokenFileMessage } from "./token-file-read.js";
import { holds, needsOf, parseQuery, QueryError, type ParsedQuery, type QueryNode, type RunFacts } from "./runs-query.js";

/**
 * `omega runs search <query> --server <url> --token-file <path>`: one query over the runs a Studio server lists.
 * (Without a connection, `omega runs search "<question>"` stays the local run-store search of runs-search.ts.)
 *
 * The server's run list filters only by status and by feedback key/value, so those terms are pushed down; the run's entry,
 * thread and creation time come with every list row and are judged on the client with no further request; cost, tokens,
 * duration, tools, models and error text need the run's trace tree, and feedback scores need its feedback items, each read
 * at most once per run that survived the cheaper terms, with bounded concurrency. No server route is added.
 */
export const RUNS_SEARCH_REMOTE_USAGE =
  "omega runs search <query> (--server <url> --token-file <path> | --remote) [--limit <n>] [--max-scan <n>] [--concurrency <n>] [--json | --csv | --ids] [--explain] [--timeout <s>]";

export const RUNS_SEARCH_REMOTE_HELP = [
  "search with a connection (--server and --token-file, or --remote for OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE or the active profile) runs a query over the runs a Studio server lists; without one it is the local run-store question search, which prints a one-line hint on stderr when its question parses as a server query with a field term. Read-only.",
  "Query: terms joined by spaces mean AND; (a OR b) groups alternatives, OR only inside parentheses; a leading - negates a term or group. Fields: status:<s>, entry:<id|glob> (a run with no entry id is matched by its workflow id), since:<2h|7d|ISO> and until:<...>, cost>N, tokens>N, duration>5s (also <, >=, <=), tool:<name|glob>, model:<name|glob>, feedback:<key> or feedback:<key>=<value>, score(<key>)>=0.8, error:\"text\" and thread:<id>. A bare quoted string means error:, a case-insensitive substring of a failed step's or tool call's error. Globs take * and ? only. At most 2000 characters, 50 terms, depth 8; a parse error exits 2 and names its column.",
  "The server's run list filters only by status and by feedback key and value: those top-level terms go to the server, entry, thread, since and until are judged on the list rows, and cost, tokens, duration, tool, model, error and score read each surviving run's trace tree or feedback once (--concurrency at a time). Runs are read newest first up to --max-scan; a search that stops at --max-scan or --limit says so and never implies completeness. A run whose detail cannot be read is named once on stderr and is not matched, and the result then says it may be missing matches (--json: complete false, unreadable N).",
  "Examples:omega runs search 'status:failed since:7d' --server <url> --token-file <path>; omega runs search '(status:failed OR status:cancelled) entry:billing-*' --remote; omega runs search 'cost>0.5 duration>30s' --remote --json; omega runs search 'tool:search_web \"timeout\"' --remote --ids; omega runs search 'feedback:quality=bad -thread:th-1' --remote --csv; omega runs search 'status:failed tool:x score(quality)<0.5' --remote --explain.",
  "Exit codes for a server search: 0 matches (or --explain), 1 no match over a complete scan, 2 usage or parse error, 3 server unreachable or unreadable, or no match over an incomplete scan (a run could not be read, or the scan stopped at --max-scan)."
].join("\n");
/** The one stderr line a local `omega runs search` prints when its question parses as a server query with a field term. */
export const SERVER_QUERY_HINT = "This looks like a server query; add --remote (or --server/--token-file) to search a Studio server.";
/** The local search's options that take a value (runs-search.ts parse), so a value is never read as the question. */
const LOCAL_VALUE_FLAGS = ["--limit", "--status", "--since", "--run-store", "--until", "--agent", "--error"];

function hasFieldTerm(nodes: readonly QueryNode[]): boolean {
  // A bare quoted string (`"timeout"`, `-"timeout"`) is the error: shorthand, not a field term.
  return nodes.some((node) => (node.type === "group" ? node.alternatives.some(hasFieldTerm) : !regExpTest(/^-?"/, node.source)));
}

/**
 * Whether the local search's one question parses as a server query with at least one field term (status:, cost>, since:, …).
 * Advisory only: it reads no clock, file or network, and any failure answers false, so the local search is unchanged.
 */
export function looksLikeServerQuery(args: readonly string[]): boolean {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) positional.push(arg);
    else if (LOCAL_VALUE_FLAGS.includes(arg)) i++;
  }
  if (positional.length !== 1) return false;
  try { return hasFieldTerm(parseQuery(positional[0]!, 0).nodes); } catch { return false; }
}

const CAP = 1048576;
const LIMIT_DEFAULT = 50, LIMIT_MAX = 1000, SCAN_DEFAULT = 5000, SCAN_MAX = 50000, CONCURRENCY_DEFAULT = 4, CONCURRENCY_MAX = 16;
const TIMEOUT_DEFAULT = 30, TIMEOUT_MAX = 3600, PAGE_MAX = 1000, FEEDBACK_PAGE = 200, FEEDBACK_PAGES_MAX = 6, TREE_NODES_MAX = 100000;
const FLAGS = ["--limit", "--max-scan", "--concurrency", "--json", "--csv", "--ids", "--explain", "--timeout", "--server", "--token-file", "--remote"];
const SWITCHES = ["--json", "--csv", "--ids", "--explain", "--remote"];
const ROW_ID = /^[\x21-\x7e]{1,256}(?![\s\S])/;
const SOURCE_FORM = /^[A-Za-z0-9._~+\/-]{20,}=*(?![\s\S])/;

export interface RunsSearchIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly signal?: AbortSignal;
  /** The clock for relative `since:`/`until:`; defaults to Date.now. */
  readonly now?: () => number;
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined; }
function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }
function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function usage(ok: unknown, message: string): asserts ok { if (!ok) throw new UsageError(message); }

interface Options {
  readonly query: string; readonly limit: number; readonly maxScan: number; readonly concurrency: number; readonly timeoutS: number;
  readonly format: "table" | "json" | "csv" | "ids"; readonly explain: boolean; readonly flagged: boolean;
  readonly server: string | undefined; readonly tokenFile: string | undefined;
}

function boundedInteger(text: string | undefined, flag: string, min: number, max: number, fallback: number): number {
  if (text === undefined) return fallback;
  usage(regExpTest(/^\d{1,9}(?![\s\S])/, text) && Number(text) >= min && Number(text) <= max, `${flag} must be an integer from ${min} to ${max}.`);
  return Number(text);
}

/** Only `--name` words that are known flags are options, so a query may start with "-" (negation). */
function parseArgs(args: readonly string[]): Options {
  const values = new Map<string, string>(), positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    // The typed word is masked whole (secret shapes and saved keys) before it is cut, as runs-command.ts echoes a value.
    usage(FLAGS.includes(arg), `Unknown option ${cutForDisplay(printable(maskEchoedValue(arg)), 60)}.`);
    usage(!values.has(arg), `${arg} was given more than once.`);
    if (SWITCHES.includes(arg)) { values.set(arg, "true"); continue; }
    const value = args[++i];
    usage(value !== undefined && value.length > 0 && !value.startsWith("--"), `Missing value for ${arg}.`);
    values.set(arg, value);
  }
  usage(positional.length === 1, positional.length === 0 ? "Give one query, such as: omega runs search 'status:failed since:7d' --server <url> --token-file <path>." : "Give the query as one quoted argument.");
  const formats = ["--json", "--csv", "--ids"].filter((flag) => values.has(flag));
  usage(formats.length <= 1, "Choose one of --json, --csv or --ids.");
  const format = formats[0] === "--json" ? "json" : formats[0] === "--csv" ? "csv" : formats[0] === "--ids" ? "ids" : "table";
  return {
    query: positional[0]!, format, explain: values.has("--explain"),
    limit: boundedInteger(values.get("--limit"), "--limit", 1, LIMIT_MAX, LIMIT_DEFAULT),
    maxScan: boundedInteger(values.get("--max-scan"), "--max-scan", 1, SCAN_MAX, SCAN_DEFAULT),
    concurrency: boundedInteger(values.get("--concurrency"), "--concurrency", 1, CONCURRENCY_MAX, CONCURRENCY_DEFAULT),
    timeoutS: boundedInteger(values.get("--timeout"), "--timeout", 1, TIMEOUT_MAX, TIMEOUT_DEFAULT),
    flagged: hasRunConnectionFlag(args), server: values.get("--server"), tokenFile: values.get("--token-file")
  };
}

/** Which top-level terms the server filters, and which run on the client at which depth. */
export interface SearchPlan {
  readonly statuses: readonly string[] | undefined;
  readonly feedbackKey: string | undefined;
  readonly feedbackValue: string | undefined;
  /** Judged from the list row alone. */
  readonly listNodes: readonly QueryNode[];
  /** Judged from the run's trace tree and/or feedback items. */
  readonly detailNodes: readonly QueryNode[];
  readonly needsTree: boolean;
  readonly needsFeedback: boolean;
  readonly serverFilters: readonly string[];
}

/** Only an un-negated top-level term can be pushed: under `-` or `OR` the list would drop runs the query keeps. */
export function planSearch(query: ParsedQuery): SearchPlan {
  let statuses: string[] | undefined, feedbackKey: string | undefined, feedbackValue: string | undefined;
  const listNodes: QueryNode[] = [], detailNodes: QueryNode[] = [], needs = { tree: false, feedback: false };
  for (const node of query.nodes) {
    if (!node.negated) {
      if (statuses === undefined) {
        const only = node.type === "term" ? [node] : node.alternatives.every((alt) => alt.length === 1) ? node.alternatives.map((alt) => alt[0]!) : [];
        if (only.length > 0 && only.every((item) => item.type === "term" && !item.negated && item.term.kind === "status")) {
          statuses = [...new Set(only.map((item) => (item.type === "term" && item.term.kind === "status" ? item.term.value : "")))];
          continue;
        }
      }
      if (feedbackKey === undefined && node.type === "term" && node.term.kind === "feedback") {
        feedbackKey = node.term.key; feedbackValue = node.term.value;
        continue;
      }
    }
    const wanted = needsOf(node);
    if (wanted.tree || wanted.feedback) {
      detailNodes.push(node); needs.tree ||= wanted.tree; needs.feedback ||= wanted.feedback;
    } else listNodes.push(node);
  }
  return { statuses, feedbackKey, feedbackValue, listNodes, detailNodes, needsTree: needs.tree, needsFeedback: needs.feedback,
    serverFilters: [...(statuses === undefined ? [] : [`status=${statuses.join(",")}`]), ...(feedbackKey === undefined ? [] : [`feedbackKey=${feedbackKey}`]),
      ...(feedbackValue === undefined ? [] : [`feedbackValue=${feedbackValue}`])] };
}

interface Row { readonly id: string; readonly status: string; readonly entry: string | null; readonly thread: string | null; readonly createdAt: string; readonly updatedAt: string; readonly createdAtMs: number }
type Tree = NonNullable<RunFacts["tree"]>
interface Feedback { readonly key: string; readonly score: number | boolean | null; readonly valueText: string | null }
interface Found extends Row { readonly tree: Tree | undefined }

function nullableText(value: unknown): string | null | undefined {
  return value === null ? null : typeof value === "string" && value.length > 0 && value.length <= 4096 ? value : undefined;
}
function listRow(value: unknown): Row {
  const id = field(value, "id"), status = field(value, "status"), created = field(value, "createdAt"), updated = field(value, "updatedAt");
  const entry = nullableText(field(value, "entryId")), thread = nullableText(field(value, "threadId")), workflow = field(value, "workflowId");
  const createdAtMs = typeof created === "string" ? Date.parse(created) : Number.NaN;
  if (typeof id !== "string" || !regExpTest(ROW_ID, id) || typeof status !== "string" || typeof updated !== "string" || typeof created !== "string"
    || !Number.isFinite(createdAtMs) || entry === undefined || thread === undefined || typeof workflow !== "string") throw new RemoteError("The server's run list has an unexpected shape.");
  return { id, status, entry: entry ?? workflow, thread, createdAt: created, updatedAt: updated, createdAtMs };
}
function listPage(answer: unknown): { rows: Row[]; nextOffset: number | null } {
  const runs = field(answer, "runs"), next = field(answer, "nextOffset");
  if (!Array.isArray(runs) || runs.length > PAGE_MAX || !(next === null || (typeof next === "number" && Number.isSafeInteger(next) && next > 0))) {
    throw new RemoteError("The server's run list has an unexpected shape.");
  }
  return { rows: runs.map(listRow), nextOffset: next };
}
function treeOf(answer: unknown, id: string): Tree {
  const tokens = field(field(answer, "tokens"), "total"), usd = field(field(answer, "cost"), "usd"), wall = field(answer, "wallMs"), nodes = field(answer, "nodes");
  if (field(answer, "runId") !== id || !finite(tokens) || !(usd === null || finite(usd)) || !finite(wall) || !Array.isArray(nodes) || nodes.length > TREE_NODES_MAX) {
    throw new RemoteError("The run's trace tree has an unexpected shape.");
  }
  const tools = new Set<string>(), models = new Set<string>(), errors: string[] = [];
  for (const node of nodes) {
    const kind = field(node, "kind"), call = field(node, "call");
    if (kind === "tool" && typeof field(call, "toolName") === "string") {
      tools.add(field(call, "toolName") as string);
      const error = field(call, "error");
      if (typeof error === "string" && error.length > 0) errors.push(error);
    } else if (kind === "model" && typeof field(call, "model") === "string") models.add(field(call, "model") as string);
    else if (kind === "step") {
      const error = field(node, "error");
      if (typeof error === "string" && error.length > 0) errors.push(error);
    }
  }
  return { tokens, costUsd: usd, durationMs: wall, tools: [...tools], models: [...models], errors };
}
function feedbackPage(answer: unknown): { items: Feedback[]; next: string | null } {
  const items = field(answer, "feedback"), next = field(answer, "nextCursor");
  if (!Array.isArray(items) || items.length > FEEDBACK_PAGE || !(next === null || (typeof next === "string" && next.length > 0 && next.length <= 4096))) {
    throw new RemoteError("The run's feedback has an unexpected shape.");
  }
  return { next, items: items.map((item) => {
    const key = field(item, "key"), score = field(item, "score"), value = field(item, "value");
    if (typeof key !== "string" || !(score === null || typeof score === "boolean" || finite(score) || typeof score === "number")
      || !(value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")) throw new RemoteError("The run's feedback has an unexpected shape.");
    return { key, score: score as number | boolean | null, valueText: value === null ? null : String(value) };
  }) };
}

export interface SearchOutcome {
  readonly found: readonly Found[]; readonly scanned: number; readonly unreadable: readonly string[];
  readonly stoppedBy: "limit" | "max-scan" | null;
}

function csvCell(text: string): string {
  const guarded = text.length > 0 && "=+-@\t\r".includes(text.charAt(0)) ? `'${text}` : text;
  return regExpTest(/[",\r\n]/u, guarded) ? `"${regExpReplace(guarded, /"/g, "\"\"")}"` : guarded;
}
function cost(value: number | null | undefined): string { return value === null || value === undefined ? "-" : `$${Number(value.toFixed(6))}`; }
function span(ms: number | undefined): string {
  return ms === undefined ? "-" : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${Number((ms / 1000).toFixed(1))}s` : `${Number((ms / 60000).toFixed(1))}m`;
}
function firstLine(text: string): string {
  const at = regExpExec(/[\r\n]/u, text)?.index;
  return at === undefined ? text : cutForDisplay(text, at);
}

/**
 * Runs the search. Exit codes: 0 matches (or --explain), 1 no match over a complete scan, 2 usage or parse error, 3 server
 * unreachable or unreadable, or no match over an incomplete scan (a run could not be read, or the scan stopped at --max-scan).
 */
export async function runsSearchRemote(args: readonly string[], io: RunsSearchIo): Promise<number> {
  let spellings: readonly string[] = [], bearer: RegExp | undefined, bearerAll: RegExp | undefined;
  const redact = (s: string) => bearerAll ? regExpReplace(maskKnownSecretSpellings(s, spellings), bearerAll, "[redacted]") : s;
  const human = (s: string, width = 320) => cutForDisplay(printable(maskForDisplay(redact(s))), width);
  const emit = (out: string) => {
    if (bearer && regExpTest(bearer, out)) throw new RemoteError("Search output withheld: it would contain the bearer token.");
    if (Buffer.byteLength(out, "utf8") > CAP) throw new RemoteError("Search output exceeds 1 MiB; nothing was written.");
    io.stdout(out);
  };
  try {
    const options = parseArgs(args);
    let parsed: ParsedQuery;
    try { parsed = parseQuery(options.query, (io.now ?? Date.now)()); }
    catch (error) { if (error instanceof QueryError) throw new UsageError(error.message); throw error; }
    const plan = planSearch(parsed);
    const describe = (nodes: readonly QueryNode[]) => nodes.map((node) => human(node.source, 120));
    if (options.explain) {
      const detail = [plan.needsTree ? "trace-tree" : undefined, plan.needsFeedback ? "feedback" : undefined].filter((item): item is string => item !== undefined);
      const reads = plan.detailNodes.length === 0 ? "none: every term is answered by the list" : `up to ${detail.length} per candidate run (${detail.join(" + ")}), only for runs that pass the list-level terms, at most ${options.maxScan} candidates`;
      if (options.format === "json") {
        emit(jsonLine({ query: parsed.source, serverFilters: plan.serverFilters, clientFilters: { list: describe(plan.listNodes), detail: describe(plan.detailNodes) }, detailReads: reads }, "", redact));
      } else {
        emit([`query: ${human(parsed.source, 2000)} (${parsed.termCount} terms)`,
          `server filters: ${plan.serverFilters.length === 0 ? "none" : plan.serverFilters.map((item) => human(item)).join(" ")}`,
          `client filters (list rows): ${plan.listNodes.length === 0 ? "none" : describe(plan.listNodes).join("  ")}`,
          `client filters (run detail): ${plan.detailNodes.length === 0 ? "none" : describe(plan.detailNodes).join("  ")}`,
          `detail reads: ${reads}`, "no runs were read (--explain)", ""].join("\n"));
      }
      return 0;
    }

    const envServer = env("OMEGA_RUNS_SERVER"), envFile = env("OMEGA_RUNS_TOKEN_FILE");
    let connection: ReturnType<typeof activeProfileConnection>["connection"], profileHomes: ReturnType<typeof activeProfileConnection>["profileHomes"] = [];
    if (!options.flagged && envServer === undefined) ({ connection, profileHomes } = activeProfileConnection(envFile === undefined));
    const profileServer = connection !== undefined && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined;
    usage(options.flagged || envServer !== undefined || profileServer !== undefined,
      "No server: supply --server and --token-file, or OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, or an active profile with a studioServer and tokenFile.");
    const tiers: ConnectionTier[] = options.flagged ? [{ source: "flags", server: options.server, file: options.tokenFile }]
      : envServer !== undefined ? [{ source: "environment", server: envServer, file: envFile }]
        : [{ source: "environment", server: envServer, file: envFile },
          { source: "profile", server: profileServer, file: connection !== undefined && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined }];
    const { raw, tokenFile, source } = selectPair(tiers, false);
    const url = serverUrl(raw);
    let token: string;
    try { token = (source === "profile" ? await readProfileTokenFile(tokenFile, { profileHomes }) : await readFile(tokenFile, "utf8")).trim(); }
    catch (error) {
      if (error instanceof ProfileTokenFileError) throw new UsageError(error.message);
      if (source !== "profile" && isUnreadableTokenFile(error)) throw new UsageError(unreadableTokenFileMessage(source === "flags" ? "--token-file" : "OMEGA_RUNS_TOKEN_FILE"));
      throw error;
    }
    usage(regExpTest(SOURCE_FORM, token), "Token file must contain one RFC 6750 bearer token of at least 20 characters.");
    spellings = secretValueSpellings([token]);
    bearer = new RegExp(bearerSource(token)); bearerAll = new RegExp(bearer.source, "g");
    const base = regExpReplace(regExpReplace(url.pathname, /\/+$/, ""), /\/studio\/v1$/, "");
    const get = (path: string, params: Record<string, string>, noun: string): Promise<unknown> => {
      const target = new URL(url.href);
      target.pathname = `${base}/studio/v1/${path}`; target.search = "";
      for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
      return request(target, token, { noun, timeoutMs: options.timeoutS * 1000, ...(io.signal === undefined ? {} : { signal: io.signal }) });
    };

    const outcome = await scan(options, plan, get);
    const { found, scanned, unreadable, stoppedBy } = outcome;
    const truncated = stoppedBy !== null;
    // One completeness value drives the note, --json `complete` and the exit code: a stop or an unreadable run means
    // runs went unsearched, so "no match" cannot be claimed (exit 3, not 1).
    const complete = stoppedBy === null && unreadable.length === 0;
    const clientFilters = [...describe(plan.listNodes), ...describe(plan.detailNodes)];
    const serverText = plan.serverFilters.length === 0 ? "none" : plan.serverFilters.map((item) => human(item)).join(" ");
    // The scanned count is the runs examined, each once (a run the list shifted onto a later page is not counted again).
    const notes = [stoppedBy === "limit" ? `Stopped at --limit ${options.limit}: more runs may match.`
      : stoppedBy === "max-scan" ? `Stopped at --max-scan ${options.maxScan} after searching ${scanned} runs, newest first; older runs were not searched.` : undefined,
    unreadable.length === 0 ? undefined : `${unreadable.length} run${unreadable.length === 1 ? "" : "s"} could not be read; the result may be missing matches.`]
      .filter((item): item is string => item !== undefined);
    const note = complete ? "Every run the server listed was searched." : notes.join(" ");
    const footer = `${found.length} matches of ${scanned} scanned (server filters: ${serverText}; client filters: ${clientFilters.length === 0 ? "none" : clientFilters.join("  ")})`;
    if (unreadable.length > 0) {
      io.stderr(`warning: ${unreadable.length} run${unreadable.length === 1 ? "" : "s"} could not be read and ${unreadable.length === 1 ? "was" : "were"} not matched: ${unreadable.filter((_, index) => index < 5).map((id) => human(id, 80)).join(", ")}${unreadable.length > 5 ? ", …" : ""}.\n`);
    }
    const view = found.map((run) => ({ id: run.id, entry: run.entry, thread: run.thread, status: run.status, createdAt: run.createdAt, updatedAt: run.updatedAt,
      durationMs: run.tree?.durationMs ?? null, tokens: run.tree?.tokens ?? null, costUsd: run.tree?.costUsd ?? null,
      error: run.tree === undefined || run.tree.errors.length === 0 ? null : cutForDisplay(firstLine(run.tree.errors[0]!), 500) }));
    if (options.format === "json") {
      emit(jsonLine({ query: parsed.source, serverFilters: plan.serverFilters, clientFilters, scanned, matched: found.length, truncated, stoppedBy, complete, unreadable: unreadable.length, runs: view }, token, redact));
    } else if (options.format === "ids") {
      emit(view.map((run) => `${run.id}\n`).join(""));
      if (!complete) io.stderr(`${human(note)}\n`);
    } else if (options.format === "csv") {
      const header = ["id", "entry", "thread", "status", "created", "updated", "duration_ms", "tokens", "cost_usd", "error"];
      const cells = (run: (typeof view)[number]) => [run.id, run.entry ?? "", run.thread ?? "", run.status, run.createdAt, run.updatedAt,
        run.durationMs === null ? "" : String(run.durationMs), run.tokens === null ? "" : String(run.tokens), run.costUsd === null ? "" : String(run.costUsd), run.error ?? ""];
      emit([header, ...view.map(cells)].map((row) => row.map((cell) => csvCell(human(cell, 2000))).join(",")).join("\r\n") + "\r\n");
      io.stderr(`${human(footer, 600)}\n${human(note)}\n`);
    } else {
      const rows = [["ID", "ENTRY", "STATUS", "CREATED", "DURATION", "TOKENS", "COST", "ERROR"], ...view.map((run) => [
        human(run.id, 40), human(run.entry ?? "-", 28), human(run.status, 14), human(run.createdAt, 24), span(run.durationMs ?? undefined),
        run.tokens === null ? "-" : String(run.tokens), cost(run.costUsd), run.error === null ? "-" : human(run.error, 60)])];
      const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
      const lines = rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join("  ").trimEnd());
      emit(`${found.length === 0 ? "" : `${lines.join("\n")}\n`}${human(footer, 600)}\n${human(note)}\n`);
    }
    return found.length > 0 ? 0 : complete ? 1 : 3;
  } catch (error) {
    if (io.signal?.aborted === true) return 130;
    const usageError = error instanceof UsageError;
    const message = usageError || error instanceof RemoteError ? error.message : "Run request failed, timed out, or returned invalid JSON; check the connection and token file.";
    io.stderr(`error: ${human(message, 600)}\n`);
    return usageError ? 2 : 3;
  }
}

type Get = (path: string, params: Record<string, string>, noun: string) => Promise<unknown>;

async function scan(options: Options, plan: SearchPlan, get: Get): Promise<SearchOutcome> {
  const found: Found[] = [], unreadable: string[] = [];
  let offset = 0, scanned = 0;
  const seenIds = new Set<string>();
  const readDetail = async (row: Row): Promise<RunFacts | undefined> => {
    try {
      const tree = plan.needsTree ? treeOf(await get(`runs/${pathSegment(row.id)}/trace-tree`, {}, "Run trace tree"), row.id) : undefined;
      let feedback: Feedback[] | undefined;
      if (plan.needsFeedback) {
        feedback = [];
        let cursor: string | undefined;
        for (let pages = 0; ; pages++) {
          if (pages >= FEEDBACK_PAGES_MAX) throw new RemoteError("The run has too much feedback to read.");
          const page = feedbackPage(await get(`runs/${pathSegment(row.id)}/feedback`, { limit: String(FEEDBACK_PAGE), ...(cursor === undefined ? {} : { cursor }) }, "Run feedback"));
          feedback.push(...page.items);
          if (page.next === null) break;
          cursor = page.next;
        }
      }
      return { status: row.status, entry: row.entry, thread: row.thread, createdAtMs: row.createdAtMs,
        ...(tree === undefined ? {} : { tree }),
        ...(feedback === undefined ? {} : { feedback }) };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error; // Ctrl-C ends the search; any other failure leaves this one run unreadable.
      return undefined;
    }
  };
  for (;;) {
    const want = Math.min(PAGE_MAX, options.maxScan - scanned);
    const answer = await get("runs", { limit: String(want), offset: String(offset),
      ...(plan.statuses === undefined ? {} : { status: plan.statuses.join(",") }),
      ...(plan.feedbackKey === undefined ? {} : { feedbackKey: plan.feedbackKey }),
      ...(plan.feedbackValue === undefined ? {} : { feedbackValue: plan.feedbackValue }) }, "Run list");
    const { rows: listed, nextOffset } = listPage(answer);
    // Runs created during the scan shift later pages; a run already examined is not examined or counted again.
    const rows = listed.filter((row) => !seenIds.has(row.id));
    for (const row of rows) seenIds.add(row.id);
    if (listed.length > want) throw new RemoteError("The server's run list has an unexpected shape.");
    if (nextOffset !== null && (listed.length === 0 || nextOffset <= offset)) throw new RemoteError("The server's run list does not advance.");
    const base = scanned;
    const finish = (examined: number): SearchOutcome | undefined => {
      scanned = base + examined;
      if (found.length < options.limit) return undefined;
      return { found, scanned, unreadable, stoppedBy: examined === rows.length && nextOffset === null ? null : "limit" };
    };
    let pending: { row: Row; index: number }[] = [];
    const flush = async (): Promise<SearchOutcome | undefined> => {
      const batch = pending; pending = [];
      const facts = await Promise.all(batch.map((item) => readDetail(item.row)));
      for (let k = 0; k < batch.length; k++) {
        const { row, index } = batch[k]!, detail = facts[k];
        if (detail === undefined) { unreadable.push(row.id); continue; }
        if (plan.detailNodes.every((node) => holds(node, detail))) {
          found.push({ ...row, tree: detail.tree });
          const done = finish(index + 1);
          if (done !== undefined) return done;
        }
      }
      return undefined;
    };
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      const facts: RunFacts = { status: row.status, entry: row.entry, thread: row.thread, createdAtMs: row.createdAtMs };
      if (!plan.listNodes.every((node) => holds(node, facts))) continue;
      if (plan.detailNodes.length === 0) {
        found.push({ ...row, tree: undefined });
        const done = finish(index + 1);
        if (done !== undefined) return done;
        continue;
      }
      pending.push({ row, index });
      if (pending.length >= options.concurrency) { const done = await flush(); if (done !== undefined) return done; }
    }
    const done = await flush();
    if (done !== undefined) return done;
    scanned = base + rows.length;
    if (nextOffset === null) return { found, scanned, unreadable, stoppedBy: null };
    if (scanned >= options.maxScan) return { found, scanned, unreadable, stoppedBy: "max-scan" };
    offset = nextOffset;
  }
}
