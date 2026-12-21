import { open } from "node:fs/promises";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import {
  DurableRunController, isDurableRunRecord, summarizeDurableRun,
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry,
  type DurableRunRecord,
  type DurableRunStatus,
  type DurableRunStore
} from "@omega/core";
import { withDurableRunStore } from "./run-stores.js";
import { runsDetailLines, runsReason } from "./runs-reason.js";
import { channelRoleLine, channelRoleListLine } from "./run-channel-role.js";
import { RUNS_COST_USAGE, runsCostCommand } from "./runs-cost.js";
import { RUNS_STATS_USAGE, runsStatsCommand } from "./runs-stats.js";
import { RUNS_SEARCH_USAGE, runsSearchCommand } from "./runs-search.js";
import { looksLikeServerQuery, RUNS_SEARCH_REMOTE_HELP, RUNS_SEARCH_REMOTE_USAGE, runsSearchRemote, SERVER_QUERY_HINT } from "./runs-search-remote.js";
import { hasRunConnectionFlag, runsRemoteCommand } from "./runs-remote.js";
import { RUNS_EVALUATE_USAGE, RUNS_EVALUATE_VERBS, runsEvaluateCommand } from "./runs-evaluate.js";
import { RUNS_WATCH_USAGE, runsWatchCommand } from "./runs-watch.js";
import { RUNS_DIFF_USAGE, runsDiffCommand } from "./runs-diff.js";
import { RUNS_COMPARE_USAGE, runsCompareCommand } from "./runs-compare.js";
import { RUNS_FEEDBACK_USAGE, runsFeedbackCommand } from "./runs-feedback.js";
import { RUNS_MEMORY_USAGE, runsMemoryCommand } from "./runs-memory.js";
import { RUNS_STATE_USAGE, RUNS_STATE_VERBS, runsStateCommand } from "./runs-state.js";
import { maskProjectAuth, outsideProjectAuth, PROJECT_AUTH_FLAG, ProjectAuthUsageError, takeProjectAuthFlag, withProjectAuth } from "./runs-project-auth.js";

/**
 * `omega runs list|export|get|pause|resume|cancel` — the operator verbs over a durable run store that the
 * SDK's `DurableRunController` already had. `omega run --durable --queued` queues and `omega worker`
 * drains; these inspect and steer what sits in between.
 *
 * `resume` puts a paused or waiting run back in the queue for the next `omega worker`; it does not run
 * it here, because this command builds no model provider. Exit codes: 0 ok, 1 no such run or a
 * transition the run's status does not allow, 2 a usage error.
 */
export interface RunsCommandIo {
  readonly stdout?: (text: string) => void;
  /** Remote-run diagnostics; defaults to process.stderr. */
  readonly stderr?: (text: string) => void;
  /** Ends a remote join or stream early, as Ctrl-C does; defaults to the process's SIGINT. */
  readonly signal?: AbortSignal;
  /** The width list rows are cut to; defaults to the terminal's columns, or 80 when stdout is not a terminal. */
  readonly columns?: number;
}

/** Remote verbs with no local counterpart; cancel is remote only with an explicit connection. */
const REMOTE_ONLY = ["create", "join", "stream", "rerun", "steer"];

const STATUSES: readonly DurableRunStatus[] = ["queued", "running", "paused", "waiting_for_input", "succeeded", "failed", "cancelled"];
const DEFAULT_STORE = ".omega/runs.json";
const DONE: Readonly<Record<string, string>> = { pause: "paused", resume: "re-queued", cancel: "cancelled" };

export const RUNS_COMMAND_USAGE = [
  RUNS_SEARCH_USAGE,
  RUNS_SEARCH_REMOTE_USAGE,
  RUNS_COST_USAGE,
  RUNS_STATS_USAGE,
  "omega runs list [--run-store .omega/runs.json|.omega/runs.sqlite] [--status queued|running|paused|waiting_for_input|succeeded|failed|cancelled] [--since <ISO date|timestamp>] [--until <ISO date|timestamp>] [--agent <id or name>] [--model <id>] [--error] [--limit <n>] [--offset <n>] [--json]",
  "omega runs export [--run-store <path>] [--status <s>] [--since <ISO date|timestamp>] [--until <ISO date|timestamp>] [--agent <id or name>] [--model <id>] [--error] [--chat] [--limit <n>] [--offset <n>] [--out <file>] [--format jsonl|csv]",
  "omega runs get <runId> [--run-store <path>] [--json]",
  "omega runs pause <runId> [--reason <text>] [--run-store <path>] [--json]",
  "omega runs resume <runId> [--reason <text>] [--run-store <path>] [--json]",
  "omega runs cancel <runId> [--reason <text>] [--run-store <path>] [--json]",
  "omega runs list [--server <url> --token-file <path> [--project-auth-file <path>]] [--limit <n>] [--status <s>] [--json]",
  "omega runs list --filter '<expr>' [--status <s>] [--limit <n>] [--max-scan <n>] [--concurrency <n>] [--timeout <s>] [--json | --ids] [--server <url> --token-file <path> [--project-auth-file <path>]]",
  "omega runs get <runId> [--server <url> --token-file <path> [--project-auth-file <path>]] [--json]",
  "omega runs create --entry <id> [--input <json> | --input-file <path>] [--after-seconds <int>] [--thread <id>] [--idempotency-key <key>] [--wait [--timeout <s>]] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
  "omega runs join <runId> [--timeout <s>] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
  "omega runs stream <runId> [--max-events <n>] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
  "omega runs cancel <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]",
  "omega runs pause <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]",
  "omega runs resume <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]",
  "omega runs steer <runId> \"<message>\" --server <url> --token-file <path> [--project-auth-file <path>] [--json]",
  "omega runs rerun <runId> [--idempotency-key <key>] [--json] [--server <url> --token-file <path> [--project-auth-file <path>]]",
  RUNS_WATCH_USAGE,
  ...RUNS_DIFF_USAGE,
  ...RUNS_COMPARE_USAGE,
  ...RUNS_MEMORY_USAGE,
  ...RUNS_FEEDBACK_USAGE,
  ...RUNS_EVALUATE_USAGE,
  ...RUNS_STATE_USAGE
];

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}

function positionalId(args: readonly string[]): string | undefined {
  const value = args[1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function printable(value: string): string {
  return regExpReplace(maskEchoedValue(value), /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ");
}
function line(record: DurableRunRecord): string {
  return printable(`${record.id}  ${record.status.padEnd(17)}  ${record.agent.id}  updated ${record.updatedAt}`);
}
/** A list row: short id, status, agent, started, steps and cost, then `reason <CODE>` under a run that did not succeed (runs-reason.ts) and an indented `Channel:` line when the record carries channel role metadata. */
function listRow(record: DurableRunRecord): RunsTableRow {
  const reason = runsReason(record, summarizeDurableRun(record));
  const channel = channelRoleListLine(record);
  const started = field(record, "startedAt"), created = field(record, "createdAt");
  const note = [...(reason === null ? [] : [`  reason ${reason}`]), ...(channel === undefined ? [] : [channel])].map(printable).join("\n");
  return { id: printable(record.id), status: printable(record.status), agent: printable(record.agent.id),
    started: typeof started === "string" && started ? started : typeof created === "string" ? created : undefined,
    steps: undefined, cost: undefined, ...(note === "" ? {} : { note }) };
}
function tableWidth(io: RunsCommandIo): number {
  const columns = Object.hasOwn(io, "columns") ? io.columns : undefined;
  return typeof columns === "number" && Number.isSafeInteger(columns) && columns > 0 ? columns : terminalColumns();
}

/** Same strict calendar and timezone rule as runs-search.ts; date-only means UTC midnight. */
function filterTime(value: string, flag: string): number {
  if (!regExpTest(/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/, value)) {
    throw new Error(`${flag} needs an ISO date or timestamp with timezone.`);
  }
  const date = splitLiteral(value, "T")[0] ?? "";
  const day = new Date(`${date}T00:00:00.000Z`), time = Date.parse(value);
  if (!Number.isFinite(time) || !Number.isFinite(day.getTime()) || splitLiteral(day.toISOString(), "T")[0] !== date) {
    throw new Error(`${flag} needs a valid calendar date.`);
  }
  return time;
}
function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === null || prototype === Object.prototype) && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}
function runFilters(args: readonly string[]): (record: DurableRunRecord) => boolean {
  const options = new Map<string, string>();
  const flags = ["--since", "--until", "--agent", "--model", "--error"];
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (flags.some((name) => flag.startsWith(`${name}=`))) throw new Error("Filter options use separate values; --error takes no value.");
    if (!flags.includes(flag)) continue;
    if (options.has(flag)) throw new Error(`${flag} must not be repeated.`);
    const value = args[i + 1];
    if (flag === "--error") {
      if (value !== undefined && !value.startsWith("--")) throw new Error("--error takes no value.");
      options.set(flag, "true"); continue;
    }
    if (value === undefined || !value.trim() || value.startsWith("--")) throw new Error(`${flag} needs a value.`);
    options.set(flag, value); i++;
  }
  const since = options.has("--since") ? filterTime(options.get("--since")!, "--since") : undefined;
  const until = options.has("--until") ? filterTime(options.get("--until")!, "--until") : undefined;
  if (since !== undefined && until !== undefined && since > until) throw new Error("--since must not be after --until.");
  const agent = options.get("--agent"), model = options.get("--model");
  return (record) => {
    const started = field(record, "startedAt"), created = field(record, "createdAt");
    const time = Date.parse(typeof started === "string" && started ? started : typeof created === "string" ? created : "");
    if ((since !== undefined && !(time >= since)) || (until !== undefined && !(time < until))) return false;
    const identity = field(record, "agent"), error = field(record, "error");
    return (agent === undefined || field(identity, "id") === agent || field(identity, "name") === agent)
      && (model === undefined || field(identity, "model") === model || field(field(record, "metadata"), "model") === model)
      && (!options.has("--error") || (typeof error === "string" && error.length > 0));
  };
}

const EXPORT_COLUMNS = ["source", "id", "status", "agent_id", "agent_name", "model", "session_id", "trace_id",
  "created_at", "updated_at", "started_at", "ended_at", "error", "input", "output", "metadata"] as const;
type ExportFormat = "jsonl" | "csv";

function csvField(value: unknown): string {
  const text = value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value);
  const guarded = regExpTest(/^(?:\s*[=+\-@]|[\t\r])/, text) ? `'${text}` : text;
  return regExpTest(/[",\r\n]/, guarded) ? `"${regExpReplace(guarded, /"/g, "\"\"")}"` : guarded;
}

function exportFields(record: DurableRunRecord): unknown[] {
  const agent = record.agent, metadata = record.metadata;
  const source = metadata?.["chatSessionProtocol"] === "omega-chat-session-transcript/v0" ? "chat" : "run";
  return [source, record.id, record.status, agent.id, agent.name, agent.model, record.sessionId, record.traceId,
    record.createdAt, record.updatedAt, record.startedAt, record.endedAt, record.error, record.input, record.output, metadata];
}

async function writeExport(records: readonly DurableRunRecord[], format: ExportFormat, destination: string | undefined,
  out: (text: string) => void): Promise<void> {
  const handle = destination === undefined ? undefined : await open(destination, "wx");
  try {
    const write = async (chunk: string): Promise<void> => {
      if (handle === undefined) { out(chunk); return; }
      await handle.write(chunk, undefined, "utf8");
    };
    if (format === "csv") await write(`${EXPORT_COLUMNS.join(",")}\r\n`);
    for (const record of records) {
      if (format === "jsonl") await write(`${JSON.stringify(record)}\n`);
      else await write(`${exportFields(record).map(csvField).join(",")}\r\n`);
    }
  } finally {
    await handle?.close();
  }
}

async function readChatSessionExportRecords(storePath: string): Promise<DurableRunRecord[]> {
  const recordsPath = path.join(path.dirname(storePath), "chat-sessions.v2", "records");
  let names: string[];
  try { names = (await readdir(recordsPath)).filter((name) => name.endsWith(".json")); }
  catch { return []; }
  const records: DurableRunRecord[] = [];
  for (const name of names) {
    try {
      const value: unknown = JSON.parse(await readFile(path.join(recordsPath, name), "utf8"));
      if (isDurableRunRecord(value)) records.push(value);
    } catch { /* A concurrently written or corrupt session is not an exportable record. */ }
  }
  return records;
}

/** A controller for state changes only: pause and cancel never call the runtime, so it has no provider. */
function controllerFor(store: DurableRunStore): DurableRunController {
  return new DurableRunController({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry() }),
    trace: new InMemoryTraceSink(),
    store
  });
}

/** Back to `queued` for the next worker; `DurableRunController.resume` would also run it in this process. */
async function requeue(store: DurableRunStore, id: string, reason?: string): Promise<DurableRunRecord> {
  const record = await store.get(id);
  if (record === undefined) throw new Error(`No durable run ${id}.`);
  if (record.status !== "paused" && record.status !== "waiting_for_input") {
    throw new Error(`Durable run ${id} is ${record.status} and cannot be resumed.`);
  }
  await store.checkpoint(id, { status: "queued", reason: reason ?? "Resumed by operator." });
  return store.update(id, { status: "queued" });
}

export async function runsCommand(args: readonly string[], io: RunsCommandIo = {}): Promise<number> {
  const out = (Object.hasOwn(io, "stdout") ? io.stdout : undefined) ?? ((text: string) => void process.stdout.write(text));
  const err = (Object.hasOwn(io, "stderr") ? io.stderr : undefined) ?? ((text: string) => void process.stderr.write(text));
  // --project-auth-file is read by the connection every server-backed action shares (runs-project-auth.ts), so it is taken
  // out here, before each action parses its own options. Every line written is masked for the credential.
  let rest: readonly string[] = args, file: string | undefined;
  if (args.some((arg) => arg === PROJECT_AUTH_FLAG || arg.startsWith(`${PROJECT_AUTH_FLAG}=`))) {
    try { ({ args: rest, file } = takeProjectAuthFlag(args)); } catch (error) {
      if (!(error instanceof ProjectAuthUsageError)) throw error;
      err(`error: ${error.message}\n`); return 2;
    }
  }
  // The caller's writers run outside the credential scope: a writer that starts another command does not send this credential.
  const masked: RunsCommandIo = { ...io,
    stdout: (text: string) => { const safe = maskProjectAuth(text); outsideProjectAuth(() => out(safe)); },
    stderr: (text: string) => { const safe = maskProjectAuth(text); outsideProjectAuth(() => err(safe)); } };
  return withProjectAuth(file, () => runsAction(rest, masked, io));
}

/** `io` writes masked output; `given` is the caller's own io, which says whether stdout is the process's. */
async function runsAction(args: readonly string[], io: RunsCommandIo, given: RunsCommandIo): Promise<number> {
  // A bare `omega runs` lists recent runs as `omega runs list` does, then one hint line toward the subcommands.
  if (args.length === 0) {
    const code = await runsAction(["list"], io, given);
    if (code === 0) io.stdout!(`${BARE_RUNS_HINT}\n`);
    return code;
  }
  const out = io.stdout!, err = io.stderr!;
  const action = args[0];
  if (action === "watch" && !args.includes("--help") && !args.includes("-h")) return runsWatchCommand(args.slice(1), io);
  if (action === "diff" && !args.includes("--help") && !args.includes("-h")) return runsDiffCommand(args.slice(1), { stdout: out, stderr: err, ...(Object.hasOwn(io, "signal") && io.signal !== undefined ? { signal: io.signal } : {}) });
  if (action === "compare" && !args.includes("--help") && !args.includes("-h")) return runsCompareCommand(args.slice(1), { stdout: out, stderr: err, ...(Object.hasOwn(io, "signal") && io.signal !== undefined ? { signal: io.signal } : {}) });
  // With an explicit connection (--server/--token-file, or --remote for the environment pair or active profile) search queries a Studio server.
  if (action === "search" && !args.includes("--help") && !args.includes("-h") && (hasRunConnectionFlag(args) || args.includes("--remote"))) {
    return runsSearchRemote(args.slice(1), { stdout: out, stderr: err, ...(Object.hasOwn(io, "signal") && io.signal !== undefined ? { signal: io.signal } : {}) });
  }
  if (action !== undefined && action !== "help" && !args.includes("--help") && !args.includes("-h")) {
    if (action === "list" || action === "export" || action === "get" || action === "cancel" || REMOTE_ONLY.includes(action) || ((action === "pause" || action === "resume") && hasRunConnectionFlag(args))) {
      // Ctrl-C ends a join, a stream or a create --wait with exit 130 instead of killing the process mid-line.
      let signal = Object.hasOwn(io, "signal") ? io.signal : undefined, stop: (() => void) | undefined;
      if (signal === undefined && (action === "join" || action === "stream" || (action === "create" && args.includes("--wait")))) {
        const controller = new AbortController();
        stop = () => { controller.abort(); }; signal = controller.signal;
        process.on("SIGINT", stop);
      }
      let remote: number | undefined;
      // Writing to the process's own stdout, a stream waits for it to drain before reading on.
      const drain = Object.hasOwn(given, "stdout") && given.stdout !== undefined ? undefined : () => process.stdout.writableNeedDrain
        // Each wait removes both of its listeners when either fires, so a long stream into a slow pipe adds none per event.
        ? new Promise<void>((resolve) => {
          const done = (): void => { process.stdout.off("drain", done); signal?.removeEventListener("abort", done); resolve(); };
          process.stdout.once("drain", done); signal?.addEventListener("abort", done, { once: true });
        })
        : Promise.resolve();
      try { remote = await runsRemoteCommand(args, out, err, { ...(signal === undefined ? {} : { signal }), ...(drain === undefined ? {} : { drain }), columns: tableWidth(given) }); }
      finally { if (stop !== undefined) process.off("SIGINT", stop); }
      if (remote !== undefined) return remote;
      if (action === "list" && args.some((arg) => arg === "--filter" || arg.startsWith("--filter="))) {
        err("error: --filter reads a Studio server: supply --server and --token-file, OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, or a profile studioServer and tokenFile.\n");
        return 2;
      }
      if (action === "steer") {
        err("error: omega runs steer needs a server: supply --server and --token-file, or OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE; a profile connection is not used for a run change.\n");
        return 2;
      }
      if (action === "rerun") {
        err("error: omega runs rerun is remote-only: supply --server and --token-file, or OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE; a profile connection is never used for a run change.\n");
        return 2;
      }
      if (REMOTE_ONLY.includes(action)) {
        err(`error: omega runs ${action} is remote-only: supply --server and --token-file, OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, or a profile studioServer and tokenFile.\n`);
        return 2;
      }
    } else if (action !== "memory" && action !== "feedback" && !RUNS_EVALUATE_VERBS.includes(action) && !RUNS_STATE_VERBS.includes(action) && action !== "cost" && action !== "stats" && hasRunConnectionFlag(args)) {
      err("error: Remote runs support list, get, create, join, stream, cancel, pause, resume and rerun; export is local-only.\n");
      return 2;
    }
  }
  if (action === "memory" && !args.includes("--help") && !args.includes("-h")) return runsMemoryCommand(args.slice(1), io);
  if (action === "feedback" && !args.includes("--help") && !args.includes("-h")) return runsFeedbackCommand(args.slice(1), io);
  if (action !== undefined && RUNS_EVALUATE_VERBS.includes(action) && !args.includes("--help") && !args.includes("-h")) {
    return runsEvaluateCommand(args, { stdout: out, stderr: err, ...(Object.hasOwn(io, "signal") && io.signal !== undefined ? { signal: io.signal } : {}) });
  }
  if (RUNS_STATE_VERBS.includes(action ?? "") && !args.includes("--help") && !args.includes("-h")) return runsStateCommand(args, io);
  if (action === "search") {
    // The local question search, unchanged; a question in the server query language gets one hint (stderr) toward --remote.
    if (!args.includes("--help") && !args.includes("-h") && looksLikeServerQuery(args.slice(1))) err(`${SERVER_QUERY_HINT}\n`);
    return runsSearchCommand(args.slice(1), io);
  }
  if (action === "cost" && !args.includes("--help") && !args.includes("-h")) return runsCostCommand(args.slice(1), io);
  if (action === "stats" && !args.includes("--help") && !args.includes("-h")) return runsStatsCommand(args.slice(1), io);
  if (action === undefined || action === "help" || args.includes("--help") || args.includes("-h")) {
    out(`${RUNS_COMMAND_USAGE.join("\n")}\n\nInspect and steer durable runs in a run store (default ${DEFAULT_STORE}). Without --json, a filter or an --offset above 0, list then shows the newest omega chat sessions kept beside the store (chat-sessions.v2/), up to 10, each with the omega chat --session command that reopens it, and the trace commands when a trace.json sits beside the store. resume re-queues a run for the next omega worker. A bare omega runs lists recent runs as list does, with one hint line under the table. A list row shows a short id, status, agent, started (age), steps and cost (unknown when the run's record has none), cut to the terminal width (80 columns when stdout is not a terminal); --json keeps every field.\nFilters precede paging: --since inclusive, --until exclusive on startedAt (createdAt for unstarted runs); timestamps need a timezone. --agent matches id or name exactly; --error requires a nonempty error.\nRemote list and get read Studio runs over one matched connection: --server with --token-file, else OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE, else the active profile's studioServer and tokenFile; sources never mix. On a server with project authentication every server-backed action also sends a user credential: --project-auth-file <path> with --server and --token-file, or OMEGA_RUNS_PROJECT_AUTH_FILE with the environment pair (a profile sends none); the file holds one line, the value the project's authenticate hook reads from x-omega-project-authorization. HTTPS (HTTP only on loopback), 30 s timeout, no --run-store; remote diagnostics go to stderr. export stays local and rejects remote flags.\ncreate is remote-only: it POSTs one background run (Prefer: respond-async) of --entry with --input <json>, the run's input as JSON ('"a question"' for plain text, or '{"name": "Ada"}'), or --input-file JSON (input null when omitted), on --thread's runs when given, and prints the created run id and status. With --wait it then waits for the run to stop (--timeout, default 300 s, 1 to 86400) and prints the run's answer as plain text (an output that is not a string as JSON), and exits 0; a run that failed, was cancelled or waits for a person prints its id, status and the runs get command, and exits 1. --after-seconds delays its start: a base-10 integer from 0 to 3155760000 (the server maximum, 100 years). --idempotency-key sends an Idempotency-Key header (1 to 255 visible ASCII characters): re-running the same command with the same --idempotency-key after a timeout cannot create a second run: for 24 hours the server answers with the run the key first created, or HTTP 409 while that run is still starting (retry shortly); the same key with different input is refused with HTTP 422.\nA remote get also shows the run's totals (tokens, cost, model and tool calls) when the server answers GET /studio/v1/runs/<runId>/totals; any other answer leaves them out, and --json then has no totals. When the server sends a run's record (runRecord, omega.run-record/v1), list rows print its status, steps and cost and get prints its status, steps, tokens and cost as served (get prints its record: line in place of the totals line, and a cost the record lacks reads unknown), and --json carries runRecord.\njoin waits until the run stops (--timeout, default 300 s, 1 to 86400), prints its status, error and output, and exits 0 only when it succeeded; a failed or cancelled run, or a timeout, exits 1. stream prints each event of the run's SSE stream as one line (--json: one JSON object per event), each at most 1 MiB, up to --max-events (default 10000), and stops at studio.end; a dropped connection resumes with Last-Event-ID a few times; Ctrl-C exits 130. join and stream use the same connection order as list and get.\ncancel and rerun change a run on the server, so they go remote only with --server and --token-file, or OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, never with a profile: without them cancel is the local one, and an explicit --run-store or --reason keeps it local under the environment pair. A remote cancel sends one POST, never retried, with {"reason": <text>} when --reason is given (at most 280 printable characters on one line), and prints the run's status.\npause and resume change a run on the server only with --server and --token-file; without them (an environment pair or a profile included) they are the local ones. A remote pause sends one POST to /studio/v1/runs/<runId>/pause and a remote resume one background POST to /studio/v1/runs/<runId>/resume, each sent once (a failure is not retried), with {"reason": <text>} when --reason is given (else {}), and prints the run's status.\ncancel, pause and resume each print one more line, the control summary: "Stopped by you: <reason>", "Paused by you: <reason>" or "Resumed by you." ("Already stopped." when the run was cancelled before; a refusal's message when its status does not allow the change). With --json they add control, the omega.run-control/v1 record: the server's when it sends one, else one this command builds (locally the actor is {"kind": "user", "display": "you"}). rerun sends one background POST that replays the run's own input on its thread and entry, with --idempotency-key as for create, and prints the new run id.\nwatch follows every run on a Studio server (the same connection order as list; read-only): it polls GET /studio/v1/runs every --interval seconds (1 to 60, default 2) and prints one line per change: + a new run, ~ a status change (with duration, tokens and cost once it finished), ! a failure with its error, ? a stall (--stall-after <s>: a running run whose updatedAt has not advanced). --status (repeatable) filters on the server and --agent matches an entry id on the client; the server has no project filter, so --project is refused. --once prints the current runs and exits; --until <s> watches that long; otherwise it runs until Ctrl-C (exit 130). Each ends with a summary of counts by status and total cost (--json: one object per event, then {"event":"summary"}). --fail-on <failed|cancelled|stalled>… is the CI gate: exit 1 if a run ended in a named state while watched (with --once, in the current set; stalled means still stalled at the end, and is refused with --once). An unreachable server is retried after 2, 4, 8 s (at most 30), named once, and exits 1 after --timeout seconds (default 120) unreachable. Runs already finished on the first poll are listed but not costed, and count for --fail-on only with --once; a run first seen finished on a later poll is costed and counts. interrupted is not finished (Continue resumes it). A followed run missing from the list is read on its own, at most 20 a poll: one that answers 404 is named as gone (rolled back or deleted) and counted as cancelled; one still unfinished outside the list, or unreadable 3 times in a row, is named once and no longer read. The view holds at most 10000 runs and drops the oldest finished ones first.\nmemory lists a Studio run's memory records (list may use the active profile) and adds, updates or removes one (add, update and rm, like cancel and rerun, only with --server and --token-file or the environment pair). Each change sends one request, never retried, with an Idempotency-Key (--idempotency-key, or a fresh one); when its answer is lost it prints the key and the exact command to repeat it with that key, which applies the change at most once.\nfeedback attaches a score, value, comment or correction under a key to a Studio run (add, only with --server and --token-file or the environment pair), lists a run's feedback newest first (list, which may use the active profile; --all follows every page, up to 10000 items) and removes one item (rm --yes, which only its author may do on a server that identifies callers). --comment @<file> reads the comment from a file; a --comment that starts with @@ sends the text after the first @, so @@alice sends @alice. add and rm send one request, never retried, with an Idempotency-Key (--idempotency-key, or a fresh one); when the answer is lost they print the key and the exact command to repeat it with that key, which applies the change at most once.\nevaluate scores a finished Studio run after the fact with registry evaluators (--evaluator name or name@version, repeated, up to 20) and prints each evaluator's score and verdict. Pass --watch to continuously poll newly completed runs (every --interval-ms milliseconds, 50 to 60000, default 2000; stop with Ctrl-C for exit 130 or cap with --max-runs), --backfill <n> (1 to 1000) to score the latest n un-evaluated completed runs first (skipping runs that already have evaluations, then exiting unless --watch is also passed), and --sample <rate> (0 to 1, deterministic per runId with optional --seed <int>) to evaluate a reproducible fraction; evaluations lists the run's evaluations (createdAt, evaluation id, evaluator, score, verdict, comment; evaluations may use the active profile). to-dataset reads the preview of one run step (--node, and --superstep, default the node's newest) and adds that row's input and output to --dataset through the dataset rows route; --dry-run only shows the row and writes nothing. evaluate and to-dataset (without --dry-run), like cancel and rerun, change the server only with --server and --token-file, or OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, never with a profile. Each change sends one request, never retried, with an Idempotency-Key (--idempotency-key, or a fresh one); when its answer is lost it prints the key and the exact command to repeat it with that key, which applies the change at most once.\nstate prints a Studio run's state: its status, checkpoint, phase, superstep and next nodes, then its values as indented JSON; --checkpoint names an earlier checkpoint (its createdAt too).\ncheckpoints lists the run's state history, newest first (checkpoint id, step, createdAt, next nodes and the keys that changed since the older checkpoint), 20 rows by default or --limit 1 to 200 with --before as the cursor; --all follows the paging up to 10000 rows (--limit sets the page size, default 200) and says so when it stops there. Both read, so they may use the active profile.\nfork sends one POST that creates a new run on the run's thread from --checkpoint (the id from checkpoints) and prints the new run id and status; --input is a JSON patch (an operation list, or an object with nodes and/or state lists, or @<file>) the new run starts with. Like memory add it changes the server, so it goes only with --server and --token-file or the environment pair, never a profile; it sends an Idempotency-Key (--idempotency-key, or a fresh one) and, when its answer is lost, prints the key and the command that repeats it, which starts at most one run.\ndiff compares two Studio runs without changing them (--server with --token-file, else OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE, else the active profile, as get does): their summaries and totals side by side with the delta, the first step where the call sequences differ (kind, tool name, tool arguments or the model's tool choice), tool counts per side, whether the final outputs are equal (else a line diff of at most 200 lines), and the top-level state keys that differ (--show-io shows their values, cut). --max-steps compares at most that many calls (1 to 100000, default 10000); --timeout is seconds per request (1 to 3600, default 30). A run still running is compared as far as it got. diff exits 0 when the runs are equivalent (the same call sequence and equal output), 1 when they differ, 2 for a usage error and 3 when a run cannot be read, so a CI job can use it as a gate.\ncompare replays a finished Studio run on other models and diffs each result against it (--server with --token-file, or OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE; it starts runs, so never a profile). It starts one run per --model (1 to 5, repeatable) and --repeat (1 to 5, default 1) with the source run's entry and the input on its first checkpoint, the model, and metadata compareOf naming the source; each is a stateless run, started one at a time with an Idempotency-Key made from --idempotency-key-prefix (a fresh prefix, printed on stderr, when omitted), so repeating the command with the same prefix after a lost answer reuses the runs it started (a lost answer prints a next: line with that command). The source must have succeeded or failed (a run still going exits 2 before any start). Each candidate is waited for up to --timeout seconds (1 to 86400, default 300), then shown as runs diff shows two runs (summary with delta, first divergence, tool counts, output diff, differing state keys; --max-steps and --show-io work as there), followed by a table per model of runs, equal outputs, the rate of equal outputs when --repeat is above 1, and mean duration, tokens and cost. The source input goes back to the same server only and is not printed. compare exits 0 when every candidate's output equals the source's and it ended with the same status, 1 when any differs, 2 for a usage error (checked before any request) and 3 when a run cannot be read, a start is refused or its answer is lost, or a candidate does not finish in time, so a CI job can gate a model change on it. --json prints { source: {runId, model}, candidates: [{model, runId, repeat, summary, delta, firstDivergence, outputEqual}], table }.\nlist --filter '<expr>' selects Studio runs on the client, in LangSmith's filter style, over the same connection as list (read-only). The run list is read newest first, 1000 runs at a time, and each run is tested until --limit matches (default 1000, up to 1000) or --max-scan runs (default 1000, up to 50000) have been read; a cut by --max-scan is named in a line, and in --json as scan: {scanned, matched, cut, limited}. A top-level status test (eq(status, …) alone or inside the top-level and) is also sent to the server. --json prints { store, runs, scan, unreadable }; --ids prints one run id per line, for piping, with notes on stderr; --json and --ids exclude each other. Latency is a run's wall time, wallMs from GET /studio/v1/runs/<runId>/totals as cost reads it, so it includes time waiting for a person. Only a succeeded, failed, cancelled or interrupted run has one; a queued, running, paused or waiting run, or one that never started, has none. Cancelled runs have a latency, so a latency term can match one; runs stats leaves them out of its latency percentiles. Totals are read only for an ended run whose answer depends on its latency, at most --concurrency (1 to 16, default 4) at a time and only for runs the scan reaches; --json gives their latencyMs (null for none). A run whose totals cannot be read is named on stderr, never matched, and makes the exit code 1. The expression is at most 2000 characters and 64 levels deep; anything else in it is a usage error (exit 2) naming the position. --timeout is seconds per request (1 to 3600, default 30). --filter, --max-scan, --concurrency, --ids and --timeout apply to list on a server only; with no filter, list is unchanged.\nThe --filter grammar:\n  and(e, e, …) and or(e, e, …) take 2 or more expressions; not(e) takes one; search("text") matches the run id, entry id or workflow id, ignoring case.\n  eq and neq (field, value) work on every field; gt, gte, lt and lte (field, value) on created, updated and latency only.\n  in(field, ["a", "b"]) takes at most 64 values; has(field) is true when the field is present and not null.\n  Fields: status ("error", LangSmith's word, means failed), entry, workflow, thread, trace, created, updated and latency.\n  Values: double-quoted strings with \\" and \\\\ escapes; created and updated take an ISO date or a timestamp with timezone.\n  latency takes a duration with a unit, "500ms", "5s", "2m" or "1h" (up to 9 digits). A null field matches only neq and fails has.\ncost reports what the runs of a window cost, read over one connection (list's rules: --server with --token-file, OMEGA_RUNS_SERVER with OMEGA_RUNS_TOKEN_FILE, or the active profile; read-only): the run list, then each run's totals, at most --concurrency (1 to 16, default 4) at a time. --since (default 24h) and --until take a duration back from now (30m, 24h, 7d) or an ISO date or timestamp; the window is applied here, because the run list has no time filter, and paging stops at the first run older than --since. --by entry, day or status (up to two, default entry) groups the runs; there is no --by model, because a run's totals carry no per-model cost split: they name the models a run used but not what each one cost. --entry and --status narrow the window. The table shows runs, tokens in and out (reasoning counts as out), cost in USD to 4 decimals (n/a when the runs made no model call, never 0; "≥ $X (unpriced calls)" when some calls had no price, X being what the priced calls cost), and p50 and p95 wall time over finished runs; --top <n> adds the n most expensive runs. --json prints { window, groups, total, top, truncated, unreadable, incomplete, unconfirmed }, plus refused (the runs whose totals answered 403) when above 0, each group and the total with costIncomplete, the runs whose cost is a lower bound; --csv prints one row per group with RFC 4180 quoting and a leading = + - or @ (also after leading spaces) made inert. --max-runs (default 5000, up to 50000) bounds the runs read, and the output says when it cut the window. Runs still going are counted as in progress, with their cost so far. A run whose totals cannot be read is named once on stderr and counted as unreadable, never dropped. --budget <usd> is the CI and cron gate: it exits 1 and prints "Spend $X over the budget $Y for <window>." when the total is over it, and it fails closed, also exiting 1, when the spend cannot be confirmed: a run's totals were unreadable, a run in progress had no readable totals, a run made unpriced model calls ("Cost of N runs is incomplete"), the run list shrank while it was read (runs left it mid-paging), or --max-runs left runs out. Without --budget a shrinking run list is a note on stderr and --json says unconfirmed. When the server refused the totals of every run in the window with 403 (the caller lacks runs:read), cost prints no table or CSV rows: stderr gets the cause, then a Next: line naming the runs:read grant, and --json adds code RUNS_REPORT_UNREADABLE, cause and next. cost exits 0 ok, 1 over or unconfirmed budget or every run in the window refused, 2 usage error (checked before any request), 3 the server could not be reached or read.\nstats reports how the runs of a window performed, read over one connection exactly as cost reads it (the same window, --since, --until, --entry, --status, --max-runs, --concurrency and --timeout rules; read-only): the run list, then each run's totals. Per group (--by entry, day, status or model, up to two, default entry) and in a TOTAL row it shows runs, finished runs, the count of each status, the error rate, latency p50, p95, p99 and max, and tokens in, out and total (reasoning counts as out). A finished run is succeeded, failed or interrupted: interrupted runs count as failures, as Studio reports a run whose worker went away as interrupted; queued, running, paused and waiting runs are not finished. The error rate is (failed + interrupted) / finished: cancelled runs are shown but left out of the denominator, of --min-runs and of the latency. Latency is wall time from the run's first recorded event to its last (includes time waiting for a person), the totals' wallMs, as cost and list --filter read it; a finished run whose totals have no endedAt is counted as no timing, named on stderr and in --json (noTiming), and left out of the percentiles. Cancelled runs are left out of latency percentiles, though list --filter gives them a latency. Percentiles are nearest-rank: the value at rank ceil(p * n) of the n ascending latencies. --by model counts once per model a run used (a run with two models is in two groups; the TOTAL row counts it once); a run whose totals name no model is in (none), an empty model name is in (unnamed), and a run whose totals could not be read is in (unknown). RUNS marks runs whose totals could not be read as cost does: 2 (1 unreadable). --json prints { window, groups, total, truncated, unreadable, noTiming, unconfirmed, gates }, plus refused when above 0; --csv prints one row per group with a column per status, then a TOTAL row. A window with no runs prints, instead of the table, one line saying so and one with a wider --since and the runs list command over the same connection (--json and --csv keep their shape). --max-p50, --max-p95 and --max-p99 (seconds) and --max-error-rate (0 to 1) are CI gates on the TOTAL row: a value at its limit passes, above it exits 1 with one line per breached gate. --min-runs (default 1 once any gate is set) exits 1 when fewer runs have finished. A gate fails closed, also exiting 1, when the stats are partial: --max-runs cut the window, the run list shrank while it was read, or (for the latency gates) a finished run's totals could not be read or it has no timing. With a gate, --json gates holds one { gate, ok, value, limit, reason } for min-runs, for the window and for each --max-* given, and a gate's exit 1 has one whose ok is false. A window whose every run the server refused with 403 prints the refusal as cost does, with no table. stats exits 0 ok, 1 a gate breached or unconfirmed or every run in the window refused, 2 usage error (checked before any request), 3 the server could not be reached or read.\n${RUNS_SEARCH_REMOTE_HELP}\nExit codes: 0 ok, 1 no such run or a transition its status does not allow, 2 usage error.\n`);
    return 0;
  }
  const storePath = valueAfter(args, "--run-store") ?? DEFAULT_STORE;
  const json = args.includes("--json");
  const print = (record: DurableRunRecord, verb?: string) =>
    out(json ? `${JSON.stringify({ store: storePath, run: summarizeDurableRun(record) })}\n` : `${verb ?? ""}${line(record)}\n`);

  if (action === "list" || action === "export") {
    let matches: (record: DurableRunRecord) => boolean;
    try { matches = runFilters(args); }
    catch (error) { out(`error: ${error instanceof Error ? printable(error.message) : "Invalid run filters."}\n`); return 2; }
    const status = valueAfter(args, "--status");
    if (args.includes("--status") && !STATUSES.includes(status as DurableRunStatus)) {
      out(`error: --status must be one of ${STATUSES.join(", ")}\n`);
      return 2;
    }
    for (const flag of ["--limit", "--offset"]) {
      if (!args.includes(flag)) continue;
      const raw = valueAfter(args, flag);
      const value = Number(raw);
      const minimum = flag === "--limit" ? 1 : 0;
      const maximum = flag === "--limit" ? 1000 : Number.MAX_SAFE_INTEGER;
      if (raw === undefined || !regExpTest(/^\d+$/, raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        out(`error: ${flag} must be an integer from ${minimum} to ${maximum}\n`);
        return 2;
      }
    }
    const format = args.includes("--format") ? valueAfter(args, "--format") : "jsonl";
    if (action === "export" && format !== "jsonl" && format !== "csv") {
      out("error: --format must be jsonl or csv\n");
      return 2;
    }
    if (action !== "export" && args.includes("--format")) {
      out("error: --format is only valid for export\n");
      return 2;
    }
    const destination = valueAfter(args, "--out");
    if (action === "export" && args.includes("--out") && (!destination || destination.startsWith("--"))) {
      out("error: --out needs a <file>\n");
      return 2;
    }
    const offset = Number(valueAfter(args, "--offset") ?? 0);
    const limit = args.includes("--limit") ? Number(valueAfter(args, "--limit")) : undefined;
    let all: DurableRunRecord[];
    try { all = (await withDurableRunStore(storePath, (store) => store.list(status as DurableRunStatus | undefined))).filter(matches); }
    catch { out("error: Could not read the run store.\n"); return 1; }
    all.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const runs = all.slice(offset, limit === undefined ? undefined : offset + limit);
    if (action === "export") {
      const exportChat = args.includes("--chat");
      if (exportChat && format === "jsonl") {
        // Chat records are durable records too; --chat only broadens the source set.
      }
      const chat = exportChat ? (await readChatSessionExportRecords(storePath)).filter((record) =>
        (status === undefined || record.status === status) && matches(record)) : [];
      const selected = [...all, ...chat]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(offset, limit === undefined ? undefined : offset + limit);
      try {
        await writeExport(selected, format as ExportFormat, destination, out);
      } catch (error) {
        out(`error: --out could not create file: ${printable(error instanceof Error ? error.message : String(error))}\n`);
        return 2;
      }
      return 0;
    }
    if (json) {
      out(`${JSON.stringify({ store: storePath, runs: runs.map((run) => { const summary = summarizeDurableRun(run); return { ...summary, reason: runsReason(run, summary) }; }) })}\n`);
    } else {
      out(runs.length > 0 ? `${runsTableLines(runs.map(listRow), tableWidth(given)).join("\n")}\n` :`(no durable runs in ${printable(storePath)})\n`);
      const remaining = all.length - offset - runs.length;
      if (limit !== undefined && remaining > 0) out(`${remaining} more; use --offset ${offset + runs.length}\n`);
      if (offset === 0 && !["--status", "--since", "--until", "--agent", "--model", "--error"].some((flag) => args.includes(flag))) await chatSessionRows(storePath, out, err, all.length === 0);
    }
    return 0;
  }

  if (!["get", "pause", "resume", "cancel"].includes(action)) {
    out(`error: unknown runs action ${printable(action)}. Use list, export, search, get, pause, resume or cancel.\n`);
    return 2;
  }
  const id = positionalId(args);
  if (id === undefined) {
    out(`error: omega runs ${printable(action)} needs a <runId>\n`);
    return 2;
  }
  const reason = valueAfter(args, "--reason");
  try {
    const seen: { before?: DurableRunRecord | undefined; id?: string | undefined } = {};
    const record = await withDurableRunStore(storePath, async (store) => {
      const targetId = await resolveLocalRunId(store, id);
      if (targetId === undefined) return undefined;
      seen.id = targetId;
      if (action === "get") return store.get(targetId);
      seen.before = await store.get(targetId);
      if (action === "resume") return requeue(store, targetId, reason);
      return controlRun(controllerFor(store), action === "pause" ? "pause" : "cancel", targetId, reason);
    });
    if (record === undefined) {
      out(json ? "null\n" : `No durable run ${printable(id)} in ${printable(storePath)}.\n`);
      return 1;
    }
    // Pause: running = a step-boundary request; paused = parked; any other status (it finished or was re-queued meanwhile) = not applied.
    const verb = action !== "pause" ? `${DONE[action] ?? ""}: ` : record.status === "running" ? "pause requested: " : record.status === "paused" ? "paused: " : "pause not applied: ";
    if (action === "get") {
      // get adds any recorded channel role line, then why the run stopped and its retry state (runs-reason.ts).
      const summary = summarizeDurableRun(record);
      const channel = channelRoleLine(record);
      const details = [...(channel === undefined ? [] : [channel]), ...runsDetailLines(record, summary)].map(printable);
      out(json ? `${JSON.stringify({ store: storePath, run: { ...summary, reason: runsReason(record, summary) } })}\n`
        : `${[line(record), ...details].join("\n")}\n`);
      return 0;
    }
    const control = localRunControl(action === "pause" ? "pause" : action === "resume" ? "resume" : "cancel", seen.id ?? id, reason, seen.before, record);
    out(json ? `${JSON.stringify({ store: storePath, run: summarizeDurableRun(record), control })}\n`
      : `${verb}${line(record)}\n${printable(runControlSummaryLine(control, { viewer: true }))}\n`);
    return action === "pause" && verb === "pause not applied: " ? 1 : 0;
  } catch (error) {
    out(`error: ${printable(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}

import { maskEchoedValue } from "./environment-variable-name.js";
import { BARE_RUNS_HINT, runsTableLines, shortRunId, terminalColumns, type RunsTableRow } from "./runs-list-table.js";

/**
 * An empty run store beside `omega chat`'s session records: those sessions are not durable runs, so
 * say where they are and how to reopen one, on stderr, leaving stdout as it was.
 */
function chatSessionsHint(storePath: string, err: (text: string) => void): void {
  const sessions = path.join(path.dirname(storePath), "chat-sessions.v2");
  if (!existsSync(sessions)) return;
  err(`omega chat sessions are kept apart from durable runs, in ${printable(sessions)}${path.sep}. Reopen the latest with omega chat --continue, or list them with /sessions inside omega chat. Durable runs come from omega run --durable and omega worker.\n`);
}

import { existsSync } from "node:fs";
import path from "node:path";

/** The newest chat sessions `list` shows; /sessions inside omega chat lists them all. */
const CHAT_SESSION_ROWS = 10;

interface ChatSessionRow { readonly id: string; readonly createdAt: string; readonly updatedAt: string; readonly turns: number }

/**
 * omega chat keeps its sessions beside the run store, in chat-sessions.v2/, apart from durable runs. list shows the
 * newest of them on stdout, one row each (id, saved, user turns, started, last activity) with the command that
 * reopens it, then the trace commands when the folder holds a trace.json. The record files are only read: no lock,
 * no migration, nothing written. With no readable session, an empty store keeps its one-line stderr hint.
 */
async function chatSessionRows(storePath: string, out: (text: string) => void, err: (text: string) => void, noRuns: boolean): Promise<void> {
  const folder = path.dirname(storePath);
  const sessions = path.join(folder, "chat-sessions.v2");
  if (!existsSync(sessions)) return;
  const { rows, more } = await readChatSessionRows(path.join(sessions, "records"));
  if (rows.length === 0) {
    if (noRuns) chatSessionsHint(storePath, err);
    return;
  }
  out(`omega chat sessions in ${printable(sessions)}${path.sep} (kept apart from durable runs), newest first:\n`);
  for (const row of rows) {
    out(`${printable(`${row.id}  saved  ${row.turns} ${row.turns === 1 ? "turn" : "turns"}  started ${row.createdAt}  last ${row.updatedAt}  open: omega chat --session ${row.id}`)}\n`);
  }
  if (more > 0) out(`+${more} more; /sessions inside omega chat lists them all\n`);
  const trace = path.join(folder, "trace.json");
  if (existsSync(trace)) {
    // The trace commands read ./.omega/trace.json by default, so the flag is shown only for another folder.
    const flag = path.resolve(trace) === path.resolve(".omega", "trace.json") ? "" : ` --trace-file ${printable(trace)}`;
    out(`traces of line-mode chats run with OMEGA_TRACE_FILE=${printable(trace)}: omega trace list${flag}, then omega trace get <traceId>${flag}\n`);
  }
}

/** The newest record files by modification time, read and summarized; a file that does not parse as a chat session is skipped. */
async function readChatSessionRows(records: string): Promise<{ rows: ChatSessionRow[]; more: number }> {
  let names: string[];
  try { names = (await readdir(records)).filter((name) => name.endsWith(".json")); }
  catch { return { rows: [], more: 0 }; }
  const dated: { name: string; modified: number }[] = [];
  for (const name of names) {
    try { dated.push({ name, modified: (await stat(path.join(records, name))).mtimeMs }); }
    catch { /* Removed while listing: not shown. */ }
  }
  dated.sort((a, b) => b.modified - a.modified || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const rows: ChatSessionRow[] = [];
  for (const { name } of dated.slice(0, CHAT_SESSION_ROWS)) {
    let record: unknown;
    try { record = JSON.parse(await readFile(path.join(records, name), "utf8")); }
    catch { continue; }
    const metadata = field(record, "metadata");
    const id = field(metadata, "chatSessionId"), createdAt = field(record, "createdAt"), updatedAt = field(record, "updatedAt");
    if (typeof id !== "string" || id.length === 0 || typeof createdAt !== "string" || typeof updatedAt !== "string") continue;
    const transcript = field(metadata, "transcript");
    const turns = Array.isArray(transcript) ? transcript.filter((entry) => field(entry, "role") === "user").length : 0;
    rows.push({ id, createdAt, updatedAt, turns });
  }
  rows.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return { rows, more: Math.max(0, dated.length - CHAT_SESSION_ROWS) };
}

import { readdir, readFile, stat } from "node:fs/promises";

import { runControlRecord, runControlRefusal, type JsonObject, type RunControlActor, type RunControlRecord } from "@omega/core";
import { RUN_CONTROL_SELF, runControlSummaryLine } from "./run-control-summary.js";

/** The controller's cancel and pause with their options argument (`{ actor }`): the run's control events name the CLI's principal. */
type ControlWithActor = (id: string, reason?: string, metadata?: JsonObject, options?: { readonly actor?: RunControlActor }) => Promise<DurableRunRecord>;

/** A local cancel or pause, taken by the person at this terminal. */
function controlRun(controller: DurableRunController, action: "cancel" | "pause", id: string, reason: string | undefined): Promise<DurableRunRecord> {
  const call = (action === "pause" ? controller.pause : controller.cancel).bind(controller) as ControlWithActor;
  return call(id, reason, undefined, { actor: RUN_CONTROL_SELF });
}

const ENDED: readonly DurableRunStatus[] = ["succeeded", "failed", "cancelled"];

/**
 * The run-control record of a local cancel, pause or resume, from the run's status before and after it: the same action twice
 * is a noop, a cancel of a run that ended otherwise (or a pause the run's status did not take) is refused, anything else applied.
 */
function localRunControl(action: "cancel" | "pause" | "resume", id: string, reason: string | undefined,
  before: DurableRunRecord | undefined, after: DurableRunRecord): RunControlRecord {
  const from = before?.status ?? after.status;
  const base = { scope: "run" as const, target: id, action, actor: RUN_CONTROL_SELF, ...(reason === undefined ? {} : { reason }), at: new Date().toISOString() };
  const settled = (status: DurableRunStatus) => runControlRecord({ ...base,
    result: { status: "refused", refusal: runControlRefusal("RUNCTL_ALREADY_SETTLED", `Run ${id} already ended (${status}); start a new run to try again.`) } });
  if (action === "cancel") {
    if (from === "cancelled") return runControlRecord({ ...base, result: { status: "noop" } });
    if (ENDED.includes(from) || after.status !== "cancelled") return settled(ENDED.includes(from) ? from : after.status);
    return runControlRecord({ ...base, result: { status: "applied", affected: [{ runId: id, from, to: "cancelled" }] } });
  }
  if (action === "pause") {
    if (from === "paused" && after.status === "paused") return runControlRecord({ ...base, result: { status: "noop" } });
    if (after.status === "paused") return runControlRecord({ ...base, result: { status: "applied", affected: [{ runId: id, from, to: "paused" }] } });
    // Running: the pause is recorded for the run's next step boundary.
    if (after.status === "running") return runControlRecord({ ...base, result: { status: "applied" } });
    if (ENDED.includes(after.status)) return settled(after.status);
    return runControlRecord({ ...base, result: { status: "refused",
      refusal: runControlRefusal("RUNCTL_VERSION_STALE", `Run ${id} changed to ${after.status} before the pause landed; read it with omega runs get ${id} and pause it again.`) } });
  }
  return runControlRecord({ ...base, result: { status: "applied", affected: [{ runId: id, from, to: after.status }] } });
}

/**
 * Resolve a full durable run id or a printed short id (from `shortRunId`) in a local run store.
 * Returns the full id when unambiguous, `undefined` when no run matches, and throws when several match.
 */
async function resolveLocalRunId(store: DurableRunStore, id: string): Promise<string | undefined> {
  const exact = await store.get(id);
  if (exact !== undefined) return exact.id;
  const runs = await store.list();
  const matches = runs.filter((run) => shortRunId(run.id) === id || (id.length >= 8 && run.id.startsWith(`${id}-`)));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) {
    const shown = matches.slice(0, 3).map((run) => run.id).join(", ");
    throw new Error(`Ambiguous run id "${id}": matches ${matches.length} runs (${shown}). Pass the full run id.`);
  }
  return undefined;
}
