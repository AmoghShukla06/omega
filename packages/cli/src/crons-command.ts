/**
 * `omega crons list|search|count`: the crons on a Studio server, read with one GET /studio/v1/crons. Search and
 * count match `entry` and `threadId` exactly, as own fields (`--no-thread` matches only an own null threadId), and
 * search pages the matches in server order, as the SDK's `client.crons.search` and `count` do.
 */
import { InvalidResponseError, studioReadCommand, UsageError, wholeOption, type StudioReadCommand, type StudioReadIo } from "./studio-read-remote.js";

const CONNECTION = "[--server <url> --token-file <path>]";
export const CRONS_COMMAND_USAGE = [
  `omega crons list [--json] ${CONNECTION}`,
  `omega crons search [--entry <id>] [--thread <id>|--no-thread] [--limit <n>] [--offset <n>] [--json] ${CONNECTION}`,
  `omega crons count [--entry <id>] [--thread <id>|--no-thread] [--json] ${CONNECTION}`
];
const FIELDS = ["id", "schedule", "timezone", "entry", "threadId", "newThread", "onRunCompleted", "paused", "nextRunAt",
  "lastRunAt", "lastRunId", "lastSkippedAt", "createdAt", "updatedAt", "createdBy"];

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function field(value: unknown, key: string): unknown { return object(value) && Object.hasOwn(value, key) ? value[key] : undefined; }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function nullableText(value: unknown): boolean { return value === null || typeof value === "string"; }
function validCron(value: unknown): boolean {
  return object(value) && text(field(value, "id")) && text(field(value, "entry")) && typeof field(value, "schedule") === "string"
    && (!Object.hasOwn(value, "threadId") || nullableText(field(value, "threadId")))
    && (!Object.hasOwn(value, "nextRunAt") || nullableText(field(value, "nextRunAt")))
    && (!Object.hasOwn(value, "timezone") || typeof field(value, "timezone") === "string");
}
function summary(cron: unknown): Record<string, unknown> {
  return Object.fromEntries(FIELDS.filter((key) => object(cron) && Object.hasOwn(cron, key)).map((key) => [key, field(cron, key)]));
}

const command: StudioReadCommand = {
  family: "crons",
  noun: "Cron",
  env: { server: "OMEGA_CRONS_SERVER", tokenFile: "OMEGA_CRONS_TOKEN_FILE" },
  usage: CRONS_COMMAND_USAGE,
  // Where --help points for the changes these reads do not make: omega deploy cron on the same server.
  notes: [
    "These only read. To pause, resume or delete a cron (one made in Studio, on omega dev or omega serve), use omega deploy cron",
    "with the same server URL and token file:",
    "  omega deploy cron pause|resume <cron-id> --url <served url> --token-file <path> [--json]",
    "  omega deploy cron delete <cron-id> --url <served url> --token-file <path> --yes [--json]",
    "omega deploy cron create, update and run take --url and --token-file too (update and run need https or loopback http); see omega deploy cron --help."
  ],
  actions: {
    list: { values: [], switches: [] },
    search: { values: ["--entry", "--thread", "--limit", "--offset"], switches: ["--no-thread"] },
    count: { values: ["--entry", "--thread"], switches: ["--no-thread"] }
  },
  check(_action, options) {
    if (options.has("--thread") && options.has("--no-thread")) throw new UsageError("Use --thread <id> or --no-thread, not both.");
    wholeOption(options, "--limit", 10, 1, 1000, "--limit is a whole number from 1 to 1000 (default 10).");
    wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "--offset is a whole number, 0 or more (default 0).");
  },
  async run(action, context) {
    const answer = await context.get("/crons");
    const items = field(answer, "crons");
    if (!Array.isArray(items) || !items.every(validCron)) {
      throw new InvalidResponseError("GET /studio/v1/crons answered without a list of crons. Check that the URL is an Omega agent server.");
    }
    const { options } = context;
    const entry = options.get("--entry"), thread = options.has("--no-thread") ? null : options.get("--thread");
    const matches = items.filter((cron) => (entry === undefined || field(cron, "entry") === entry)
      && (thread === undefined || (object(cron) && Object.hasOwn(cron, "threadId") && field(cron, "threadId") === thread)));
    if (action === "count") return options.has("--json") ? context.json({ count: matches.length }) : `${matches.length}\n`;
    const limit = wholeOption(options, "--limit", 10, 1, 1000, ""), offset = wholeOption(options, "--offset", 0, 0, Number.MAX_SAFE_INTEGER, "");
    const shown = action === "search" ? matches.slice(offset, offset + limit) : matches;
    if (options.has("--json")) return context.json({ crons: shown.map(summary) });
    if (!shown.length) return "(no crons)\n";
    const rows = shown.map((cron) => {
      const timezone = field(cron, "timezone"), next = field(cron, "nextRunAt");
      return context.line([field(cron, "id"), field(cron, "entry"), field(cron, "threadId") ?? "-",
        `${field(cron, "schedule")}${typeof timezone === "string" ? ` (${timezone})` : ""}`, next ?? "paused"].join("  "));
    });
    return ["ID  ENTRY  THREAD  SCHEDULE  NEXT RUN\n", ...rows].join("");
  }
};

export function cronsCommand(args: readonly string[], io: StudioReadIo = {}): Promise<number> {
  return studioReadCommand(command, args, io);
}
