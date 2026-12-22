// Read-only deployment data: share cron's target resolution, bounded transport and redacted output.
import { lstat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { regExpTest } from "./own-fields.js";
import { cronTarget, deploymentRequest, parseDeployCronArgs, type DeployCronArgs } from "./deploy-cron.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployCommandIo } from "./deploy-command.js";
import { terminalText } from "./deploy-endpoint-output.js";
import type { DeploymentClientFactory } from "./deploy-list.js";

const TARGET_FLAGS = ["--control-plane", "--url", "--token-file", "--name", "--project", "-p", "--timeout"];
export function parseDeployDataArgs(args: readonly string[], cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const resource = args[0], verb = args[1];
  if ((resource !== "threads" && resource !== "runs") || (verb !== "list" && verb !== "get" && verb !== "export" && !(resource === "threads" && verb === "history"))) {
    throw new Error("omega deploy takes threads list|get|history|export or runs list|get|export.");
  }
  const targetArgs = verb === "export" ? ["list", "--json"] : ["list"], query = new URLSearchParams();
  let id: string | undefined, thread: string | undefined, out: string | undefined, max = 10000;
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index] ?? "", equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    if (!arg.startsWith("-") && (verb === "get" || verb === "history") && id === undefined) { id = safeId(arg); continue; }
    if (flag === "--json") {
      if (equals > 0) throw new Error("--json takes no value");
      targetArgs.push(flag); continue;
    }
    const filter = resource === "threads" && (verb === "list" ? ["--search", "--status", "--limit", "--offset"].includes(flag) : verb === "export" ? ["--search", "--status", "--limit", "--max"].includes(flag) : verb === "history" && flag === "--limit");
    const threadFilter = resource === "runs" && (verb === "list" || verb === "export") && flag === "--thread";
    const exportOption = verb === "export" && (flag === "--out" || flag === "--format");
    if (!TARGET_FLAGS.includes(flag) && !filter && !threadFilter && !exportOption) throw new Error(`Unknown omega deploy ${resource} ${verb} option ${JSON.stringify(terminalText(arg))}.`);
    const value = equals > 0 ? arg.slice(equals + 1) : args[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    if (TARGET_FLAGS.includes(flag)) { targetArgs.push(flag, value); continue; }
    if (threadFilter) { thread = safeId(value); continue; }
    if (flag === "--format") { if (value !== "jsonl") throw new Error("--format takes jsonl."); continue; }
    if (flag === "--out") {
      if (!value || value.includes("\0")) throw new Error("--out needs a new file path.");
      out = resolve(cwd, value); continue;
    }
    if (flag === "--max") { max = Number(pageNumber(flag, value)); continue; }
    if (flag === "--status" && !["idle", "busy", "interrupted", "error"].includes(value)) throw new Error("--status takes idle, busy, interrupted or error.");
    query.set(flag.slice(2), flag === "--limit" || flag === "--offset" ? pageNumber(flag, value) : value);
  }
  if ((verb === "get" || verb === "history") && id === undefined) throw new Error(`omega deploy ${resource} ${verb} needs an id.`);
  if (verb === "export" && resource === "threads") { if (!query.has("limit")) query.set("limit", "100"); query.set("offset", "0"); }
  let route = thread === undefined ? `/studio/v1/${resource}` : `/studio/v1/threads/${encodeURIComponent(thread)}/runs`;
  if (id !== undefined) route += `/${encodeURIComponent(id)}${verb === "history" ? "/history" : ""}`;
  if (query.size > 0) route += `?${query.toString()}`;
  // Validation above precedes target resolution and every credential read.
  let target: DeployCronArgs;
  try {
    target = parseDeployCronArgs(targetArgs, cwd, env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("omega deploy cron ")) {
      throw new Error(`omega deploy ${resource} ${verb} ${message.slice("omega deploy cron ".length)}`);
    }
    throw error;
  }
  return { resource, verb, route, target, out, max };
}

function safeId(value: string): string {
  if (!regExpTest(/^[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,199}$/, value)) throw new Error("An id takes 1..200 safe characters: letters, digits, _, ., :, @, + or -; start with a letter, digit or _. No slash or whitespace.");
  return value;
}

function pageNumber(flag: string, value: string): string {
  const number = regExpTest(/^\d+$/, value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < (flag === "--offset" ? 0 : 1) || (flag === "--limit" && number > 1000)) {
    throw new Error(`${flag} takes ${flag === "--limit" ? "an integer from 1 to 1000" : flag === "--max" ? "a positive safe integer" : "a non-negative safe integer"}.`);
  }
  return String(number);
}

function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

async function exportData(parsed: ReturnType<typeof parseDeployDataArgs>, io: DeployCommandIo, output: DeployOutputRedactor, connect?: DeploymentClientFactory): Promise<number> {
  let written = 0, serialized = "";
  const lines: string[] = [];
  const print = (Object.hasOwn(io, "print") ? io.print : undefined) ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  try {
    // Refuse an existing destination before any request. The file is created (create-only) only after every page has
    // arrived, so a failed export never leaves or removes a file at --out (the export is capped by --max).
    if (parsed.out !== undefined && await lstat(parsed.out).then(() => true, () => false)) throw new Error(`--out ${parsed.out} already exists; choose a new file.`);
    const target = await cronTarget(parsed.target, { ...io, print: (line: string) => { serialized = line; } }, output, connect);
    const route = new URL(parsed.route, "http://localhost"), limit = Number(route.searchParams.get("limit"));
    for (;;) {
      const answer = await deploymentRequest(target, "GET", `${route.pathname}${route.search}`);
      const rows = ownField(answer, parsed.resource);
      if (!Array.isArray(rows)) throw new Error(`Invalid ${parsed.resource} export response: expected an array.`);
      for (const row of rows) {
        if (parsed.resource === "threads" && written >= parsed.max) break;
        // Reuse cronTarget's token-aware, redacting JSON emitter; it prints indented JSON, so compact it to one line.
        target.emit(row, []);
        const line = JSON.stringify(JSON.parse(serialized));
        if (parsed.out !== undefined) lines.push(line); else print(line);
        written += 1;
      }
      if (parsed.resource === "runs" || rows.length < limit || written >= parsed.max) break;
      route.searchParams.set("offset", String(written));
    }
    if (parsed.out !== undefined) await writeFile(parsed.out, lines.map((line) => `${line}\n`).join(""), { encoding: "utf8", flag: "wx", mode: 0o600 });
    return 0;
  } catch (error) {
    const saved = parsed.out === undefined ? "" : "; nothing was saved to --out";
    throw new Error(`Export failed after ${written} records written${saved}: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

export async function deployDataCommand(
  args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const parsed = parseDeployDataArgs(args, process.cwd(), io.env);
  if (parsed.verb === "export") return exportData(parsed, io, output, connect);
  const target = await cronTarget(parsed.target, io, output, connect);
  let answer: unknown;
  try { answer = await deploymentRequest(target, "GET", parsed.route); } catch (error) {
    if (error instanceof Error && error.message === `${target.label} has no cron routes: it runs an omega without crons. Deploy it again with this omega.`) {
      throw new Error(`${target.label} has no ${parsed.resource} routes. Deploy it again with this omega.`);
    }
    throw error;
  }
  const items = ownField(answer, parsed.verb === "history" ? "items" : parsed.resource);
  const rows = Array.isArray(items) ? items as unknown[] : [];
  const lines = parsed.verb === "get" ? [JSON.stringify(answer) ?? "null"] : rows.map((row) => parsed.verb === "history"
    ? JSON.stringify(row) ?? "null"
    : ["id", "status", "updatedAt", "entryId"].map((key) => String(ownField(row, key) ?? "-")).join("  "));
  target.emit(answer, lines.length > 0 ? lines : [`No ${parsed.verb === "history" ? "checkpoints" : parsed.resource} on ${target.label}.`]);
  return 0;
}

export function deployDataHelp(): string[] {
  const target = "(--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>) [--project <dir>] [--timeout <seconds>] [--json]";
  return [
    `  omega deploy threads list ${target} [--search <text>] [--status <idle|busy|interrupted|error>] [--limit <n>] [--offset <n>]`,
    `  omega deploy threads export ${target} [--search <text>] [--status <idle|busy|interrupted|error>] [--limit <n>] [--max <n>] [--out <new file>] [--format jsonl]`,
    `  omega deploy threads get <threadId> ${target}`,
    `  omega deploy threads history <threadId> ${target} [--limit <n>]`,
    `  omega deploy runs list ${target} [--thread <threadId>]`,
    `  omega deploy runs export ${target} [--thread <threadId>] [--out <new file>] [--format jsonl]`,
    `  omega deploy runs get <runId> ${target}`,
    "                     Read the deployment with its saved access token under --project, never the control plane's bearer.",
    "                     --limit takes 1..1000; --offset is a non-negative safe integer. --json preserves the server body with secrets redacted.",
    "                     Export writes redacted JSONL to stdout or a new --out file; failure removes partial files and reports records written.",
    "                     Threads export defaults to --limit 100 per page and --max 10000 total."
  ];
}
