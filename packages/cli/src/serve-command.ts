// `omega serve`: the production agent server for a Studio project (packages/agent-server). The flag table
// is the seam (one row per flag); parsing, help and the command live here, the server in @omega/agent-server.
import { ownField } from "./own-fields.js";
import { omegaDocsUrl } from "./docs-urls.js";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_SERVE_GRACE_MS, DEFAULT_SERVE_HOST, DEFAULT_SERVE_PORT, resolveServeToken, SERVE_TOKEN_ENV, ServeTokenError, startAgentServer,
  prepareManagedRevisionServer, type AgentServerOptions, type AgentServerHandle, type ManagedRevisionServer, type ServeToken
} from "@omega/agent-server";
import { checkStudioRunStoreUrl, normalizeStudioOrigin } from "@omega/studio";
import { isOmegaCliUsageError } from "./cli-strict-flags.js"; import { sharedTokenFileWarning } from "./serve-token-file-mode.js";
import { readServeChannelsConfig, serveChannelStartupRefusal, type ServeChannelsConfig } from "./serve-channels-config.js";

/** Where `omega serve` keeps runs, relative to the project directory, unless --store names another file. */
export const DEFAULT_SERVE_STORE_PATH = path.join(".omega", "serve", "studio.sqlite");

/** The channels from --channels-config (gmail, slack, teams, telegram, whatsapp) are absent without the flag. */
export interface ServeArgs extends ServeChannelsConfig {
  readonly projectPath: string;
  readonly host: string;
  readonly port: number;
  readonly storePath: string;
  /** `--run-store-url`, else OMEGA_STUDIO_RUN_STORE_URL: the run path on Postgres (hybrid; agent-server.ts runStoreUrl). */
  readonly runStoreUrl?: string;
  readonly revisionMode?: "bootstrap" | "candidate"; readonly revisionControlPort?: number; readonly revisionAdmissionGeneration?: number;
  readonly tokenFile?: string;
  readonly createTokenFile: boolean;
  readonly studio?: boolean;
  readonly allowOrigins: readonly string[];
  readonly publicOrigin?: string;
  /** `--memory-store`: the FileMemoryStore file `omega chat --memory-store` writes, served by the project memory routes. */
  readonly memoryStorePath?: string;
  readonly graceMs: number; /** Promoted context repair policies the project's runs consult, and the context records they prefer. */ readonly contextRepairPolicyRecordStore?: string; readonly contextStore?: string;
}

interface ServeDraft {
  project?: string; host: string; port: number; store?: string; tokenFile?: string; createTokenFile: boolean; studio?: boolean;
  origins: string[]; graceMs: number; contextRepairPolicyRecordStore?: string; contextStore?: string; channelsConfig?: string; publicOrigin?: string;
  revisionMode?: "bootstrap" | "candidate"; revisionControlPort?: number; revisionAdmissionGeneration?: number; runStoreUrl?: string; memoryStore?: string;
}

interface ServeFlag {
  readonly names: readonly string[];
  readonly value?: string;
  readonly help: string;
  apply(draft: ServeDraft, value: string): void;
}

/** The env `omega serve` reads a run store URL from when --run-store-url is not given. */
export const SERVE_RUN_STORE_URL_ENV = "OMEGA_STUDIO_RUN_STORE_URL";

/** A postgres:// or postgresql:// URL, else a refusal that names no part of the value. */
function serveRunStoreUrl(value: string, source = "--run-store-url"): string {
  try { checkStudioRunStoreUrl(value); } catch (error) {
    // The run store's own refusal is fixed text naming no part of the URL (a missing field or sslmode); say which.
    const fields = error instanceof Error && error.name === "StudioRunStoreUrlError" && error.message.startsWith("The run store URL must name");
    throw new Error(fields ? `${source}: ${(error as Error).message}` : `${source} must be a postgres:// or postgresql:// URL.`);
  }
  return value;
}

/** Every `omega serve` flag (seam): one row each. A flag without `value` takes none. */
export const SERVE_FLAGS: readonly ServeFlag[] = [
  { names: ["--revision-mode"], value: "<bootstrap|candidate>", help: "managed bootstrap or read-only preparation awaiting acknowledgement", apply: (d, v) => {
    if (v !== "bootstrap" && v !== "candidate") throw new Error("--revision-mode must be bootstrap or candidate");
    d.revisionMode = v;
  } },
  { names: ["--revision-control-port"], value: "<n>", help: "managed control listener on 127.0.0.1 (required with --revision-mode)", apply: (d, v) => { d.revisionControlPort = parseInteger(v, "--revision-control-port", 0, 65535); } },
  { names: ["--revision-admission-generation"], value: "<n>", help: "expected admission generation (required for bootstrap)", apply: (d, v) => { d.revisionAdmissionGeneration = parseInteger(v, "--revision-admission-generation", 0, Number.MAX_SAFE_INTEGER - 1); } },
  { names: ["--project", "-p"], value: "<dir|omega.studio.json>", help: "the project to serve (default: this directory)", apply: (d, v) => { d.project = v; } },
  { names: ["--host"], value: "<address>", help: `address to bind (default ${DEFAULT_SERVE_HOST}; 0.0.0.0 in a container)`, apply: (d, v) => { d.host = v; } },
  { names: ["--port"], value: "<n>", help: `port to listen on (default ${DEFAULT_SERVE_PORT}; 0 picks a free one)`, apply: (d, v) => { d.port = parseInteger(v, "--port", 0, 65535); } },
  { names: ["--store"], value: "<path>", help: `the durable SQLite run store (default ${DEFAULT_SERVE_STORE_PATH} in the project)`, apply: (d, v) => { d.store = v; } },
  { names: ["--run-store-url"], value: "<postgres://…>", help: `put the run path (runs, events, threads, keys, notices) on Postgres; datasets and the rest stay in --store (else ${SERVE_RUN_STORE_URL_ENV})`,
    apply: (d, v) => { d.runStoreUrl = serveRunStoreUrl(v); } },
  { names: ["--memory-store"], value: "<path>", help: "serve this chat memory file (the one omega chat --memory-store writes) at /studio/v1/memory/records, /blocks and /erase, for the operator only",
    apply: (d, v) => { if (v.trim() === "") throw new Error("--memory-store requires a path"); d.memoryStore = v; } },
  { names: ["--token-file"], value: "<path>", help: `read the bearer token from this file (else ${SERVE_TOKEN_ENV})`, apply: (d, v) => { d.tokenFile = v; } },
  { names: ["--create-token-file"], help: "write a new token to --token-file (0600) when it does not exist", apply: (d) => { d.createTokenFile = true; } },
  { names: ["--studio"], help: "serve the Studio page and its assets (the default; also overrides OMEGA_SERVE_NO_STUDIO, and serves the page on a non-loopback --host with no auth handler)", apply: (d) => { d.studio = true; } },
  { names: ["--no-studio"], help: "leave the Studio page and its assets out (/docs and the OpenAPI document are always served)", apply: (d) => { d.studio = false; } },
  { names: ["--allow-origin"], value: "<origin>", help: "a browser origin that may call the server with the token (repeatable)", apply: (d, v) => { d.origins.push(parseOrigin(v)); } },
  { names: ["--public-origin"], value: "<origin>", help: "the HTTPS origin A2A Agent Cards advertise (http only on a loopback host; default OMEGA_SERVE_PUBLIC_ORIGIN, else the bound loopback address)", apply: (d, v) => { d.publicOrigin = v; } },
  { names: ["--grace-ms"], value: "<n>", help: `on SIGTERM, how long in-flight runs may finish (default ${DEFAULT_SERVE_GRACE_MS})`,
    apply: (d, v) => { d.graceMs = parseInteger(v, "--grace-ms", 0, 600_000); } }, { names: ["--context-repair-policy-record-store"], value: "<path>", help: "apply the promoted context repair policies in this file (.json, or SQLite .sqlite/.sqlite3/.db) to the project's runs", apply: (d, v) => { d.contextRepairPolicyRecordStore = v; } }, { names: ["--context-store"], value: "<path>", help: "with --context-repair-policy-record-store: the context records the policies prefer (default .omega/contexts.json in the project)", apply: (d, v) => { d.contextStore = v; } },
  { names: ["--channels-config"], value: "<path>", help: 'channel config JSON, { "gmail": [ ... ], "slack": [ ... ], "teams": [ ... ], "telegram": [ ... ], "whatsapp": [ ... ] }: the channels the server answers (credentials as env variable names, never values)',
    apply: (d, v) => { d.channelsConfig = v; } }
];

export function parseServeArgs(args: readonly string[], cwd = currentDirectory(), env: NodeJS.ProcessEnv = process.env): ServeArgs {
  const draft: ServeDraft = { host: DEFAULT_SERVE_HOST, port: DEFAULT_SERVE_PORT, createTokenFile: false, origins: [], graceMs: DEFAULT_SERVE_GRACE_MS };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    const flag = SERVE_FLAGS.find((item) => item.names.includes(name));
    if (flag === undefined && name === "--spec") {
      throw new Error("omega serve serves a Studio project (--project <dir|omega.studio.json>). Serving an agent spec file (--spec) " +
        "is part of the hosted Future AGI product; connect this client to a hosted Omega server with --server.");
    }
    if (flag === undefined) throw new Error(`Unknown omega serve option ${JSON.stringify(arg)}. ${serveUsage()}`);
    if (flag.value === undefined) {
      if (equals > 0) throw new Error(`${name} takes no value`);
      flag.apply(draft, "");
      continue;
    }
    flag.apply(draft, equals > 0 ? arg.slice(equals + 1) : requiredValue(args, ++index, name));
  }
  const projectPath = path.resolve(cwd, draft.project ?? ".");
  if (!existsSync(projectPath)) throw new Error(`Project was not found: ${draft.project ?? "the current directory"}`);
  const root = statSync(projectPath).isFile() ? path.dirname(projectPath) : projectPath;
  if (draft.host.trim() === "") throw new Error("--host requires an address");
  const revisionMode = Object.hasOwn(draft, "revisionMode") ? draft.revisionMode : undefined;
  const revisionControlPort = Object.hasOwn(draft, "revisionControlPort") ? draft.revisionControlPort : undefined;
  const revisionAdmissionGeneration = Object.hasOwn(draft, "revisionAdmissionGeneration") ? draft.revisionAdmissionGeneration : undefined;
  if ((revisionMode === undefined) !== (revisionControlPort === undefined) ||
      (revisionMode === undefined && revisionAdmissionGeneration !== undefined) || (revisionMode === "bootstrap" && revisionAdmissionGeneration === undefined)) {
    throw new Error("Managed serving requires --revision-mode and --revision-control-port; bootstrap also requires --revision-admission-generation");
  }
  const flagUrl = Object.hasOwn(draft, "runStoreUrl") ? draft.runStoreUrl : undefined;
  const envUrl = Object.hasOwn(env, SERVE_RUN_STORE_URL_ENV) && env[SERVE_RUN_STORE_URL_ENV] !== "" ? env[SERVE_RUN_STORE_URL_ENV] : undefined;
  const runStoreUrl = flagUrl ?? (envUrl === undefined ? undefined : serveRunStoreUrl(envUrl, SERVE_RUN_STORE_URL_ENV));
  return {
    ...(runStoreUrl === undefined ? {} : { runStoreUrl }),
    ...(revisionMode === undefined ? {} : { revisionMode, revisionControlPort: revisionControlPort! }),
    ...(revisionAdmissionGeneration === undefined ? {} : { revisionAdmissionGeneration }),
    projectPath, host: draft.host.trim(), port: draft.port,
    storePath: draft.store === undefined ? path.resolve(root, DEFAULT_SERVE_STORE_PATH) : path.resolve(cwd, draft.store),
    ...(draft.tokenFile === undefined ? {} : { tokenFile: path.resolve(cwd, draft.tokenFile) }),
    ...(draft.memoryStore === undefined ? {} : { memoryStorePath: path.resolve(cwd, draft.memoryStore) }),
    createTokenFile: draft.createTokenFile, ...(Object.hasOwn(draft, "studio") ? { studio: draft.studio! } : {}), allowOrigins: [...new Set(draft.origins)], ...(draft.publicOrigin === undefined ? {} : { publicOrigin: draft.publicOrigin }), graceMs: draft.graceMs, ...serveContextRepairPolicyArgs(draft, root, cwd),
    ...(draft.channelsConfig === undefined ? {} : readServeChannelsConfig(path.resolve(cwd, draft.channelsConfig), env))
  };
}

export function serveHelp(): string {
  const rows = SERVE_FLAGS.map((flag) => { const usage = `${flag.names.join(", ")} ${flag.value ?? ""}`; return `  ${usage.padEnd(40)}${usage.length >= 40 ? " " : ""} ${flag.help}`; });
  return [
    serveUsage(),
    "",
    "Serve a Studio project over /studio/v1 (threads, runs, streams, state and history).",
    "No hot reload or --inspect option; the Studio page is served on a loopback address, or with an auth handler, unless --no-studio is given.",
    "After origin and bearer-token checks, node-source, session model-key set and forget,",
    "Try this call, deploy and sample operations, and stopping, resuming and erasing the deployment, are for the deployment's operator only;",
    "an app user is refused with 403 forbidden at the front server.",
    "The project's code runs in a worker",
    `process; a worker that exits is started again. After 3 exits within 30 s the server waits before the next start: 30 s,\nthen longer each time, up to 5 minutes. Each exit, wait and restart is a line on stderr.\n${STUCK_APPROVAL_RECOVERY_HELP}`,
    "On a non-loopback --host with no auth handler the page stays off, and the server says so, unless --studio is given.",
    "",
    `GET/HEAD /health needs no bearer token; GET/HEAD /docs and /studio/v1/openapi.json are token-free but origin-checked.`,
    `On a loopback address, or with an auth handler, and unless --no-studio is given, GET/HEAD /, /index.html and /assets/* are also token-free but origin-checked. OPTIONS is origin-checked, not token-checked. Other requests need the token from --token-file or ${SERVE_TOKEN_ENV}`,
    "(never from the command line). Either may hold the token's digest, sha256:<64 hex digits>, instead: the server",
    "then uses the digest as its configured authentication value (omega deploy does this). The variable is removed from the worker's",
    "environment, but the worker runs as the same user, so only a digest keeps the token out of reach of the",
    "project's code. GET /health answers 200 once the worker is ready and 503 while it starts, fails or the",
    "server drains, with the deployment name and revision `omega deploy` stamped into the environment. Runs",
    "are kept in a durable SQLite store (--store).",
    "",
    "On SIGTERM or SIGINT the server drains: /health turns 503 and new runs are refused with 503 while",
    "in-flight runs get --grace-ms to finish. For a run marked interrupted, use Continue after restarting",
    "with the same store and a saved checkpoint. The server speaks plain HTTP:",
    "put TLS in front of it before exposing it beyond this machine.",
    "",
    "Options:",
    ...rows, "", "Token file and digest (omega serve token --help):", `  ${SERVE_TOKEN_USAGE}  create or reuse a 0600 token file; print only its sha256 digest`
  ].join("\n");
}

/**
 * Where the Studio page's key card says the token is: the token file serve read (its command prints the token) or
 * OMEGA_SERVE_TOKEN. Only when that source holds the token itself: a source that holds only the `sha256:` digest
 * opens no page, so the card keeps its general words.
 */
export function serveTokenSourceOption(token: ServeToken): Pick<AgentServerOptions, "tokenSource"> {
  if (ownField(token, "token") === undefined) return {};
  return { tokenSource: token.file === undefined ? { kind: "env" } : { kind: "file", file: token.file } };
}

/** The --channels-config channels, each under startAgentServer's option of the same name; none without the flag. */
function channelOptions(parsed: ServeArgs): ServeChannelsConfig {
  const { gmail, slack, teams, telegram, whatsapp } = parsed;
  return {
    ...(gmail === undefined ? {} : { gmail }), ...(slack === undefined ? {} : { slack }), ...(teams === undefined ? {} : { teams }),
    ...(telegram === undefined ? {} : { telegram }), ...(whatsapp === undefined ? {} : { whatsapp })
  };
}

function serveUsage(): string {
  return "omega serve [--project <dir|omega.studio.json>] [--host <address>] [--port <n>] [--store <path>] " +
    "[--token-file <path> [--create-token-file]] [--memory-store <path>] [--no-studio] [--allow-origin <origin>]... [--public-origin <origin>] [--grace-ms <n>] [--context-repair-policy-record-store <path> [--context-store <path>]] [--channels-config <path>]";
}

export interface ServeCommandIo {
  readonly print: (line: string) => void;
  readonly printError: (line: string) => void;
  /** Aborting it stops the server as SIGTERM does (embedding and tests). */
  readonly stop?: AbortSignal;
}

const DEFAULT_IO: ServeCommandIo = {
  print: (line) => { process.stdout.write(`${line}\n`); },
  printError: (line) => { process.stderr.write(`${line}\n`); }
};

/** Starts the server and returns once it has stopped (0) or could not start (1; 2 for a usage or channel refusal); other start refusals are thrown. */
async function serveCommand(args: readonly string[], io: ServeCommandIo = DEFAULT_IO): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.print(serveHelp());
    return 0;
  }
  let parsed: ServeArgs;
  let token: ServeToken;
  try {
    parsed = parseServeArgs(args);
    token = resolveServeToken({ ...(parsed.tokenFile === undefined ? {} : { tokenFile: parsed.tokenFile }), createTokenFile: parsed.createTokenFile });
  } catch (error) {
    io.printError(error instanceof ServeTokenError || error instanceof Error ? error.message : String(error));
    return isOmegaCliUsageError(error) ? 2 : 1;
  } const warning = sharedTokenFileWarning(token); if (warning !== undefined) io.printError(`omega serve: ${warning}`);
  const options: AgentServerOptions = {
    projectPath: parsed.projectPath, host: parsed.host, port: parsed.port, token: token.token ?? token.digest, storePath: parsed.storePath,
    ...serveTokenSourceOption(token),
    ...(parsed.runStoreUrl === undefined ? {} : { runStoreUrl: parsed.runStoreUrl }),
    ...(parsed.memoryStorePath === undefined ? {} : { projectMemoryStorePath: parsed.memoryStorePath }),
    ...(Object.hasOwn(parsed, "studio") ? { studio: parsed.studio! } : {}), allowOrigins: parsed.allowOrigins, ...(parsed.publicOrigin === undefined ? {} : { publicOrigin: parsed.publicOrigin }), graceMs: parsed.graceMs, ...channelOptions(parsed),
    ...(parsed.contextRepairPolicyRecordStore === undefined ? {} : { contextRepairPolicies: { recordStore: parsed.contextRepairPolicyRecordStore, ...(parsed.contextStore === undefined ? {} : { contextStore: parsed.contextStore }) } })
  };
  if (Object.hasOwn(parsed, "revisionMode")) return serveManagedRevision(options, parsed, io).catch(() => {
    io.printError("omega serve: managed revision startup failed"); return 1;
  });
  let handle: AgentServerHandle;
  try { handle = await startAgentServer({ ...options, suppressRelativeA2aWarning: true }); }
  catch (error) {
    // Each channel's own validator (resolveGmailChannel, resolveSlackChannel, ...) runs during startup, before the server
    // listens, and names no field.
    const refusal = serveChannelStartupRefusal(parsed, error);
    if (refusal !== undefined) { io.printError(refusal); return 2; } // every other refusal is re-thrown as it is (the bin prints it, exit 1)
    if (studioModuleScopeRefusal(error)) io.printError(SERVE_NOT_STARTED_LINE); throw error;
  }
  for (const line of serveBannerLines(handle, token, process.stdout.isTTY === true)) io.print(line);
  for (const line of serveSkippedLines(handle)) io.printError(line); const ready = new AbortController(), readyBlock = printServeReadyBlock(handle, token, io.print, ready.signal, { tokenInStudioLink: serveBannerLines(handle, token, process.stdout.isTTY === true).some((line) => line.startsWith("  Studio  ") && line.includes("/#t=")) }); // a terminal's signed-in Studio link carries the token: the Ready block says so
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = (signal: NodeJS.Signals) => {
      if (stopping) {
        io.printError(`omega serve: second ${signal}; stopping now`);
        process.exit(1);
      }
      stopping = true; ready.abort();
      io.print(`omega serve: ${signal}; draining (new runs refused, in-flight runs get ${parsed.graceMs} ms)`);
      void handle.close().then((report) => {
        const queued = Object.hasOwn(report, "queued") ? report.queued : 0;
        const executing = (Object.hasOwn(report, "unfinished") ? report.unfinished : 0) - queued;
        if (executing === 0 && queued === 0) io.print("omega serve: stopped; every run had finished");
        if (executing > 0) io.print(serveIncompleteShutdown(executing));
        if (queued > 0) io.print(`omega serve: stopped; ${queued} run(s) remained queued`);
      }, (error: unknown) => {
        io.printError(`omega serve: shutdown incomplete: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}`);
        process.exitCode = 1;
      }).finally(() => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    if (io.stop !== undefined) {
      if (io.stop.aborted) stop("SIGTERM");
      else io.stop.addEventListener("abort", () => stop("SIGTERM"), { once: true });
    }
  });
  await readyBlock; return typeof process.exitCode === "number" ? process.exitCode : 0;
}

async function serveManagedRevision(options: AgentServerOptions, parsed: ServeArgs, given: ServeCommandIo): Promise<number> {
  const io = Object.assign(Object.create(null), given) as ServeCommandIo;
  const server: ManagedRevisionServer = prepareManagedRevisionServer({ ...options, revisionMode: parsed.revisionMode!, revisionControlPort: parsed.revisionControlPort!,
    ...(Object.hasOwn(parsed, "revisionAdmissionGeneration") ? { revisionAdmissionGeneration: parsed.revisionAdmissionGeneration! } : {}),
    // omega deploy stop|start|status: the control endpoint's POST /revision/stop, /revision/resume and GET /revision/stop-state (control
    // credential only) act on or read this boot's own Studio deployment stop, refused until the revision serves; never during this call.
    deploymentStopControl: { stop: request => server.deploymentStop.stop(request), resume: request => server.deploymentStop.resume(request), state: () => server.deploymentStop.state!() },
    onActive: receipt => io.print(`omega serve: revision active; admission generation ${receipt.committedAdmissionGeneration}`) });
  let stopping = false, result = 0;
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  const stop = () => {
    if (stopping) return;
    stopping = true;
    io.print("omega serve: stopping managed revision");
    void server.close().catch(() => { result = 1; io.printError("omega serve: managed revision shutdown incomplete"); }).finally(finish);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  io.stop?.addEventListener("abort", stop, { once: true });
  try {
    if (io.stop?.aborted) stop();
    if (!stopping) {
      const ready = await server.ready();
      if (!stopping && ready.phase === "prepared") io.print(`omega serve: revision prepared; waiting for acknowledgement (control 127.0.0.1:${ready.controlPort})`);
    }
    await stopped;
  } catch (error) {
    // A channel's own refusal is the same usage error (exit 2, with the fields to check) as on the plain path.
    const refusal = stopping ? undefined : serveChannelStartupRefusal(parsed, error);
    if (refusal !== undefined) { result = 2; io.printError(refusal); }
    else if (!stopping) { result = 1; io.printError("omega serve: managed revision startup failed"); }
    stop();
    await stopped;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    io.stop?.removeEventListener("abort", stop);
  }
  return result;
}

/** The banner's Auth line on a server with project authentication: the serve bearer identifies the endpoint, not a user. */
const SERVE_PROJECT_AUTH_LINE = "  Auth    with project authentication, send Authorization: Bearer <token> plus an x-omega-project-authorization user credential; --token-file alone identifies no user";

/** What `omega serve` prints once it listens: the token only in a loopback terminal's sign-in link (studioLines). */
export function serveStartLines(handle: AgentServerHandle, token: ServeToken, terminal = false): string[] {
  const entries = handle.project.entries;
  const failing = entries.filter((entry) => entry.loadError !== undefined);
  const tokenFrom = token.source === "env" ? SERVE_TOKEN_ENV : `${token.file ?? "the token file"}${token.source === "created" ? " (created)" : ""}`;
  const which = token.token === undefined ? `the token whose digest is in ${tokenFrom}` : `the token in ${tokenFrom}`;
  // A wildcard bind is not a place a client can connect to: show the loopback address Next and Check it use (127.0.0.1
  // or [::1], never localhost, which may resolve to the other family) and say the server listens everywhere.
  const wildcard = handle.host === "0.0.0.0" || handle.host === "::";
  const shownUrl = wildcard ? serveLoopbackUrl(handle) ?? handle.url : handle.url;
  return [
    `Omega agent server: ${handle.project.name}, ${entries.length} entr${entries.length === 1 ? "y" : "ies"}` +
      serveEntryNames(entries.map((entry) => entry.id), failing.length),
    `  URL     ${shownUrl}  (${wildcard ? "listening on all interfaces; " : ""}health: /health, API: /studio/v1)`,
    serveTokenLine(token, which), ...(handle.projectAuthentication === true ? [SERVE_PROJECT_AUTH_LINE] : []),
    `  Store   ${handle.storePath}`,
    // RC walk 10 R6: a link the user can open as printed. Only a loopback terminal with a token from a file or created here
    // gets the token, in the link's fragment; elsewhere the page asks for it.
    ...(handle.studioPage ? studioLines(handle, token, shownUrl, terminal) : [handle.studioNotice !== undefined
      ? "  Studio  off (no auth handler on a non-loopback address; --studio serves the page)"
      : "  Studio  off (started with --no-studio or OMEGA_SERVE_NO_STUDIO=1; start without them to serve the page)"]),
    ...(handle.allowedOrigins.length === 0 ? [] : [`  Origins ${handle.allowedOrigins.join(", ")}`]),
    ...a2aCardLines(handle, entries.filter((entry) => entry.loadError === undefined).map((entry) => entry.id)),
    ...failing.map((entry) => `  ! ${entry.id}: ${entry.loadError!.message}`),
    ...serveNextLines(handle, token)
  ];
}

/**
 * The Studio line. On a loopback bind with no allowed origins and a token from a file or created here, as omega dev does: a
 * terminal gets the link with the token in its fragment (the browser does not send it), anything else a command that prints
 * it from the token file. A token from OMEGA_SERVE_TOKEN, or any other bind, gets the paste line.
 */
function studioLines(handle: AgentServerHandle, token: ServeToken, shownUrl: string, terminal: boolean): string[] {
  const paste = `  Studio  ${shownUrl}/  (paste it when the page asks for the server token)`;
  const local = handle.host === "localhost" || handle.host === "::1" || (isIP(handle.host) === 4 && handle.host.startsWith("127."));
  if (!local || handle.allowedOrigins.length > 0 || !serveTokenIsOwn(token) || token.source === "env" || token.file === undefined) return [paste];
  if (terminal) return [`  Studio  ${shownUrl}/#t=${ownField(token, "token")}  (opens signed in; the token stays in the fragment, which the browser does not send)`];
  return [paste, `  Sign in echo "${shownUrl}/#t=$(cat ${shellWord(token.file)})"  (prints a link that opens signed in)`];
}

/** One line per langgraph.json that was skipped while nothing can run, so "0 entries" is explained. Fixed text only. */
export function serveSkippedLines(handle: AgentServerHandle): string[] {
  if (handle.project.entries.some((entry) => entry.body?.fixture !== undefined)) return [];
  return (handle.project.skippedConfigs ?? []).map((skipped) => `${skipped.file} was not loaded: ${skipped.reason} Fix: ${skipped.fix}`);
}

/** The header's entry ids (the first 6, then how many more) and how many did not load: " (workflow, agent)". */
function serveEntryNames(ids: readonly string[], failing: number): string {
  if (ids.length === 0) return "";
  const shown = ids.length > 6 ? `${ids.filter((_, index) => index < 6).join(", ")}, +${ids.length - 6} more` : ids.join(", ");
  return ` (${shown}${failing === 0 ? "" : `; ${failing} with a load error`})`;
}

/** The Token line: the file and how to send what it holds, or where the token (or only its digest) comes from. */
function serveTokenLine(token: ServeToken, which: string): string {
  if (!serveTokenIsOwn(token) || token.source === "env" || token.file === undefined) return `  Token   Authorization: Bearer <${which}>`;
  return `  Token   ${token.file} (${token.source === "created" ? "created, readable only by you; " : ""}send its contents as Authorization: Bearer)`;
}

/**
 * The next command to run and a check, as runnable as printed: the first entry the server can run (no load error, an
 * app to run it with: the server's own `executions` rule) with an input its inputSchema accepts, a loopback URL (runs and doctor take plain HTTP only
 * there; a server bound to every address answers on loopback), and the token file. None when the server holds only the
 * token's digest, or listens on another address only.
 */
function serveNextLines(handle: AgentServerHandle, token: ServeToken): string[] {
  const url = serveLoopbackUrl(handle);
  if (url === undefined || !serveTokenIsOwn(token)) return [];
  const file = token.source === "env" || token.file === undefined ? "<file with the token>" : shellWord(token.file);
  const first = handle.project.entries.find((entry) => entry.loadError === undefined && entry.body?.fixture !== undefined);
  return [
    // With project authentication the run also needs a user credential: the suggested command names the option that sends it.
    ...(first === undefined ? [] : [`Next: omega runs create --entry ${shellWord(first.id)} --input ${shellWord(JSON.stringify(serveNextInput(first.inputSchema)))} --server ${url} --token-file ${file}`
      + (handle.projectAuthentication === true ? " --project-auth-file <file with a user credential>" : "")]),
    `Check it: omega doctor --server ${url} --token-file ${file}`
  ];
}

/**
 * The input the Next line sends: "hello" for an entry that declares no object input, else an object that fills each
 * required property of the entry's inputSchema (its first example, default or enum value; "hello" for a string, its
 * minimum or 1 for a number, false for a boolean), so a workflow that reads `input.message` gets a message.
 * The schema is the project's JSON: own fields only. "hello" when a required property has none of these.
 */
export function serveNextInput(schema: unknown): unknown {
  if (!isPlainRecord(schema) || ownValue(schema, "type") !== "object") return "hello";
  const properties = ownValue(schema, "properties");
  const required = ownValue(schema, "required");
  const names = Array.isArray(required) ? required.filter((name): name is string => typeof name === "string") : [];
  const input: Record<string, unknown> = {};
  for (const name of names) {
    const property = isPlainRecord(properties) ? ownValue(properties, name) : undefined;
    const value = isPlainRecord(property) ? sampleValue(property) : undefined;
    if (value === undefined) return "hello";
    input[name] = value;
  }
  return input;
}

/** A value a property schema accepts: its first example, default or enum value, else one for its type. */
function sampleValue(property: Record<string, unknown>): unknown {
  const examples = ownValue(property, "examples");
  if (Array.isArray(examples) && examples.length > 0 && examples[0] !== undefined) return examples[0];
  if (Object.hasOwn(property, "default") && property.default !== undefined) return property.default;
  const choices = ownValue(property, "enum");
  if (Array.isArray(choices) && choices.length > 0 && choices[0] !== undefined) return choices[0];
  const type = ownValue(property, "type");
  if (type === "string") return "hello";
  if (type === "number" || type === "integer") {
    const minimum = ownValue(property, "minimum");
    return typeof minimum === "number" && Number.isFinite(minimum) && (type === "number" || Number.isInteger(minimum)) ? Math.max(minimum, 1) : 1;
  }
  if (type === "boolean") return false;
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Whether the server was given the token itself (its own `token` field), not only its digest. */
function serveTokenIsOwn(token: ServeToken): boolean {
  return Object.hasOwn(token, "token") && token.token !== undefined;
}

/** The URL this CLI may call over plain HTTP for the address the server listens on (runs-remote.ts's loopback rule). */
export function serveLoopbackUrl(handle: Pick<AgentServerHandle, "host" | "port" | "url">): string | undefined {
  if (handle.host === "0.0.0.0") return `http://127.0.0.1:${handle.port}`;
  if (handle.host === "::") return `http://[::1]:${handle.port}`;
  const loopback = handle.host === "localhost" || handle.host === "::1" || (isIP(handle.host) === 4 && handle.host.startsWith("127."));
  return loopback ? handle.url : undefined;
}

const SHELL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_./:@%+=,-";

/** A word a POSIX shell reads back as itself: as is when it has only safe characters, else single-quoted. */
function shellWord(value: string): string {
  const safe = value !== "" && [...value].every((char) => SHELL_SAFE.includes(char));
  return safe ? value : `'${value.split("'").join("'\\''")}'`;
}

const A2A_ORIGIN_LABEL = {
  option: "--public-origin",
  env: "OMEGA_SERVE_PUBLIC_ORIGIN",
  deploy: "OMEGA_DEPLOY_PUBLIC_ORIGIN, set by the deployment",
  "loopback-bound": "loopback (for local clients)"
} as const;

/** An origin whose host is a wildcard bind address (0.0.0.0, ::): no client can connect to it. */
const WILDCARD_ORIGIN = /^https?:\/\/(?:0\.0\.0\.0|\[::\])(?::\d+)?$/;

/**
 * The A2A cards on one line (RC walk 10 R6): the first entry's card URL in full, up to two more entries as paths, then
 * how many more; and where the origin came from unless it is the bound loopback address. The bindings each card serves
 * are in docs/public-docs/deploy/a2a-endpoint.md. A relative card also gets the client error it causes.
 */
function a2aCardLines(handle: AgentServerHandle, ids: readonly string[]): string[] {
  const card = handle.a2aCardOrigin;
  if (card === undefined || ids.length === 0) return [];
  const relative = card.origin === undefined || card.source === "relative" || WILDCARD_ORIGIN.test(card.origin);
  const paths = ids.filter((_, index) => index < 3).map((id) => `/a2a/${encodeURIComponent(id)}`);
  const others = paths.filter((_, index) => index > 0);
  const also = others.length === 0 ? "" : `also ${others.join(", ")}${ids.length > 3 ? `, +${ids.length - 3} more` : ""}`;
  const origin = relative ? "relative: no public origin"
    : card.source === "loopback-bound" ? "" : `origin: ${A2A_ORIGIN_LABEL[card.source as Exclude<typeof card.source, "relative">]}`;
  const notes = [also, origin].filter((part) => part !== "").join("; ");
  return [
    `  A2A     ${relative ? "" : card.origin}${paths[0]}${notes === "" ? "" : `  (${notes})`}`,
    ...(relative ? ["  A2A     A2A SDK clients will report: Request URL is missing an 'http://' or 'https://' protocol (set --public-origin https://<host>)"] : [])
  ];
}

function requiredValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function parseInteger(value: string, flag: string, min: number, max: number): number {
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${flag} must be an integer from ${min} to ${max}, got ${JSON.stringify(value)}`);
  return number;
}

function parseOrigin(value: string): string {
  try { return normalizeStudioOrigin(value); }
  catch (error) { throw new Error(`--allow-origin ${error instanceof Error ? error.message : String(error)}`); }
}

/**
 * `--context-repair-policy-record-store` (it must exist) and `--context-store` (default
 * .omega/contexts.json in the project, which must exist too), resolved; `--context-store` alone is refused.
 */
function serveContextRepairPolicyArgs(draft: ServeDraft, root: string, cwd: string): { contextRepairPolicyRecordStore?: string; contextStore?: string } {
  if (draft.contextRepairPolicyRecordStore === undefined) {
    if (draft.contextStore !== undefined) throw new Error("--context-store is read only with --context-repair-policy-record-store");
    return {};
  }
  const recordStore = path.resolve(cwd, draft.contextRepairPolicyRecordStore);
  if (!existsSync(recordStore)) throw new Error(`Context repair policy record store not found: ${recordStore}`);
  const contextStore = draft.contextStore === undefined ? path.resolve(root, ".omega", "contexts.json") : path.resolve(cwd, draft.contextStore);
  if (!existsSync(contextStore)) throw new Error(`Context store not found: ${contextStore} (the context records the policies prefer; pass --context-store)`);
  return { contextRepairPolicyRecordStore: recordStore, contextStore };
}

/**
 * What `omega serve` prints when Studio refuses the project before the server listens. The error is then re-thrown as it
 * is, and the bin's error printer (index.ts) prints its message below this line and exits 1. It names no cause of its own:
 * module-scope.ts's project-core refusal is a catch-all. Kept below the code so the line numbers above are unchanged.
 */
const SERVE_NOT_STARTED_LINE = "omega serve: the server did not start, so nothing is being served (the reason is below).";

/**
 * Studio's module-scope refusal: ModuleScopeError (module-scope.ts) and ProjectCoreAdmissionError (worker/project-core-entry-scope.ts)
 * carry code ERR_OMEGA_MODULE_SCOPE. Thrown in the worker, it reaches this process as a StudioIpcRemoteError (worker/ipc.ts),
 * which keeps the name and code as own fields but not the class, so the code is the match, never the class or the text.
 */
function studioModuleScopeRefusal(error: unknown): boolean {
  return error instanceof Error && Object.getOwnPropertyDescriptor(error, "code")?.value === "ERR_OMEGA_MODULE_SCOPE";
}

const STUCK_APPROVAL_CONFLICT = 'HTTP 409 invalid_run with\n"Workflow run <runId> is already being resumed by another caller."';
const STUCK_APPROVAL_RECOVERY_DOC = '"A worker exit can strand a workflow approval claim":' +
  `\n${omegaDocsUrl("help/known-issues#a-worker-exit-can-strand-a-workflow-approval-claim")}`;

const STUCK_APPROVAL_RECOVERY_HELP = "A workflow approval can stay waiting after a worker exit.\n" +
  `If retrying the approval returns ${STUCK_APPROVAL_CONFLICT},\nsee ${STUCK_APPROVAL_RECOVERY_DOC}`;

function serveIncompleteShutdown(executing: number): string {
  return `omega serve: stopped; ${executing} in-flight run(s) did not finish during the grace period. ` +
    "Use Continue for runs marked interrupted with a saved checkpoint. " +
    `If a waiting approval retry returns ${STUCK_APPROVAL_CONFLICT}, see ${STUCK_APPROVAL_RECOVERY_DOC}`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
import { SERVE_TOKEN_USAGE } from "./serve-token-command.js";
import { isIP } from "node:net";

/**
 * `omega serve` as exported (serveCommand): the command above, and a Studio module-scope refusal of a project whose own @omega/core is not the core this omega
 * runs is thrown as the refusal envelope SERVE_PROJECT_CORE_MISMATCH (serve-project-core.ts); Studio's own check decides
 * the refusal, this only names its cause and the command that serves the project.
 */
async function serveCommandRefusing(args: readonly string[], io: ServeCommandIo = DEFAULT_IO): Promise<number> {
  try { return await serveCommand(args, io); }
  catch (error) { throw (studioModuleScopeRefusal(error) && error instanceof Error && error.message === STUDIO_PROJECT_CORE_REFUSAL ? serveProjectCoreRefusalOf(error, args) : undefined) ?? error; }
}

/** The precise refusal for the project these serve arguments name, or undefined to keep Studio's refusal as it is. */
function serveProjectCoreRefusalOf(error: unknown, args: readonly string[]): ServeProjectCoreRefusal | undefined {
  let projectPath: string;
  try { projectPath = parseServeArgs(args).projectPath; } catch { return undefined; }
  return serveProjectCoreRefusal(error instanceof Error ? error.message : String(error), projectPath, args);
}

// The command as callers import it: the body above keeps its own name, serveCommand, as the no-proto-reads baseline records it.
export { serveCommandRefusing as serveCommand };

// Imported last (imports are hoisted) so the cited line numbers above stay as they are.
import { printServeReadyBlock } from "./serve-ready.js";
import { serveProjectCoreRefusal, STUDIO_PROJECT_CORE_REFUSAL, type ServeProjectCoreRefusal } from "./serve-project-core.js";

function currentDirectory(): string {
  try { return process.cwd(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; throw new Error("The current directory was removed: change to a project directory and run the command again."); }
}

/**
 * The start banner as `omega serve` prints it: serveStartLines without its Studio row where the Ready block names the
 * page (serve-ready.ts). That is where Studio serves its page and the Ready block is expected: an entry can run (it has
 * a fixture, the runnable test GET /health applies), or the folder has no entries and no skipped langgraph.json.
 * Elsewhere the banner keeps the row and its reason. A terminal's signed-in link (studioLines) is kept: the Ready block
 * names the page without the token.
 */
function serveBannerLines(handle: AgentServerHandle, token: ServeToken, terminal = false): string[] {
  const lines = serveStartLines(handle, token, terminal);
  const entries = handle.project.entries;
  const readyExpected = entries.some((entry) => entry.loadError === undefined && entry.body?.fixture !== undefined)
    || (entries.length === 0 && (handle.project.skippedConfigs ?? []).length === 0);
  return handle.studioPage && readyExpected ? lines.filter((line) => !line.startsWith("  Studio  ") || line.includes("/#t=")) : lines;
}
