// `omega deploy cron`: crons on a deployment, through the deployment's own API (its /studio/v1/crons routes); the
// deployment runs them itself. Two credentials, no proxy: with --control-plane, the control plane's bearer finds the
// deployment and its URL, and the deployment's own access token is read from where `omega deploy` saved it in the
// project (--project). With --url, the server's address and --token-file (that server's token) are given directly,
// for a server you run (`omega serve`, `omega dev`, --local-docker); omega dev serves the same cron routes. Every
// refusal is printed before any request is made, except, with --control-plane, no saved token, no URL or a URL that is
// not https (reported after the control plane finds the deployment). No token is ever printed: a cron names the token
// that made it by a short digest, and the list marks this token's.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { controlPlaneBase, DEPLOYMENT_NAME_PATTERN } from "@omega/agent-server";
import { parseStudioCronSchedule, studioCronCreatedBy, type StudioCronList, type StudioCronView } from "@omega/studio";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { futureAgiPlatformHost, futureAgiPlatformPointer, type DeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { terminalText } from "./deploy-endpoint-output.js";
import { MANAGEMENT_TIMEOUT_S, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";

export type DeployCronVerb = "create" | "list" | "pause" | "resume" | "delete" | "update" | "run";
const VERBS: readonly DeployCronVerb[] = ["create", "list", "pause", "resume", "delete", "update", "run"];

// Local wire types: next's studio-protocol does not yet export the update/run contracts.
interface CronUpdateRequest {
  readonly schedule?: string;
  readonly timezone?: string;
  readonly input?: unknown;
  readonly metadata?: Record<string, unknown>;
  readonly paused?: boolean;
}
interface CronRunResponse { readonly id: string; readonly threadId?: string | null }
const isUpdateOrRun = (verb: string | undefined): boolean => verb === "update" || verb === "run";

export interface DeployCronArgs {
  readonly verb: DeployCronVerb;
  /** pause, resume, delete, update and run: the cron. */
  readonly cronId?: string | undefined;
  readonly controlPlane?: string | undefined;
  readonly url?: string | undefined;
  readonly tokenFile?: string | undefined;
  readonly name?: string | undefined;
  readonly projectPath: string;
  readonly schedule?: string | undefined;
  readonly timezone?: string | undefined;
  readonly entry?: string | undefined;
  readonly thread?: string | undefined;
  /** create: the input each run starts with (from --input or --input-file). */
  readonly input?: unknown;
  /** update: a sparse replacement patch, never the saved input/metadata merged locally. */
  readonly update?: CronUpdateRequest;
  readonly yes: boolean;
  readonly json: boolean;
  readonly timeoutSeconds?: number | undefined;
}

type Draft = { -readonly [K in keyof DeployCronArgs]: DeployCronArgs[K] } & { inputText?: string; inputFile?: string; metadataText?: string; paused?: boolean };

interface CronFlag {
  readonly names: readonly string[];
  readonly value?: string;
  /** The verbs that take it (default: all). */
  readonly verbs?: readonly DeployCronVerb[];
  apply(draft: Draft, value: string): void;
}

const CRON_FLAGS: readonly CronFlag[] = [
  { names: ["--control-plane"], value: "<url>", apply: (d, v) => { d.controlPlane = v; } },
  { names: ["--url"], value: "<url>", apply: (d, v) => { Object.defineProperty(d, "url", { value: v, writable: true, enumerable: true, configurable: true }); } },
  { names: ["--token-file"], value: "<path>", apply: (d, v) => { d.tokenFile = v; } },
  { names: ["--name"], value: "<name>", apply: (d, v) => { d.name = v; } },
  { names: ["--project", "-p"], value: "<dir>", apply: (d, v) => { d.projectPath = v; } },
  { names: ["--schedule"], value: "<cron>", verbs: ["create"], apply: (d, v) => { d.schedule = v; } },
  { names: ["--timezone"], value: "<zone>", verbs: ["create"], apply: (d, v) => { d.timezone = v; } },
  { names: ["--entry"], value: "<id>", verbs: ["create"], apply: (d, v) => { d.entry = v; } },
  { names: ["--thread"], value: "<id>", verbs: ["create"], apply: (d, v) => { d.thread = v; } },
  { names: ["--input"], value: "<json>", verbs: ["create"], apply: (d, v) => { d.inputText = v; } },
  { names: ["--input-file"], value: "<file>", verbs: ["create"], apply: (d, v) => { d.inputFile = v; } },
  { names: ["--yes"], verbs: ["delete"], apply: (d) => { d.yes = true; } },
  { names: ["--json"], apply: (d) => { d.json = true; } },
  { names: ["--timeout"], value: "<seconds>", apply: (d, v) => { d.timeoutSeconds = wholeSeconds(v); } }
];

// Keep create's legacy flag diagnostics stable; update has its own replacement inputs.
const UPDATE_FLAGS: readonly CronFlag[] = [
  { names: ["--schedule"], value: "<cron>", apply: (d, v) => { d.schedule = v; } },
  { names: ["--timezone"], value: "<zone>", apply: (d, v) => { d.timezone = v; } },
  { names: ["--input"], value: "<json|@file>", apply: (d, v) => { d.inputText = v; } },
  { names: ["--metadata"], value: "<json object|@file>", apply: (d, v) => { d.metadataText = v; } },
  { names: ["--pause"], apply: (d) => { setPaused(d, true); } },
  { names: ["--resume"], apply: (d) => { setPaused(d, false); } }
];
function setPaused(draft: Draft, paused: boolean): void {
  const previous = ownField(draft, "paused");
  if (previous !== undefined && previous !== paused) throw new Error(DEPLOY_CRON_SENTENCES.pauseResume);
  draft.paused = paused;
}

/**
 * The refusals `omega deploy cron` prints before any request. None names omega dev: it serves omega serve's cron routes
 * (serveDevRoutes in @omega/agent-server), so every verb is sent to it exactly as to omega serve.
 */
export const DEPLOY_CRON_SENTENCES = {
  verb: "omega deploy cron takes create, list, pause, resume or delete. It also takes update or run.",
  update: "omega deploy cron update needs at least one of --schedule, --timezone, --input, --metadata, --pause or --resume; input and metadata replace their saved values.",
  pauseResume: "Choose one: --pause or --resume.",
  target: "omega deploy cron needs a deployment: --control-plane <url> --name <name>, or --url <served url> --token-file <path>.",
  bothTargets: "Choose one: --control-plane <url> --name <name>, or --url <served url> --token-file <path>.",
  name: "omega deploy cron needs --name <name> with --control-plane: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
  url: "--url must be the http or https address of the server, without a user name or password.",
  urlToken: "--url needs --token-file <path>: the file that holds that server's token.",
  schedule: "omega deploy cron create needs --schedule \"<cron>\": five fields, or @hourly, @daily, @weekly or @monthly.",
  input: "omega deploy cron create needs --input <json> or --input-file <file>: the input each run starts with.",
  bothInputs: "Choose one: --input or --input-file.",
  inputJson: "--input must be JSON, such as '{\"name\": \"Ada\"}'.",
  cronId: "needs the cron's id, as omega deploy cron list prints it.",
  yes: "omega deploy cron delete removes the cron, and it starts no more runs; add --yes to confirm."
} as const;

export function parseDeployCronArgs(args: readonly string[], cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): DeployCronArgs {
  const verb = VERBS.find((item) => item === args[0]);
  if (verb === undefined) throw new Error(`${DEPLOY_CRON_SENTENCES.verb} ${cronUsage()}`);
  const draft: Draft = { verb, projectPath: ".", yes: false, json: false, url: undefined };
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const equals = arg.indexOf("=");
    const name = arg.startsWith("--") && equals > 0 ? arg.slice(0, equals) : arg;
    const flag: CronFlag | undefined = (verb === "update" ? UPDATE_FLAGS.find((item) => item.names.includes(name)) : undefined)
      ?? CRON_FLAGS.find((item) => item.names.includes(name));
    if (flag === undefined) {
      if (!arg.startsWith("-") && verb !== "create" && verb !== "list" && ownField(draft, "cronId") === undefined) { draft.cronId = arg; continue; }
      throw new Error(`Unknown omega deploy cron option ${JSON.stringify(terminalText(arg))}. ${cronUsage()}`);
    }
    if (flag.verbs !== undefined && !flag.verbs.includes(verb)) throw new Error(`${name} is for omega deploy cron ${flag.verbs.join(" or ")}.`);
    if (flag.value === undefined) { if (equals > 0 && arg.startsWith("--")) throw new Error(`${name} takes no value`); flag.apply(draft, ""); continue; }
    const value = arg.startsWith("--") && equals > 0 ? arg.slice(equals + 1) : args[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    flag.apply(draft, value);
  }
  draft.projectPath = path.resolve(cwd, draft.projectPath);
  if (draft.tokenFile !== undefined) draft.tokenFile = path.resolve(cwd, draft.tokenFile);
  checkTarget(draft, env);
  if (verb !== "create" && verb !== "list" && (ownField(draft, "cronId") === undefined || (isUpdateOrRun(verb) && ownField(draft, "cronId")?.trim() === ""))) {
    throw new Error(`omega deploy cron ${verb} ${DEPLOY_CRON_SENTENCES.cronId} ${cronUsage(verb)}`);
  }
  if (verb === "delete" && !draft.yes) throw new Error(DEPLOY_CRON_SENTENCES.yes);
  if (verb === "create") checkCreate(draft, cwd);
  if (verb === "update") draft.update = checkUpdate(draft, cwd);
  const { inputText: _inputText, inputFile: _inputFile, metadataText: _metadataText, paused: _paused, ...parsed } = draft;
  return parsed;
}

function checkTarget(draft: Draft, env: NodeJS.ProcessEnv): void {
  const directUrl = Object.hasOwn(draft, "url") ? draft.url : undefined;
  if (draft.controlPlane !== undefined && directUrl !== undefined) throw new Error(DEPLOY_CRON_SENTENCES.bothTargets);
  if (draft.controlPlane === undefined && directUrl === undefined) throw new Error(DEPLOY_CRON_SENTENCES.target);
  if (draft.controlPlane !== undefined) {
    const platformHost = futureAgiPlatformHost(draft.controlPlane);
    if (platformHost !== undefined) throw new Error(futureAgiPlatformPointer(platformHost));
    controlPlaneBase(draft.controlPlane);
    if (draft.tokenFile === undefined && (env.OMEGA_CONTROL_PLANE_TOKEN ?? "").trim() === "") throw new Error("--control-plane needs --token-file or OMEGA_CONTROL_PLANE_TOKEN.");
    if (draft.name === undefined || !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name)) throw new Error(DEPLOY_CRON_SENTENCES.name);
    return;
  }
  let url: URL;
  try { url = new URL(directUrl!); } catch { throw new Error(DEPLOY_CRON_SENTENCES.url); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") throw new Error(DEPLOY_CRON_SENTENCES.url);
  if (draft.tokenFile === undefined) throw new Error(DEPLOY_CRON_SENTENCES.urlToken);
  if (isUpdateOrRun(draft.verb)) controlPlaneBase(directUrl!); // New verbs: https, or loopback http only.
}

function checkCreate(draft: Draft, cwd: string): void {
  if (draft.schedule === undefined) throw new Error(DEPLOY_CRON_SENTENCES.schedule);
  // The server's own parser: the same sentence here as the deployment would answer, before any request.
  parseStudioCronSchedule(draft.schedule, draft.timezone);
  if (draft.inputText !== undefined && draft.inputFile !== undefined) throw new Error(DEPLOY_CRON_SENTENCES.bothInputs);
  if (draft.inputText === undefined && draft.inputFile === undefined) throw new Error(DEPLOY_CRON_SENTENCES.input);
  let text = draft.inputText;
  if (draft.inputFile !== undefined) text = readCronJsonFile(path.resolve(cwd, draft.inputFile), "--input-file");
  try { draft.input = JSON.parse(text!) as unknown; } catch {
    throw new Error(draft.inputFile !== undefined ? `--input-file ${path.resolve(cwd, draft.inputFile)} must hold JSON.` : DEPLOY_CRON_SENTENCES.inputJson);
  }
}

function checkUpdate(draft: Draft, cwd: string): CronUpdateRequest {
  const schedule = ownField(draft, "schedule"), timezone = ownField(draft, "timezone"), paused = ownField(draft, "paused");
  const input = ownField(draft, "inputText"), metadata = ownField(draft, "metadataText");
  if ([schedule, timezone, input, metadata, paused].every(value => value === undefined)) throw new Error(DEPLOY_CRON_SENTENCES.update);
  // Timezone-only changes validate with a known-valid schedule, without sending that schedule.
  if (schedule !== undefined || timezone !== undefined) parseStudioCronSchedule(schedule ?? "@daily", timezone);
  const metadataValue = metadata === undefined ? undefined : updateJson(metadata, "--metadata", cwd);
  if (metadata !== undefined && !plainObject(metadataValue)) throw new Error("--metadata must be a JSON object.");
  return {
    ...(schedule === undefined ? {} : { schedule }), ...(timezone === undefined ? {} : { timezone }),
    ...(input === undefined ? {} : { input: updateJson(input, "--input", cwd) }),
    ...(metadataValue === undefined ? {} : { metadata: metadataValue as Record<string, unknown> }),
    ...(paused === undefined ? {} : { paused })
  };
}

function updateJson(value: string, flag: string, cwd: string): unknown {
  let text = value;
  if (value.startsWith("@")) {
    if (value.length === 1) throw new Error(`${flag} @file needs a file path.`);
    text = readCronJsonFile(path.resolve(cwd, value.slice(1)), `${flag} @file`);
  }
  try { return JSON.parse(text) as unknown; }
  catch { throw new Error(`${flag} must be JSON or @file containing JSON.`); }
}

const MAX_CRON_JSON_BYTES = 1_048_576;
class CronFileInputError extends Error {}

/** Check before opening (FIFOs/devices), then check the descriptor and cap reads even if the file grows. */
function readCronJsonFile(file: string, flag: string): string {
  const refusal = () => new CronFileInputError(`Could not read ${flag}: use a readable regular file of at most 1 MiB.`);
  try {
    const before = statSync(file);
    if (!before.isFile() || before.size > MAX_CRON_JSON_BYTES) throw refusal();
    // Nonblocking open also covers a path replaced by a FIFO after the stat.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_CRON_JSON_BYTES) throw refusal();
      const buffer = Buffer.alloc(MAX_CRON_JSON_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length > MAX_CRON_JSON_BYTES) throw refusal();
      return buffer.toString("utf8", 0, length);
    } finally { closeSync(fd); }
  } catch { throw refusal(); } // Never echo paths, OS errors, or file contents.
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function cronUsage(verb?: DeployCronVerb): string {
  const target = "--control-plane <url> --token-file <path> --name <name>";
  const served = "--url <served url> --token-file <path>";
  switch (verb) {
    case "create": return `omega deploy cron create (${target} | ${served}) --schedule "<cron>" (--input <json> | --input-file <file>) [--entry <id>] [--thread <id>] [--timezone <zone>] [--json]`;
    case "list": return `omega deploy cron list (${target} | ${served}) [--json]`;
    case "pause": case "resume": return `omega deploy cron pause|resume <cron-id> (${target} | ${served}) [--json]`;
    case "delete": return `omega deploy cron delete <cron-id> (${target} | ${served}) --yes [--json]`;
    case "update": return `omega deploy cron update <cron-id> (${target} | ${served}) [--schedule "<cron>"] [--timezone <IANA>] [--input <json|@file>] [--metadata <json object|@file>] [--pause|--resume] [--project <dir>] [--timeout <seconds>] [--json]; input and metadata replace their saved values`;
    case "run": return `omega deploy cron run <cron-id> (${target} | ${served}) [--project <dir>] [--timeout <seconds>] [--json]`;
    default: return "omega deploy cron create|list|pause|resume|delete|update|run (--control-plane <url> --token-file <path> --name <name> | --url <served url> --token-file <path>)";
  }
}

/** The help lines `omega deploy --help` prints for the cron verbs. */
export function deployCronHelp(): string[] {
  return [
    "  omega deploy cron create --control-plane <url> --token-file <path> --name <name> --schedule \"<cron>\"",
    "                     (--input <json> | --input-file <file>) [--entry <id>] [--thread <id>] [--timezone <zone>] [--project <dir>] [--json]",
    "  omega deploy cron list --control-plane <url> --token-file <path> --name <name> [--project <dir>] [--json]",
    "  omega deploy cron pause|resume <cron-id> --control-plane <url> --token-file <path> --name <name> [--project <dir>] [--json]",
    "  omega deploy cron delete <cron-id> --control-plane <url> --token-file <path> --name <name> --yes [--project <dir>] [--json]",
    "  omega deploy cron update <cron-id> --control-plane <url> --token-file <path> --name <name>",
    "                     [--schedule \"<cron>\"] [--timezone <IANA>] [--input <json|@file>] [--metadata <json object|@file>]",
    "                     [--pause|--resume] [--project <dir>] [--timeout <seconds>] [--json]",
    "                     give at least one change; input and metadata replace their saved values, rather than merge.",
    "  omega deploy cron run <cron-id> --control-plane <url> --token-file <path> --name <name> [--project <dir>] [--timeout <seconds>] [--json]",
    "                     starts a background run even while paused, without changing the schedule; prints run and thread ids.",
    "                     crons that delete each new thread on completion cannot run now (cron_run_unavailable).",
    "                     crons the deployment runs itself: each firing starts a run as an API run would (on --thread, or a new",
    "                     stateless run). A schedule is five fields (minute, hour, day of month, month, day of week) or @hourly,",
    "                     @daily, @weekly or @monthly, read in --timezone (an IANA name; default UTC); the shortest interval is",
    "                     one minute, and a deployment takes 50 crons. Firings missed while the deployment was stopped, or the",
    "                     cron paused, are skipped, and the list shows the last skipped time. The list names the token that made",
    "                     each cron by a short digest and marks this one's. The deployment's own token is read from where omega",
    "                     deploy saved it under --project. For a server you run, pass --url <served url> --token-file <its token",
    "                     file> in place of --control-plane, --token-file and --name (omega serve, or omega dev).",
    "  omega deploy cron list --url <served url> --token-file <path> [--json]",
    "  omega deploy cron pause|resume <cron-id> --url <served url> --token-file <path> [--json]",
    "  omega deploy cron delete <cron-id> --url <served url> --token-file <path> --yes [--json]",
    "                     the same verbs on a server you run, such as a schedule made in Studio on omega dev or omega serve;",
    "                     create, update and run take --url <served url> --token-file <path> too; update and run need https or loopback http."
  ];
}

/** Where cron requests go: the deployment's URL and its token, and how results print. */
interface CronTarget {
  readonly url: string;
  readonly token: string;
  readonly label: string;
  readonly timeoutMs: number; /** The invocation's redactor (its remembered credentials), for a server's own text before it is cut. */ readonly text?: (line: string) => string;
  emit(value: unknown, lines: readonly string[]): void;
}

export async function deployCronCommand(
  args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  let parsed: DeployCronArgs;
  try { parsed = parseDeployCronArgs(args, process.cwd(), io.env); }
  catch (error) {
    if (!isUpdateOrRun(args[0]) && !(error instanceof CronFileInputError)) throw error; // Other legacy parse errors keep their exit contract.
    io.printError(terminalText(output.text(error instanceof Error ? error.message : "Invalid cron arguments.")));
    return 2;
  }
  const target = await cronTarget(parsed, io, output, connect);
  const self = tokenMark(target.token);
  switch (parsed.verb) {
    case "create": {
      const route = parsed.thread === undefined ? "/studio/v1/crons" : `/studio/v1/threads/${pathSegment(parsed.thread)}/crons`;
      const view = await deploymentRequest(target, "POST", route, {
        schedule: parsed.schedule, input: parsed.input,
        ...(parsed.timezone === undefined ? {} : { timezone: parsed.timezone }), ...(parsed.entry === undefined ? {} : { entry: parsed.entry })
      }) as StudioCronView;
      target.emit(view, [
        `Created cron ${view.id} on ${target.label}.`,
        `  Schedule        ${view.schedule} (${view.timezone})`,
        `  Next run        ${view.nextRunAt ?? "none"}`,
        `  Runs            ${view.threadId === null ? "a new stateless run" : `on thread ${view.threadId}`} of entry ${view.entry}`,
        `  Made by         ${madeBy(view, self)}`
      ]);
      return 0;
    }
    case "list": {
      const list = await deploymentRequest(target, "GET", "/studio/v1/crons") as StudioCronList;
      target.emit(list, cronListLines(list, target.label, self));
      return 0;
    }
    case "pause":
    case "resume": {
      const view = await deploymentRequest(target, "PATCH", `/studio/v1/crons/${pathSegment(parsed.cronId!)}`, { paused: parsed.verb === "pause" }) as StudioCronView;
      target.emit(view, [parsed.verb === "pause"
        ? `Paused cron ${view.id} on ${target.label}; it fires nothing until it is resumed.`
        : `Resumed cron ${view.id} on ${target.label}; next run ${view.nextRunAt ?? "none"}.`]);
      return 0;
    }
    case "update":
    case "run": {
      const running = parsed.verb === "run";
      const route = `/studio/v1/crons/${pathSegment(ownField(parsed, "cronId")!)}${running ? "/run" : ""}`;
      const answer = await deploymentRequest(target, running ? "POST" : "PATCH", route, running ? undefined : ownField(parsed, "update"), true);
      const id = plainObject(answer) ? ownField(answer, "id") : undefined;
      const threadId = plainObject(answer) ? ownField(answer, "threadId") : undefined;
      if (typeof id !== "string" || id.trim() === "" || (running && threadId !== undefined && threadId !== null && typeof threadId !== "string")) {
        throw new Error(`${target.label} returned an invalid cron ${parsed.verb} response.`);
      }
      const run: CronRunResponse = { id, ...(typeof threadId === "string" ? { threadId } : {}) };
      const lines = running ? [`Started run ${run.id} on ${target.label}.`, ...(typeof threadId === "string" ? [`  Thread          ${threadId}`] : [])]
        : [`Updated cron ${id} on ${target.label}.`];
      // DeployCommandIo.print supplies the newline; keep the JSON payload on exactly one line.
      if (parsed.json) io.print(escapeRawControls(JSON.stringify(output.value(answer))));
      else target.emit(answer, lines.map(line => serverText(line, target.token, target.text)));
      return 0;
    }
    case "delete": {
      const deleted = await deploymentRequest(target, "DELETE", `/studio/v1/crons/${pathSegment(parsed.cronId!)}`);
      target.emit(deleted, [`Deleted cron ${parsed.cronId!} from ${target.label}.`]);
      return 0;
    }
  }
}

/** A deployment's crons, read with its own token: what `omega deploy rotate-token` lists before it rotates. */
export type DeploymentCronReader = (url: string, token: string, timeoutMs: number) => Promise<StudioCronList>;

export const readDeploymentCrons: DeploymentCronReader = async (url, token, timeoutMs) =>
  await deploymentRequest({ url, token, timeoutMs, label: url }, "GET", "/studio/v1/crons") as StudioCronList;

/** The lines that list crons, marking the ones this token made. */
export function cronListLines(list: StudioCronList, label: string, self: string | undefined): string[] {
  if (list.crons.length === 0) return [`No crons on ${label}.`];
  return [
    `${list.crons.length} cron${list.crons.length === 1 ? "" : "s"} on ${label} (at most ${list.limit}):`,
    ...list.crons.map((cron) => `  ${cron.id}  ${cron.schedule} (${cron.timezone})  ${cron.paused ? "paused" : `next ${cron.nextRunAt ?? "none"}`}` +
      `  last run ${cron.lastRunAt ?? "none"}  last skipped ${cron.lastSkippedAt ?? "none"}` +
      `  ${cron.threadId === null ? "stateless" : `thread ${cron.threadId}`}  made ${cron.createdAt} by ${madeBy(cron, self)}`)
  ];
}

/** `sha256:` and the first 12 hex digits of a token's digest: how a cron names the token that made it. */
export function tokenMark(token: string): string {
  return studioCronCreatedBy(createHash("sha256").update(token, "utf8").digest("hex"));
}

function madeBy(view: Pick<StudioCronView, "createdBy">, self: string | undefined): string {
  return view.createdBy === self ? `${view.createdBy} (this token)` : view.createdBy;
}

export async function cronTarget(parsed: DeployCronArgs, io: DeployCommandIo, output: DeployOutputRedactor, connect?: DeploymentClientFactory): Promise<CronTarget> {
  const timeoutMs = Math.min((parsed.timeoutSeconds ?? MANAGEMENT_TIMEOUT_S) * 1000, 2_147_483_647);
  const directUrl = Object.hasOwn(parsed, "url") ? parsed.url : undefined;
  if (directUrl !== undefined) {
    const token = readTokenFile(parsed.tokenFile!, "the file that holds that server's token");
    output.remember(token);
    const url = new URL(directUrl);
    const safe = (line: string) => terminalText(output.text(line));
    return {
      url: url.href, token, label: url.origin, timeoutMs, text: output.text,
      emit: (value, lines) => {
        if (parsed.json) io.print(escapeRawControls(JSON.stringify(output.value(value), null, 2)));
        else for (const line of lines) io.print(safe(line));
      }
    };
  }
  // The control plane's bearer finds the deployment; it is never sent to the deployment.
  const management = { controlPlane: parsed.controlPlane, tokenFile: parsed.tokenFile, json: parsed.json, timeoutSeconds: parsed.timeoutSeconds } as unknown as DeployArgs;
  const session = openManagementSession(management, io, output, connect);
  const name = parsed.name!;
  const found = await session.find(name);
  if (found.url === null) {
    const check = session.statusCommand(name);
    throw new Error(`${name} has no URL yet, so its crons cannot be reached.${check === undefined ? "" : ` Check it with ${check}.`}`);
  }
  const url = foundDeploymentUrl(name, found.url);
  const saved = savedDeploymentToken(parsed.projectPath, session.controlPlane, name, found.id);
  if (saved === undefined) {
    throw new Error(`No saved access token for ${name} in ${parsed.projectPath}. Run this in the project that deployed it (--project <dir>), ` +
      "or pass --url <served url> --token-file <its token file>.");
  }
  output.remember(saved);
  return { url, token: saved, label: name, timeoutMs, text: output.text, emit: session.emit };
}

/**
 * A deployment's URL as the control plane gave it, when the deployment's token may be sent there: https, or plain http
 * only to this machine, without credentials, query or fragment (the rule --control-plane itself follows).
 */
export function foundDeploymentUrl(name: string, url: string): string {
  try { controlPlaneBase(url); } catch {
    throw new Error(`The control plane gave ${name} a URL this command does not send its access token to; it takes https (plain http only on this machine), without credentials, query or fragment.`);
  }
  return url;
}

/** The deployment's access token where `omega deploy` saved it for this control plane, name and id; undefined when there is none. */
export function savedDeploymentToken(projectPath: string, controlPlane: string, name: string, id: string): string | undefined {
  const root = path.basename(projectPath) === "omega.studio.json" ? path.dirname(projectPath) : projectPath;
  const file = controlPlaneTokenStore(root, controlPlane, name).existingFile(id);
  if (file === null) return undefined;
  const token = readFileSync(file, "utf8").trim();
  return token === "" ? undefined : token;
}

function readTokenFile(file: string, what: string): string {
  let token: string;
  try { token = readFileSync(file, "utf8").trim(); } catch (error) {
    const missing = error !== null && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT";
    throw new Error(`Could not read --token-file ${file}: ${missing ? "file not found" : "not readable"}. Pass ${what}.`);
  }
  if (token === "") throw new Error(`Could not read --token-file ${file}: file is empty. Pass ${what}.`);
  return token;
}

/** The most of an answer a request reads. */
const MAX_ANSWER_BYTES = 1_048_576;

/** An answer's text, or undefined when it is longer than MAX_ANSWER_BYTES (the rest is not read). */
async function boundedText(response: Response): Promise<string | undefined> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_ANSWER_BYTES) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

async function deploymentRequest(target: Pick<CronTarget, "url" | "token" | "timeoutMs" | "label" | "text">, method: string, route: string, body?: unknown, includeErrorCode = false): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(join(target.url, route), {
      method,
      headers: { authorization: `Bearer ${target.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "manual", signal: AbortSignal.timeout(target.timeoutMs)
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new Error(timedOut
      ? `${target.label} did not answer in time. Check that the deployment is live with omega deploy status.`
      : `${target.label} could not be reached, or answered with a redirect, which this command does not follow. Check that the deployment is live with omega deploy status.`);
  }
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`${target.label} answered with a redirect, which this command does not follow.`);
  }
  const text = await boundedText(response);
  if (text === undefined) throw new Error(`${target.label} answered with more than 1 MiB, which this command does not read.`);
  let answer: unknown;
  try { answer = JSON.parse(text); } catch { answer = undefined; }
  if (response.ok) return answer;
  const error = plainObject(answer) ? ownField(answer, "error") : undefined;
  const code = plainObject(error) ? ownField(error, "code") : undefined;
  const rawMessage = plainObject(error) ? ownField(error, "message") : undefined;
  if (response.status === 401 && !includeErrorCode) {
    throw new Error(`${target.label} did not accept its access token (401). A rotated token replaces the saved one: run omega deploy rotate-token, or pass --url with the current --token-file.`);
  }
  if (response.status === 404 && code === "not_found" && rawMessage === "route not found" && !includeErrorCode) {
    throw new Error(`${target.label} has no cron routes: it runs an omega without crons. Deploy it again with this omega.`);
  }
  const message = typeof rawMessage === "string" ? serverText(rawMessage, target.token, target.text) : `the request failed with status ${response.status}`;
  const prefix = includeErrorCode && typeof code === "string" ? `${serverText(code, target.token, target.text)}: ` : "";
  throw new Error(`${target.label}: ${prefix}${message}`);
}

/** The most of a server's own text a refusal prints. */
const MAX_SERVER_TEXT = 500;

/**
 * A server's own text as one terminal line (r5, ADDENDUM-4 R1/R2; r8 P2-1): the invocation's redactor (`remembered`) on the RAW
 * text first (a remembered value holding a tab, LF or CR is found as it is), THEN NORMALISED and masked whole (displayText: C0, C1, DEL,
 * zero-width, soft hyphen and bidi marks deleted, so a value split by them is the value again), THEN the redactor and the token again,
 * THEN displayText masks registered values and the token whole, cuts to MAX_SERVER_TEXT and drops a trailing start. Nothing after it deletes a character.
 */
function serverText(text: string, token: string, remembered?: (line: string) => string): string {
  const normal = displayText(remembered === undefined ? text : remembered(text), { remembered: [token] }); // the redactor on the RAW text first (a remembered value holding a tab, LF or CR, r8 P2-1), then normalised and masked whole
  const clean = splitLiteral(remembered === undefined ? normal : remembered(normal), token).join("[redacted]");
  return displayText(clean, { max: MAX_SERVER_TEXT, suffix: "…", remembered: [token] });
}

/**
 * JSON text with each DEL and C1 control (U+007F to U+009F) written as a \u00XX escape, so the value parses the same;
 * JSON.stringify escapes C0 controls itself. The same rule as the management verbs' --json output (deploy-list.ts).
 */
function escapeRawControls(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code >= 0x7f && code <= 0x9f ? `\\u00${code.toString(16)}` : char;
  }
  return out;
}

function join(base: string, route: string): string {
  return `${regExpReplace(base, /\/+$/, "")}${route}`;
}

function wholeSeconds(value: string): number {
  const number = regExpTest(/^\d+$/, value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(number) || number < 1) throw new Error(`--timeout takes whole seconds, got ${JSON.stringify(terminalText(value))}`);
  return number;
}
export { deploymentRequest };

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { displayText } from "./display-cut.js";
import { pathSegment } from "./path-segment.js";
