// The production agent server behind `omega serve`: one concern, putting the pieces together and taking
// them apart in order. The project's code runs in a Studio worker with reloading off and no inspector (no
// hot reload, no debugger); runs live in a durable SQLite store; the Studio protocol server answers on a
// private loopback port; the front server (front-server.ts) is the only listener the outside reaches, with
// the bearer token, health and draining. The front checks the token by its digest and hands Studio a token
// of its own, minted here and never written anywhere, so startup configuration can omit the original
// token. Studio answers as `omega serve`: /info names it and the deployment and revision a deploy stamped,
// and the OpenAPI document and /docs are worded for a deployment's bearer token. With `studio: false` (or OMEGA_SERVE_NO_STUDIO=1) the Studio
// page and its assets are off; the OpenAPI document and /docs stay. A thread run that names no multitask
// strategy is enqueued behind a busy run (plan decision D9). When the deployment gives a run events address
// (run-events/config.ts), every attempt's final state is written with its run notice and a sender delivers the
// notices; a run that names a webhook is refused on a server without one. A shutdown sends what it can of the queue.
// Crons (crons.ts) answer on a mount above Studio's and start each firing's run through Studio's own run start; none
// fires in a check container, and none fires once the server drains.

import { servePresetDecider, type PresetRunSource } from "./preset-decision.js";
import { studioPresetRunOf } from "@omega/studio-protocol";
import { defaultEntryOf } from "@omega/studio";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import {
  openPostgresRevisionLedger, revisionOverlapEnabled, type RevisionDrainState, listAllStudioRunCandidates, startStudioServer, StudioSessionKeys, STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV, STUDIO_CONTEXT_STORE_ENV, studioToolJournalEnv, withoutStudioToolJournalEnv, STUDIO_TOOL_JOURNAL_REQUIRED_ENV, StudioDevStore, StudioWorkerHost, checkStudioRunStoreUrl, openStudioRunStoreUrl,
  type StudioProject, type StudioServerHandle, type StudioDeploymentStop, MASK_KEY_ENV, parseStudioMaskKey
} from "@omega/studio";
import { studioChatTurnOf } from "@omega/studio-protocol";
import { SERVE_ACTION_TABLE, SERVE_ALLOW_ALL, SERVE_RUN_ANALYTICS_KEY, type ServeAuthenticate, type ServeAuthHandlers } from "./auth/actions.js";
import { loadProjectAuth } from "./auth/project-auth.js";
import { a2aTaskInScopeOf, bindThreadResourceAuth, interruptThreadOf, runThreadOf } from "./auth/thread-resources.js";
import type { ServeStorePolicy } from "./auth/store-policy.js";
export type { ServeStorePolicy } from "./auth/store-policy.js";
import { serveCrons, type ServeCrons } from "./crons.js";
import { configureDispatch } from "./dispatch-credential.js";
import { startFrontServer, type FrontServer } from "./front-server.js";
import { createRuntimeMetrics } from "./runtime-metrics.js";
import { SERVE_MOUNTS } from "./mounts/index.js";
import { threadPruneMount } from "./thread-prune.js"; import { presetDeleteMount } from "./preset-delete.js"; import { createLocalDeploymentsMount } from "./local-deployments.js";
import { createCustomMount } from "./mounts/custom.js";
import { createSlackChannelMount, resolveSlackChannel, type SlackChannelConfig } from "./mounts/channels-slack.js";
import { createGmailChannelMount, resolveGmailChannel, type GmailChannelConfig } from "./mounts/channels-gmail.js";
import { createTeamsChannelMount, resolveTeamsChannel, type TeamsChannelConfig } from "./mounts/channels-teams.js";
import { createTelegramChannelMount, resolveTelegramChannel, type TelegramChannelConfig } from "./mounts/channels-telegram.js";
import { createWhatsAppChannelMount, resolveWhatsAppChannel, type WhatsAppChannelConfig } from "./mounts/channels-whatsapp.js";
import { ChannelInbox } from "./mounts/channel-inbox.js"; import { channelRunControlSource } from "./mounts/channel-run-control.js";
import { channelSpeechProviderFromEnv } from "../channels/channel-speech.js";
import { CHANNEL_RUN_BODY_BYTES } from "./mounts/channel-run-body.js";
import { deploymentStamp, readServeActivity, serveHealth } from "./health.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { heldRunEventsSentence, readServeRunEvents, withoutRunEventsCredential } from "./run-events/config.js";
import { ServeRunEventsSender, serveRunEventsNotices } from "./run-events/sender.js";
import { isServeTokenDigest, mintServeToken, serveTokenDigest, withoutServerCredentials } from "./token.js";
import { serveMemoryStore, type ServeMemoryStoreOptions } from "./memory-store.js";
import { LAYOUT_H_WORKER_VARIABLE, frozenHostConfiguration, refuseJsWorkerUnderLayoutH, type ServeHostConfiguration } from "./layout-h.js";
import { readMemoryStoreConfig } from "./memory-store-config.js";
import { readLangGraphHttp } from "./langgraph-http.js";
import { readThreadTtlConfig, serveThreadTtl, type ThreadTtlTiming } from "./thread-ttl.js";
import { FileMemoryStore, OUTPUT_TRUNCATION_ENV, outputTruncationLimitFromEnv, resolveOutputTruncationLimit, stripProviderCredentialEnv, type MemoryStore, type OmegaSpeechProvider } from "@omega/core";
import { serveMemories } from "./memories-mount.js";
import { createServeMemoryDreaming, type ServeMemoryDreaming, type ServeMemoryDreamingOptions } from "./memory-dreaming.js";
import { resolveServeMaxConcurrentRuns, resolveServeOverloadRetryAfterSeconds } from "./overload-gate.js";
import { createRevisionRuntime, preparedRevisionRuntime, type ManagedRuntimeOptions } from "./revision-runtime.js";
import { serveAdmission, serveCronRevision, serveRevisionDigest, type AgentServerStage } from "./revision-staging.js";
export const DEFAULT_SERVE_HOST = "127.0.0.1";
export const DEFAULT_SERVE_PORT = 8080;
export const DEFAULT_SERVE_GRACE_MS = 10_000;
/** How long a shutdown keeps sending pending run notices after its runs stopped. */
export const DEFAULT_RUN_EVENTS_FLUSH_MS = 10_000;
const DRAIN_POLL_MS = 50;
const FRONT_CLOSE_MS = 2_000;


export interface AgentServerOptions {
  /**
   * The cap on a model's answer in UTF-8 bytes: a positive integer, or `false` for none. Unset, the OMEGA_OUTPUT_TRUNCATION_BYTES
   * variable decides (a positive integer, `0` or `off`), else 262144. An invalid value refuses to start.
   */
  readonly outputTruncation?: number | false;
  /** The project: a directory with omega.studio.json (or an `omega init` project), or the manifest itself. */
  readonly projectPath: string;
  readonly host?: string;
  readonly port?: number;
  /** The origin A2A Agent Cards advertise (https; http only on a loopback host); defaults to OMEGA_SERVE_PUBLIC_ORIGIN, else the bound loopback address. */
  readonly publicOrigin?: string;
  /** Suppress the stderr relative A2A origin notice when a caller (such as `omega serve`) reports it in its startup banner. */
  readonly suppressRelativeA2aWarning?: boolean;
  /**
   * The bearer token every request but /health (and, unless the Studio page is off, the page) must carry, or its digest
   * (`sha256:<64 hex digits>`, see serveTokenDigest), which configures authentication with the digest rather than the token.
   */
  readonly token: string;
  /**
   * Where `token` came from, which the Studio page's key card names: the token file (`--token-file`; shown relative to
   * the project when it is in it, else absolute) or OMEGA_SERVE_TOKEN. Not the token. Give it only when that source holds
   * the token itself, not only its digest (the card's command prints the source). Absent: the card's general words.
   */
  readonly tokenSource?: { readonly kind: "file"; readonly file: string } | { readonly kind: "env" };
  /** The durable SQLite run store. */
  readonly storePath: string;
  /**
   * A postgres:// run store URL (`omega serve --run-store-url`, OMEGA_STUDIO_RUN_STORE_URL): the run path (run index,
   * events, threads, idempotency keys, notices, core's run records) is on Postgres; datasets, experiments, evaluators,
   * lineage, run graph and policies stay on `storePath` and its sidecar folders. Managed revisions refuse it. The URL is
   * used to connect only: no error, log line or health output names any part of it.
   */
  readonly runStoreUrl?: string;
  /** Explicit managed bootstrap with a fresh boot identity and admission-generation CAS. */
  readonly managedRuntime?: ManagedRuntimeOptions;
  /** Internal handoff: retain the controller whose admission was already acknowledged. */
  readonly preparedRuntime?: ReturnType<typeof createRevisionRuntime>;
  /** Serve the Studio page and its assets (on by default; off on a non-loopback host with no auth handler unless true, or when false or OMEGA_SERVE_NO_STUDIO=1 and this is unset). /docs and the OpenAPI document are always served. */
  readonly studio?: boolean;
  /** Browser origins besides this server's own page that may call it with the token. */
  readonly allowOrigins?: readonly string[];
  /** How long a shutdown waits for in-flight runs before interrupting them (they can be continued later). */
  readonly graceMs?: number;
  /** How long a shutdown keeps sending pending run notices once its runs stopped (default DEFAULT_RUN_EVENTS_FLUSH_MS). */
  readonly runEventsFlushMs?: number;
  /**
   * The server's environment (default: this process's). The worker gets a copy without the server token and without
   * the run events wiring, which is read from it once (run-events/config.ts).
   */
  readonly env?: NodeJS.ProcessEnv;
  /** Worker flags and the worker entry (tests). */
  readonly workerExecArgv?: readonly string[];
  /**
   * The auth action table's handlers (default: allow-all, until the auth hooks land). Read once at start to say in the
   * served document whether an authorization function can refuse a request (serveHasAuthFunctions), so the table must not
   * change afterwards.
   */
  readonly auth?: ServeAuthHandlers;
  /** One Slack app per entry; entryIds must be unique within this channel kind. */
  readonly slack?: SlackChannelConfig | readonly SlackChannelConfig[];
  /** One Gmail mailbox per entry; entryIds must be unique within this channel kind. */
  readonly gmail?: GmailChannelConfig | readonly GmailChannelConfig[];
  /** One Teams bot per entry; entryIds must be unique within this channel kind. */
  readonly teams?: TeamsChannelConfig | readonly TeamsChannelConfig[];
  /** One Telegram bot per entry; credentials stay host-held and entryIds must be unique within this channel kind. */
  readonly telegram?: TelegramChannelConfig | readonly TelegramChannelConfig[];
  /** One WhatsApp business number per entry; entryIds must be unique within this channel kind. */
  readonly whatsapp?: WhatsAppChannelConfig | readonly WhatsAppChannelConfig[];
  /** Host-held speech-to-text for Telegram and WhatsApp audio; unset uses OMEGA_SPEECH_BASE_URL when present, false disables it. */
  readonly channelSpeechProvider?: OmegaSpeechProvider | false;
  /** Optional request authentication; when installed, replaces deployment-token admission without fallback. */
  readonly authenticate?: ServeAuthenticate;
  /** Optional payload-aware store policy, bounded by the authenticated user's storeNamespacePrefix. */
  readonly storePolicy?: ServeStorePolicy;
  /**
   * Promoted context repair policies the project's runs consult (`omega serve --context-repair-policy-record-store`):
   * the policy record store and the context record store their preferred records are in. The worker runs each
   * attempt inside `runWithContextRepairPolicies`, so an app with no `contextRepairPolicies` of its own uses
   * them. Without it, the project's `.omega/context-repair-policy-records.json` applies when it exists
   * (StudioWorkerHost).
   */
  readonly contextRepairPolicies?: { readonly recordStore: string; readonly contextStore?: string };
  /** The cron loop's clock and how often it reads the crons (tests; default: the system clock, every second). */
  readonly crons?: { readonly clock?: () => number; readonly tickMs?: number; readonly server?: string };
  /** Host-only TTL clock and timer overrides for tests; policy comes from the project manifest. */
  readonly threadTtl?: ThreadTtlTiming;
  /** Scheduled & idle-time Memory Dreaming runner options (starts DreamScheduler when enabled or configured). */
  readonly memoryDreaming?: ServeMemoryDreamingOptions;
  /** Bounded concurrent run cap (positive integer or `false` to disable; defaults to OMEGA_SERVE_MAX_CONCURRENT_RUNS, else twice the CPU count bounded to 4..32). */
  readonly maxConcurrentRuns?: number | false;
  /** Whole seconds sent in `Retry-After` on overload 503 responses (defaults to OMEGA_SERVE_OVERLOAD_RETRY_AFTER_SECONDS or 1). */
  readonly overloadRetryAfterSeconds?: number;
}

export interface DrainReport {
  /** Unfinished execution and owned queues; managed servers also include starting work and final persistence. */
  readonly unfinished: number;
  /** The queued subset of unfinished; these runs were not executing and are not interrupted by close. */
  readonly queued: number;
  readonly waitedMs: number;
  /** On a server that sends run events, the notices still unsent at close (the next server on this store sends them). */
  readonly pendingNotices?: number;
  /** A managed server with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off): what the shared store still shows of this runtime. */
  readonly revision?: RevisionDrainState;
}

export interface AgentServerHandle {
  readonly host: string;
  readonly port: number;
  /** `http://<host>:<port>` as bound (0.0.0.0 stays 0.0.0.0: the caller knows its public address). */
  readonly url: string;
  readonly project: StudioProject;
  readonly storePath: string;
  readonly studioPage: boolean; readonly studioNotice?: string; // the stderr notice about the page's default, if any
  readonly allowedOrigins: readonly string[]; readonly projectAuthentication?: true; // an authenticate hook decides each protected request: the bearer alone carries no identity
  /**
   * The origin A2A Agent Cards advertise and where it came from; `relative` when the server has none, so cards list
   * origin-relative URLs. A `loopback-bound` origin (and a deploy-set http loopback one) is advertised only to a request
   * addressed to that loopback host and port.
   */
  readonly a2aCardOrigin?: { readonly origin: string | undefined; readonly source: "option" | "env" | "deploy" | "loopback-bound" | "relative" };
  readonly worker: StudioWorkerHost;
  /** The private loopback port the Studio server answers on (it takes only its own token, never the bearer token). */
  readonly studioPort: number;
  /** Value-free state; array configurations return one entry-labelled state per app, in configuration order. */
  readonly slackState?: { readonly status: "enabled" | "disabled"; readonly reason?: string }
    | readonly { readonly entryId: string; readonly status: "enabled" | "disabled"; readonly reason?: string }[] | undefined;
  /** Active Memory Dreaming scheduler runner, when configured or a saved schedule exists for this project. */
  readonly memoryDreaming?: ServeMemoryDreaming;
  /**
   * Stops new runs (503) and /health turns 503; resolves when work finishes or the grace period ends.
   * Managed servers wait through accepted queue dispatch and final persistence; legacy servers only wait for workers.
   */
  drain(): Promise<DrainReport>;
  /** Drains, then closes the front, Studio, the store and the worker, in that order. */
  close(): Promise<DrainReport>;
}

/**
 * Whether these auth handlers hold at least one authorization function dispatch can call, so the serve document can say
 * which 403 causes this server has (site claims gate BF, amendment 3). It reads the table dispatch uses
 * (`auth ?? SERVE_ALLOW_ALL`, front-server.ts) with dispatch's lookup (decideServeRequest: `resource:action`, then
 * `resource`, then `*`, plain property reads), and only for rows dispatch can ask about: never a refused row (refused
 * before any handler) or the open docs rows (never a token request).
 */
export function serveHasAuthFunctions(auth: ServeAuthHandlers | undefined): boolean {
  const table = auth ?? SERVE_ALLOW_ALL;
  return typeof table[SERVE_RUN_ANALYTICS_KEY] === "function" || Object.values(SERVE_ACTION_TABLE).some((row) => row.refused === undefined && row.resource !== "docs" &&
    typeof (table[`${row.resource}:${row.action}`] ?? table[row.resource] ?? table["*"]) === "function");
}

/** The requester's email goes to bridge runs unless the option or OMEGA_SERVE_AUTH_USER_EMAIL turns it off. */
function authUserEmailOn(options: AgentServerOptions, env: NodeJS.ProcessEnv): boolean {
  if (Object.hasOwn(options, "authUser") && options.authUser?.includeEmail === false) return false;
  const setting = Object.hasOwn(env, "OMEGA_SERVE_AUTH_USER_EMAIL") ? env.OMEGA_SERVE_AUTH_USER_EMAIL : undefined;
  return !(typeof setting === "string" && ["off", "false", "0", "no"].includes(setting.trim().toLowerCase()));
}

export async function startAgentServer(options: AgentServerOptions): Promise<AgentServerHandle> {
  const startEnv = Object.hasOwn(options, "env") ? options.env ?? process.env : process.env;
  const bindDispatch = configureDispatch(startEnv);
  // Resolved once, before anything starts: a bad option or variable refuses to start, and Studio and the worker share the result.
  const outputTruncation = Object.hasOwn(options, "outputTruncation") && options.outputTruncation !== undefined
    ? resolveOutputTruncationLimit(options.outputTruncation) as number | false
    : outputTruncationLimitFromEnv(startEnv);
  // Bounded concurrency admission control (C1272 / C1192): validated once up front before worker/listener startup.
  resolveServeMaxConcurrentRuns(Object.hasOwn(options, "maxConcurrentRuns") ? options.maxConcurrentRuns : undefined, startEnv);
  resolveServeOverloadRetryAfterSeconds(Object.hasOwn(options, "overloadRetryAfterSeconds") ? options.overloadRetryAfterSeconds : undefined, startEnv);
  const stopped = Object.hasOwn(startEnv, "OMEGA_DEPLOYMENT_STOPPED") ? startEnv.OMEGA_DEPLOYMENT_STOPPED : undefined;
  if (stopped !== undefined && stopped !== "" && stopped !== "1" && stopped !== "true") throw new Error("OMEGA_DEPLOYMENT_STOPPED must be 1 or true, or empty/unset");
  const noStudio = Object.hasOwn(startEnv, "OMEGA_SERVE_NO_STUDIO") ? startEnv.OMEGA_SERVE_NO_STUDIO : undefined;
  if (noStudio !== undefined && noStudio !== "" && noStudio !== "1" && noStudio !== "true") throw new Error("OMEGA_SERVE_NO_STUDIO must be 1 or true, or empty/unset");
  const projectPath = path.resolve(options.projectPath);
  if (options.memoryStore !== undefined && "storePolicy" in options.memoryStore) {
    throw new Error("Invalid project auth configuration");
  }
  const threadTtlConfig = readThreadTtlConfig(projectPath);
  const langGraphHttp = readLangGraphHttp(projectPath);
  // Layout H, decided once for every check of this start (auth, custom mounts, embedder, the code worker) and handed to the worker.
  const hostConfig = frozenHostConfiguration(startEnv);
  const layoutH = hostConfig.layoutH;
  // The auth worker's server environment is stripped as the code worker's is (below): no deployment bearer, tool journal, run-events
  // credential or channel credential, so an allowlisted declared name cannot hand one to tenant auth code.
  const projectAuth = await loadProjectAuth(projectPath, authWorkerBase(options, startEnv), layoutH);
  // A Python project policy runs in a process of its own: a start that fails after it stops it.
  return await startWithProjectAuth(options, projectPath, projectAuth, stopped, threadTtlConfig, startEnv, bindDispatch, noStudio === "1" || noStudio === "true", langGraphHttp, layoutH, hostConfig, outputTruncation).catch(async (error: unknown) => { await projectAuth?.close?.(); throw error; });
}

async function startWithProjectAuth(
  options: AgentServerOptions, projectPath: string, projectAuth: Awaited<ReturnType<typeof loadProjectAuth>>,
  stopped: string | undefined, threadTtlConfig: ReturnType<typeof readThreadTtlConfig>, startEnv: NodeJS.ProcessEnv,
  bindDispatch: ReturnType<typeof configureDispatch>, noStudioEnv: boolean, langGraphHttp: ReturnType<typeof readLangGraphHttp>, layoutH: boolean, hostConfig: ServeHostConfiguration, outputTruncation: number | false
): Promise<AgentServerHandle> {
  if (projectAuth !== undefined && (options.authenticate !== undefined || options.auth !== undefined || options.storePolicy !== undefined)) {
    throw new Error("Invalid project auth configuration");
  }
  const authenticate = projectAuth?.authenticate ?? options.authenticate;
  const auth = projectAuth?.auth ?? options.auth;
  const storePolicy = projectAuth?.storePolicy ?? options.storePolicy;
  // Org-scoped auth (the condition the identity's `authHandlers` reports) over the host memory store the memories mount serves
  // needs a store that declares `tenancy: "multi-tenant"` as its own field; a prototype's value does not count. Serve builds no
  // memory store of its own, so an absent `omegaMemoryStore` mounts nothing and has nothing to refuse.
  const hostMemory = Object.getOwnPropertyDescriptor(options, "omegaMemoryStore")?.value as object | undefined;
  if (hostMemory !== undefined && (storePolicy !== undefined || serveHasAuthFunctions(auth))
    && Object.getOwnPropertyDescriptor(hostMemory, "tenancy")?.value !== "multi-tenant") {
    throw new Error("Serve was given org-scoped auth (a store policy or an auth handler function) with an omegaMemoryStore that is not multi-tenant, "
      + "so one organization could read another's memories. Create the store with tenancy: \"multi-tenant\", or remove the auth or the store.");
  }
  const root = statSync(projectPath).isFile() ? path.dirname(projectPath) : projectPath;
  const slackConfigs = channelConfigs(options.slack), gmailConfigs = channelConfigs(options.gmail), teamsConfigs = channelConfigs(options.teams);
  const telegramConfigs = channelConfigs(Object.hasOwn(options, "telegram") ? options.telegram : undefined);
  // WhatsApp config is own data only; do not invoke option, array-element or entryId accessors.
  const whatsappInput = Object.getOwnPropertyDescriptor(options, "whatsapp")?.value as WhatsAppChannelConfig | readonly WhatsAppChannelConfig[] | undefined;
  const whatsappList: readonly WhatsAppChannelConfig[] = whatsappInput === undefined ? [] : Array.isArray(whatsappInput)
    ? Array.from({ length: whatsappInput.length }, (_, index) => Object.getOwnPropertyDescriptor(whatsappInput, String(index))?.value as WhatsAppChannelConfig)
    : [whatsappInput as WhatsAppChannelConfig];
  const whatsappConfigs = channelConfigs(whatsappList.map(config => ({ config,
    entryId: config !== null && typeof config === "object" ? Object.getOwnPropertyDescriptor(config, "entryId")?.value as string : "" }))).map(item => item.config);
  const channelSpeechProvider = Object.hasOwn(options, "channelSpeechProvider")
    ? options.channelSpeechProvider === false ? undefined : options.channelSpeechProvider
    : channelSpeechProviderFromEnv(startEnv);
  const slackIsArray = Array.isArray(options.slack), slackEntryIds = slackConfigs.map(config => config.entryId);
  // Read once, before anything starts: the secret file is removed and every channel's credentials are held/registered.
  const runEvents = readServeRunEvents(options.env ?? process.env, { warn: (line) => { process.stderr.write(`${line}\n`); } });
  const slackFactories = slackConfigs.map(config => resolveSlackChannel(config, options.env ?? process.env));
  const gmailFactories = gmailConfigs.map(config => resolveGmailChannel(config, options.env ?? process.env));
  const teamsFactories = teamsConfigs.map(config => resolveTeamsChannel(config, options.env ?? process.env));
  const telegramFactories = telegramConfigs.map(config => resolveTelegramChannel(config, startEnv));
  const whatsappFactories = whatsappConfigs.map(config => resolveWhatsAppChannel(config, startEnv));
  // Whatever environment reaches the worker, given or inherited, never carries the deployment bearer.
  const env = { ...withoutRunEventsCredential(withOutputTruncation(withContextRepairPolicies(withoutServerToken(withoutStudioToolJournalEnv(options.env ?? process.env)), options.contextRepairPolicies), outputTruncation)) };
  // Case-insensitive: on Windows each reference resolved whatever the stored key's case is.
  const credentialNames = new Set([
    ...slackConfigs.flatMap(config => [config.signingSecretRef.env, config.botTokenRef.env]),
    ...gmailConfigs.flatMap(config => [config.clientIdRef.env, config.clientSecretRef.env, config.refreshTokenRef.env]),
    ...teamsConfigs.map(config => config.appPasswordRef.env),
    ...telegramFactories.flatMap(factory => factory.credentialEnvNames),
    ...whatsappFactories.flatMap(factory => factory.credentialNames),
    ...(channelSpeechProvider !== undefined && typeof startEnv.OMEGA_SPEECH_API_KEY === "string" ? ["OMEGA_SPEECH_API_KEY"] : [])
  ].map(name => name.toUpperCase()));
  for (const key of Object.keys(env)) if (credentialNames.has(key.toUpperCase())) delete env[key];
  // The worker's own load checks Layout H too (every generation, after a crash as well), from this one decision.
  if (layoutH) env[LAYOUT_H_WORKER_VARIABLE] = "1"; else delete env[LAYOUT_H_WORKER_VARIABLE];
  // The one host configuration of this start goes to the worker as it is, so the worker's boot snapshot holds the same owner.
  Object.assign(env, hostConfig.configuration);
  const origins = new ServeOriginPolicy(options.allowOrigins ?? [], langGraphHttp?.cors);
  // langgraph.json http.disable_ui turns the page off as if --studio were not given: Studio's own "ui" route group is
  // disabled (its router decides every path spelling) and the front treats no page path as open.
  // On by default on loopback or when an auth handler is configured; an open non-loopback server leaves the page out
  // unless it is asked for. An explicit own `studio` option wins over everything; OMEGA_SERVE_NO_STUDIO opts out otherwise.
  const studioOption = Object.hasOwn(options, "studio") ? options.studio : undefined;
  const listenHost = (Object.hasOwn(options, "host") ? options.host : undefined) ?? DEFAULT_SERVE_HOST;
  const openAddress = !isLoopbackHost(listenHost) && authenticate === undefined && storePolicy === undefined && !serveHasAuthFunctions(auth);
  const uiDisabled = langGraphHttp?.disabled.includes("ui") === true;
  const studioPage = !uiDisabled && (studioOption ?? (!noStudioEnv && !openAddress));
  // A deployment stamps itself and always starts with --studio on 0.0.0.0, so that warning is expected there and is not printed.
  const deployed = deploymentStamp(env) !== null;
  const studioNotice = uiDisabled ? undefined : studioOption === undefined && !noStudioEnv && openAddress
    ? `Omega serve: the Studio page is off because this server listens on ${listenHost} with no auth handler. Pass --studio to serve it anyway, configure an auth handler, or listen on 127.0.0.1.`
    : studioOption === true && openAddress && !deployed
      ? `Omega serve: Warning: --studio serves the Studio page on ${listenHost} with no auth handler. Anyone who can reach this address can load the page; every API call still needs the bearer token. Configure an auth handler or listen on 127.0.0.1 to avoid this.`
      : undefined;
  if (studioNotice !== undefined) process.stderr.write(`${studioNotice}\n`);
  const graceMs = options.graceMs ?? DEFAULT_SERVE_GRACE_MS;
  const stamp = deploymentStamp(env);
  const revisionDigest = serveRevisionDigest(startEnv);
  // The run store doubles as the tool journal: the worker keeps one in it, so a resumed run replays a tool node that
  // already succeeded. A deployment also refuses a tool without one. Computed before the worker starts, from this
  // server's own options: nothing inherited names a journal.
  const toolJournalVariables = studioToolJournalEnv({ storePath: options.storePath, required: stamp !== null });
  Object.assign(env, toolJournalVariables);
  const managedOptions = Object.hasOwn(options, "managedRuntime") ? options.managedRuntime : undefined;
  const given = Object.hasOwn(options, "preparedRuntime") ? options.preparedRuntime : undefined;
  const prepared = given === undefined ? undefined : preparedRevisionRuntime(given);
  const runStoreUrl = Object.hasOwn(options, "runStoreUrl") ? options.runStoreUrl : undefined;
  if (runStoreUrl !== undefined) checkStudioRunStoreUrl(runStoreUrl);
  if (prepared !== undefined && (prepared.identity.deploymentId !== stamp?.name || prepared.identity.revision !== stamp?.revision)) {
    throw new Error("Prepared runtime deployment mismatch");
  }
  const managed = prepared ?? (managedOptions === undefined ? undefined : createRevisionRuntime(stamp, managedOptions));
  // The deployment's mask key (minted once by the deployer, given to each revision by env name): the servers on one run store URL
  // share their mask set with it, so one masks a value another learned. The worker never sees it (token.ts withoutServerCredentials).
  const maskKeyText = startEnv[MASK_KEY_ENV];
  const maskKey = runStoreUrl === undefined || maskKeyText === undefined || maskKeyText === "" ? undefined : parseStudioMaskKey(maskKeyText);
  if (runStoreUrl !== undefined && managed !== undefined && maskKey === undefined) {
    throw new Error(`A managed revision on a run store URL needs its deployment's mask key: set ${MASK_KEY_ENV}. Redeploy with omega deploy, which gives every revision the key.`);
  }
  const masks = maskKey === undefined ? undefined : { key: maskKey, deployment: managed?.identity.deploymentId ?? stamp?.name ?? "serve" };
  refuseJsWorkerUnderLayoutH(projectPath, layoutH); // Layout H: no JS or TS project code in a host-run worker.
  const worker = await StudioWorkerHost.start({
    target: { kind: "project", path: projectPath }, root, reload: "off", env, startupMode: "serve",
    ...(options.workerExecArgv === undefined ? {} : { execArgv: options.workerExecArgv })
  });
  const storeMove = new AbortController(); // aborted when the dev store closes: the project Store move stops with it
  let devStore: StudioDevStore | undefined;
  let studio: StudioServerHandle | undefined; let telemetry: ReturnType<typeof createAgentServerTelemetryMount> | undefined;
  const runtimeMetrics = createRuntimeMetrics({
    env: options.env ?? process.env,
    worker: () => ({ ...worker.info(), inFlight: worker.inFlight }),
    activity: () => readServeActivity(worker, studio ?? { trackedRunCount: 0, waitingRunCount: 0 }) ?? { running: worker.inFlight, queued: 0 }
  });
  let custom: Awaited<ReturnType<typeof createCustomMount>> | undefined;
  const slack: ReturnType<typeof createSlackChannelMount>[] = [];
  const gmail: ReturnType<typeof createGmailChannelMount>[] = [];
  const teams: ReturnType<typeof createTeamsChannelMount>[] = [];
  const telegram: ReturnType<typeof createTelegramChannelMount>[] = [];
  const whatsapp: ReturnType<typeof createWhatsAppChannelMount>[] = [];
  let front: FrontServer;
  let crons: ServeCrons | undefined;
  let dreaming: ServeMemoryDreaming | undefined;
  let draining = false;
  // True once this server began stopping. A managed revision drains earlier, when its successor takes admission; the front
  // holds a run start between the two (front-server.ts, stopping).
  let stopping = false;
  const tokenDigest = isServeTokenDigest(options.token) ? options.token.toLowerCase() : serveTokenDigest(options.token);
  // Studio's own token: it answers on loopback only, and the front presents this for each request it admits.
  const studioToken = mintServeToken();
  try {
    await (Object.hasOwn(options, "stage") ? options.stage : undefined)?.codeReady(worker); // Staged: nothing below runs before admission.
    const memoryStore = await readMemoryStoreConfig(root, options.memoryStore, options.env ?? process.env, layoutH);
    const omegaMemoryStore = Object.getOwnPropertyDescriptor(options, "omegaMemoryStore")?.value as MemoryStore | undefined;
    const projectMemoryStorePath = Object.getOwnPropertyDescriptor(options, "projectMemoryStorePath")?.value as string | undefined;
    if (projectMemoryStorePath !== undefined && (typeof projectMemoryStorePath !== "string" || projectMemoryStorePath.trim() === "")) throw new Error("projectMemoryStorePath must name a file");
    // The same store options `omega chat` opens the file with, so both read one sealed document.
    const projectMemory = projectMemoryStorePath === undefined ? undefined : new FileMemoryStore(path.resolve(projectMemoryStorePath), { graph: true });
    // Notices this wiring cannot send wait in the store, and each run that waits on them says why.
    const held = heldRunEventsSentence(runEvents.state);
    const notices = runEvents.notices === undefined || held === undefined ? runEvents.notices : { ...runEvents.notices, held };
    // With a run store URL the run path is on Postgres (opened before the SQLite file, so a bad URL fails first).
    const external = runStoreUrl === undefined ? undefined
      : await openStudioRunStoreUrl(runStoreUrl, { ...(notices?.environment === undefined ? {} : { environment: notices.environment, runEvents: notices }),
        ...(masks === undefined ? {} : { masks }) });
    // The managed-revision gates run on that same database, in the schema that holds the runs.
    let revisionLedger: Awaited<ReturnType<typeof openPostgresRevisionLedger>> | undefined;
    try {
      revisionLedger = runStoreUrl === undefined ? undefined : await openPostgresRevisionLedger(runStoreUrl);
    } catch (error) { await external?.close(); throw error; }
    try {
      devStore = await StudioDevStore.open({
        location: path.resolve(options.storePath), ...(notices === undefined ? {} : { runEvents: notices }),
        ...(external === undefined ? {} : {
          runs: external.runs,
          runStore: {
            index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
            writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, chatStarts: external.store.chatStarts,
            graphs: external.store.graphs, lineage: external.store.lineage, askedRuns: external.store.askedRuns,
            forks: external.store.forks, interrupts: external.store.interrupts, deletion: external.store.deletion,
            crons: (cronOptions) => external.store.crons(cronOptions),
            policies: external.store.policies, retention: external.store.retention, evaluations: external.store.evaluations,
            close: () => external.close(),
            ...(revisionLedger === undefined ? {} : { revisionLedger })
          }
        })
      });
    } catch (error) { await Promise.allSettled([external?.close(), revisionLedger?.close()]); throw error; }
    const boundAuth = bindThreadResourceAuth(auth, devStore, () => crons!.records);
    const onLost = () => {
      draining = true;
      void crons?.stop().catch(() => undefined);
      void dreaming?.stop().catch(() => undefined);
    };
    if (prepared !== undefined) await prepared.bindAsync(onLost);
    else await managed?.startAsync(devStore, onLost);
    // Every sidecar kind this server reaches outside the shared file; none is fenced by it, so a cutover refuses overlap.
    if (managed !== undefined && revisionOverlapEnabled()) await devStore.revisionLedger.declareRevisionSidecars(managed.identity, ["control", "file", "mcp", "trace"]);
    const runtime = managed?.identity ?? (stamp === null ? undefined : await devStore.revisionLedger.ownership.activeRuntime(stamp.name, stamp.revision));
    const telemetryOptions = Object.hasOwn(options, "telemetry") && options.telemetry !== undefined ? options.telemetry : undefined; telemetry = createAgentServerTelemetryMount({ env: options.env ?? process.env, ...(telemetryOptions === undefined ? {} : telemetryOptions) }); studio = await startStudioServer({ telemetry: { skipLifecycle: true, env: options.env ?? process.env, ...(telemetryOptions === undefined ? {} : telemetryOptions) },
      dev: worker, devStore, host: "127.0.0.1", port: 0, token: studioToken, trustedRunBodyBytes: CHANNEL_RUN_BODY_BYTES, ...(projectMemory === undefined ? {} : { projectMemory }), startStopped: stopped === "1" || stopped === "true",
      onModelCall: runtimeMetrics.observeModelCall,
      outputTruncationBytes: outputTruncation, privateAskPrincipal: true,
      ...(runtime === undefined ? {} : { runtime }), ...(revisionDigest === undefined ? {} : { revisionDigest }),
      ...(external?.masks === undefined ? {} : { sharedMasks: external.masks }),
      ...(runEvents.state === "invalid_revision" ? { runEventsDisabledReason: runEvents.state } : {}),
      // Credential status (GET /model-keys, an entry's model need) is read from the environment the worker runs with,
      // by variable name only. The operator (and only the operator: the front's auth table) can give a session key, which is
      // sent to the running worker and held in memory until the deployment restarts.
      sessionKeys: new StudioSessionKeys({ env, apply: (values, sink) => worker.applySessionEnv(values, sink) }),
      disabledRouteGroups: studioPage ? [] : ["ui"],
      ...(options.tokenSource === undefined ? {} : {
        serveTokenSource: options.tokenSource.kind === "env" ? { kind: "env" } : { kind: "file", file: path.resolve(options.tokenSource.file), project: root }
      }),
      ...(langGraphHttp?.configurableHeaders === undefined ? {} : { configurableHeaders: langGraphHttp.configurableHeaders }), identity: { mode: "serve", deployment: stamp, authHandlers: storePolicy !== undefined || serveHasAuthFunctions(auth) }, defaultMultitaskStrategy: "enqueue"
    });
    // Crons (crons.ts): their routes are a mount above Studio's, and each firing starts its run on Studio's port.
    const dispatch = managed === undefined ? undefined : bindDispatch(devStore, stamp,
      write => devStore!.revisionOwnership.withCurrentAdmission(managed.identity, write));
    const cronRevision = serveCronRevision(managed, revisionDigest, devStore.runStoreExternal);
    // Every serve path that starts a Studio run sends the run's assistant decision (preset-decision.ts), read from this store.
    const presetSource: PresetRunSource = {
      defaultEntryId: () => defaultEntryOf(worker.project)?.id,
      defaultPresetOf: entryId => devStore!.presets.defaultOf(entryId),
      threadEntryOf: threadId => devStore!.threads.get(threadId)?.entryId,
      runOf: async runId => {
        const link = devStore!.threads.linkOf(runId);
        const stored = await devStore!.runStore.index.get(runId) ?? await devStore!.runs.get(runId);
        if (link === undefined && stored === undefined) return undefined;
        return { entryId: link?.entryId ?? null, presetId: studioPresetRunOf(stored?.input?.metadata)?.id ?? null };
      }
    };
    const studioUpstream = { host: "127.0.0.1", port: studio.port, token: studioToken, presetDecision: servePresetDecider(presetSource) };
    crons = serveCrons({ ...(cronRevision === undefined ? {} : { revision: cronRevision }), ...(managed === undefined ? {} : { runtime: managed.identity }),
      ...(dispatch !== undefined && Object.hasOwn(dispatch, "tenant") ? { dispatchTenant: dispatch.tenant } : {}),
      // The server a restart is: a deployed one by its name and revision (another revision on the store is another server).
      ...(options.crons?.server !== undefined ? { server: options.crons.server } : stamp === null ? {} : { server: `${stamp.name}@${stamp.revision}` }),
      devStore, project: () => worker.project, tokenDigest, auth: boundAuth, runEvents: runEvents.notices !== undefined,
      upstream: studioUpstream, checkRun: (options.env ?? process.env).OMEGA_RUN_SOURCE === "check",
      onError: (error) => { process.stderr.write(`omega serve: a cron firing did not start a run: ${error instanceof Error ? error.message : String(error)}\n`); },
      ...(options.crons?.clock === undefined ? {} : { clock: options.crons.clock }), ...(options.crons?.tickMs === undefined ? {} : { tickMs: options.crons.tickMs })
    });
    custom = await createCustomMount(projectPath, path.dirname(path.resolve(options.storePath)), { layoutH, hostEnvironment: startEnv, hostConfiguration: hostConfig.configuration });
    const inbox = new ChannelInbox({ store: devStore });
    // Retain each mount immediately so a later factory failure still closes every earlier installation.
    // Every channel refuses new messages while Studio's deployment stop is on, before anything is admitted.
    const studioStopped = () => studio!.deploymentStop.state().stopped !== null, control = channelRunControlSource(studio.deploymentStop);
    for (const factory of slackFactories) slack.push(factory({ inbox, upstream: studioUpstream, auth: boundAuth ?? {}, draining: () => draining, stopped: studioStopped, control }));
    for (const factory of gmailFactories) gmail.push(factory({ inbox, upstream: studioUpstream, auth: boundAuth ?? {}, draining: () => draining, stopped: studioStopped }));
    for (const factory of teamsFactories) teams.push(factory({ inbox, upstream: studioUpstream, auth: boundAuth ?? {}, draining: () => draining, stopped: studioStopped, control }));
    for (const factory of telegramFactories) telegram.push(factory({ inbox, upstream: studioUpstream, auth: boundAuth ?? {}, draining: () => draining, stopped: studioStopped, control,
      ...(channelSpeechProvider === undefined ? {} : { channelSpeechProvider }) }));
    for (const factory of whatsappFactories) whatsapp.push(factory({ inbox, upstream: studioUpstream, auth: boundAuth ?? {}, draining: () => draining, stopped: studioStopped,
      ...(channelSpeechProvider === undefined ? {} : { channelSpeechProvider }) }));
    dreaming = await createServeMemoryDreaming({
      projectRoot: root,
      storePath: options.storePath,
      projectMemory,
      projectMemoryStorePath,
      omegaMemoryStore,
      checkRun: (options.env ?? process.env).OMEGA_RUN_SOURCE === "check",
      options: Object.hasOwn(options, "memoryDreaming") ? options.memoryDreaming : undefined
    });
    const admission = serveAdmission(devStore, managed); // revision overlap on (the default) and managed only
    const maxConcurrentRuns = resolveServeMaxConcurrentRuns(Object.hasOwn(options, "maxConcurrentRuns") ? options.maxConcurrentRuns : undefined, startEnv);
    const overloadRetryAfterSeconds = resolveServeOverloadRetryAfterSeconds(Object.hasOwn(options, "overloadRetryAfterSeconds") ? options.overloadRetryAfterSeconds : undefined, startEnv);
    front = await startFrontServer({
      runtimeMetrics,
      host: listenHost,
      ...(Object.hasOwn(options, "publicOrigin") && options.publicOrigin !== undefined ? { publicOrigin: options.publicOrigin } : {}),
      port: (Object.hasOwn(options, "port") ? options.port : undefined) ?? DEFAULT_SERVE_PORT, tokenDigest, ...(Object.hasOwn(options, "platformCredentialDigest") && options.platformCredentialDigest !== undefined ? { platformCredentialDigest: options.platformCredentialDigest } : {}),
      maxConcurrentRuns,
      overloadRetryAfterSeconds,
      activeRuns: () => {
        const activity = readServeActivity(worker, studio!);
        return activity === undefined ? worker.inFlight : activity.running + activity.queued;
      },
      ...(dreaming === undefined ? {} : { onActivity: () => { dreaming?.recordActivity(); } }), onUnhandledError: (error) => { telemetry?.serverClient.captureException(error, { component: "http.request", handled: false }); },
      // Named after its run store: two deployments sharing a directory never share continuations.
      // A managed revision owns its own continuation store while the previous revision still serves; a call paused
      // there is answered "expired by redeploy" here (earlier stores are only read), never resumed twice or lost silently.
      ...continuationPaths(path.resolve(options.storePath), managed?.identity.revision),
      dispatch, ...(admission === undefined ? {} : { admission }),
      upstream: studioUpstream, origins, studioPage,
      ...(langGraphHttp === undefined || langGraphHttp.disabled.length === 0 ? {} : { disabledGroups: new Set<string>(langGraphHttp.disabled) }),
      health: (request) => {
        const health = serveHealth(worker.info().state, draining, stamp, worker.project, runEvents.state,
          request?.activity === true ? readServeActivity(worker, studio!) : undefined,
          request?.activity === true ? { required: Object.hasOwn(toolJournalVariables, STUDIO_TOOL_JOURNAL_REQUIRED_ENV) } : undefined);
        const stopped = studio!.deploymentStop.state().stopped;
        return { ...health, body: { ...health.body, stopped: stopped === null ? null : { at: stopped.at, ...(stopped.reason === undefined ? {} : { reason: stopped.reason }) } } };
      }, draining: () => draining, onAdmissionLost: onLost, stopping: () => stopping, closingHoldMs: graceMs,
      worker: () => ({ ...worker.info(), inFlight: worker.inFlight }), env: options.env ?? process.env,
      ...(boundAuth === undefined ? {} : { auth: boundAuth }), mounts: [...slack, ...gmail, ...teams, ...telegram, ...whatsapp, serveMemoryStore(devStore, { ...memoryStore, storePolicy, project: () => worker.project, signal: storeMove.signal }),
        ...(omegaMemoryStore === undefined ? [] : [serveMemories(devStore, omegaMemoryStore, storePolicy)]), crons.mount, threadPruneMount, presetDeleteMount, createLocalDeploymentsMount({ projectRoot: root, project: () => worker.project.name, onReadError: (name, error) => { process.stderr.write(`omega serve: the local deployment record ${name} could not be read (${error instanceof Error ? `${error.name}: ${error.message}` : "error"})\n`); },
          runtimeStop: async (name, record) => { if (!Object.hasOwn(record, "managed")) return undefined; const [{ liveRuntimeStop }, { spawnDocker }] = await Promise.all([import("../deploy/local-docker-ops.js"), import("../deploy/docker-runner.js")]); return await liveRuntimeStop(spawnDocker(), root, name, record); }, runtimeRuns: async (name, record) => { if (!Object.hasOwn(record, "managed")) return undefined; const [{ liveRunCount }, { spawnDocker }] = await Promise.all([import("../deploy/local-runtime-runs.js"), import("../deploy/docker-runner.js")]); return await liveRunCount(spawnDocker(), root, name, record); }, runtimeContainer: async (_name, record) => { const [{ readLiveContainer }, { spawnDocker }] = await Promise.all([import("./local-deployments-container.js"), import("../deploy/docker-runner.js")]); return await readLiveContainer(spawnDocker(), record); } }), custom, telemetry.mount, ...SERVE_MOUNTS],
      ...(authenticate === undefined ? {} : { authenticate }),
      authUserEmail: authUserEmailOn(options, options.env ?? process.env),
      threadExists: async id => await devStore!.records.threads.get(id) !== undefined,
      presetEntryOf: (id, version) => version === undefined ? devStore!.presets.get(id)?.entryId : devStore!.presets.versionOwner(id, version)?.entryId,
      interruptThreadOf: id => interruptThreadOf(devStore!, id),
      runThreadOf: id => runThreadOf(devStore!, id),
      chatRerunThreadOf: async id => {
        const store = devStore!;
        const link = await store.records.threads.linkOf(id);
        if (link === undefined || link.entryId === null) return undefined;
        // Use the same stored input as Studio's rerun handler, including resolved thread-state input.
        const run = store.policies.get(id)?.seedFromThreadState === true ? await store.runs.get(id)
          : await store.runStore.index.get(id) ?? await store.runs.get(id);
        if (run?.input === undefined) return undefined;
        return studioChatTurnOf(run.input.input) === undefined ? null : link.threadId ?? undefined;
      },
      threadCommandRunsOf: id => studio!.threadCommandRuns(id).catch((error: unknown) => {
        // The command is refused with the same 403; the cause (a name only, never a value) goes to the log.
        process.stderr.write(`omega serve: the runs a thread command could resume could not be read (${error instanceof Error ? error.name : "error"})\n`);
        return undefined;
      }),
      a2aTasks: { a2aTaskQuery: listAllStudioRunCandidates.bind(undefined, devStore), a2aTaskCursorKey: randomBytes(32),
        a2aTaskInScope: (runId, scope) => a2aTaskInScopeOf(devStore!, runId, scope) }
    });
  } catch (error) {
    await Promise.all([...slack, ...gmail, ...teams, ...telegram, ...whatsapp].map(mount => mount.close(0).catch(() => undefined)));
    await custom?.close().catch(() => undefined);
    await worker.close().catch(() => undefined);
    try {
      await studio?.close();
      await managed?.revokeAsync();
    } catch { managed?.stop(); }
    await telemetry?.shutdown().catch(() => undefined); storeMove.abort();
    devStore?.close();
    throw error;
  }
  const store = devStore;
  const inner = studio; const stopTelemetry = startAgentServerTelemetryLifecycle({ telemetry: telemetry!, mode: managed !== undefined ? "managed" : "serve", studioPage, disabledGroups: langGraphHttp?.disabled ?? [], langGraphEnabled: langGraphHttp !== undefined, channelCount: slack.length + gmail.length + teams.length + telegram.length + whatsapp.length, mountCount: SERVE_MOUNTS.length + slack.length + gmail.length + teams.length + telegram.length + whatsapp.length + 6, entryKinds: worker.project.entries.map((entry) => entry.kind), authEnabled: authenticate !== undefined || projectAuth !== undefined, storeExternal: store.runStoreExternal, storeLocation: store.location });
  // Notices Studio queued at its start (runs a previous server left running) go out with the rest.
  const sender = runEvents.credential === undefined ? undefined : new ServeRunEventsSender({ notices: serveRunEventsNotices(store), credential: runEvents.credential });
  sender?.start();
  const cronLoop = crons;
  if (!draining) cronLoop.start(); // with a run store URL the loop reads and claims the crons in its database (crons.ts)
  const dreamRunner = dreaming;
  if (!draining) dreamRunner?.start();
  const threadTtl = serveThreadTtl({ devStore: store, config: threadTtlConfig,
    upstream: { port: inner.port, token: studioToken },
    ...(Object.hasOwn(options, "threadTtl") && options.threadTtl !== undefined ? { timing: options.threadTtl } : {}) });
  let threadTtlStopped: Promise<void> | undefined;
  let cronsStopped: Promise<void> | undefined;
  let dreamingStopped: Promise<void> | undefined;
  let drainPromise: Promise<DrainReport> | undefined;
  const drain = (): Promise<DrainReport> => {
    drainPromise ??= (async () => {
      draining = true;
      stopping = true;
      // No cron or scheduled dream starts from here on; a start already sent settles before the store closes.
      cronsStopped ??= cronLoop.stop();
      dreamingStopped ??= dreamRunner?.stop();
      threadTtlStopped ??= threadTtl.stop();
      const started = Date.now();
      await Promise.all([...slack, ...gmail, ...teams, ...telegram, ...whatsapp].map(mount => mount.close(graceMs)));
      const durable = async () => managed !== undefined && revisionOverlapEnabled() ? store.revisionLedger.readRevisionDrain(managed.identity.deploymentId, managed.identity) : undefined;
      const owed = (state: Awaited<ReturnType<typeof durable>>) => state === undefined || state.complete ? 0 : Math.max(1, new Set([...state.work, ...state.runs, ...state.resumable]).size);
      const pending = async () => Math.max(worker.inFlight + inner.ownedQueuedRunCount, inner.pendingRunCount, owed(await durable()));
      while ((managed === undefined ? worker.inFlight : await pending()) > 0 && Date.now() - started < graceMs) await sleep(DRAIN_POLL_MS);
      const queued = inner.ownedQueuedRunCount, revision = await durable();
      return { unfinished: managed === undefined ? worker.inFlight + queued : await pending(), queued, waitedMs: Date.now() - started, ...(revision === undefined ? {} : { revision }) };
    })();
    return drainPromise;
  };
  let closePromise: Promise<DrainReport> | undefined;
  const close = (): Promise<DrainReport> => {
    closePromise ??= (async () => {
      let report: DrainReport;
      let pendingNotices: number | undefined;
      // Drain and the notices shutdown sit inside the try: if either throws, the finally still stops the project auth.
      try {
        report = await drain();
        await threadTtlStopped; // Keep Studio and the store open until the last deletion has settled.
        // Stop taking connections first. The worker goes next: a run it is still executing ends as
        // interrupted, keeping its last checkpoint, so it can be continued through the Continue API (closing
        // Studio first would cancel it instead). A start of the server does not resume it by itself. That holds for the run a
        // cron firing started: the firing stays recorded as started with that run, the cron's last run is that run, and the
        // next scheduled time fires a new run. Closing Studio then ends its open streams, which ends the front's.
        const frontClosed = front.close(FRONT_CLOSE_MS);
        // A run the worker's stop cuts off ends interrupted by this shutdown, and its notice says so.
        store.notices.shutdown();
        store.records.notices.shutdown?.();
        await worker.close();
        await inner.close();
        await frontClosed;
        // The queue gets one more window; what is left stays pending for the next server on this store.
        pendingNotices = await sender?.flush(options.runEventsFlushMs ?? DEFAULT_RUN_EVENTS_FLUSH_MS);
      } catch (error) {
        managed?.stop();
        throw error;
      } finally {
        try {
          await custom?.close().catch(() => undefined);
          await sender?.stop();
          await (cronsStopped ?? cronLoop.stop()).catch(() => undefined);
          await (dreamingStopped ?? dreamRunner?.stop())?.catch(() => undefined);
          // After the front: requests still answered while draining need their auth.
          await projectAuth?.close?.();
        } finally { managed?.stop(); }
      }
      await stopTelemetry(report.unfinished === 0); try { await managed?.revokeAsync(); } finally { storeMove.abort(); store.close(); }
      return pendingNotices === undefined ? report : { ...report, pendingNotices };
    })();
    return closePromise;
  };
  const suppressRelativeA2aWarning = Object.hasOwn(options, "suppressRelativeA2aWarning") ? options.suppressRelativeA2aWarning === true : false;
  if (front.publicOrigin === undefined && !suppressRelativeA2aWarning) {
    // One write, two lines: the cards are relative, which an SDK client that takes its URL from the card cannot use; both fixes are named.
    process.stderr.write("omega serve: A2A Agent Cards list relative interface URLs (no public origin), so A2A SDK clients that take the URL from the card cannot connect (they report: Request URL is missing an 'http://' or 'https://' protocol).\n" +
      "  Fix: pass --public-origin https://<host> or set OMEGA_SERVE_PUBLIC_ORIGIN to this deployment's HTTPS origin (docs: deploy/a2a-endpoint.md#public-origin).\n");
  }
  const host = front.host;
  const handle: AgentServerHandle = {
    host, port: front.port, url: `http://${host.includes(":") ? `[${host}]` : host}:${front.port}`,
    get project() { return worker.project; },
    get slackState() { return slackIsArray ? slack.map((mount, index) => ({ entryId: slackEntryIds[index]!, ...mount.state() })) : slack[0]?.state(); },
    a2aCardOrigin: { origin: front.publicOrigin, source: front.publicOriginSource ?? "relative" },
    storePath: store.location, studioPage, ...(studioNotice === undefined ? {} : { studioNotice }), allowedOrigins: origins.origins, ...(authenticate === undefined ? {} : { projectAuthentication: true as const }), ...(dreamRunner === undefined ? {} : { memoryDreaming: dreamRunner }), worker, studioPort: inner.port, drain, close
  };
  servingStops.set(handle, studio!.deploymentStop);
  return handle;
}

// Each started server's own Studio deployment stop (the one its /health and channels read), keyed by its handle. Internal:
// not exported from the package index, so only this package (the managed revision's control endpoint) reaches it.
const servingStops = new WeakMap<AgentServerHandle, StudioDeploymentStop>();
/** The Studio deployment stop of a server this module started; undefined for any other object. */
export function servingDeploymentStop(handle: AgentServerHandle): StudioDeploymentStop | undefined { return servingStops.get(handle); }

/** Normalize one channel kind and reject ambiguous routes before credentials resolve or a worker starts. */
/** A channel config's credential reference names, read as own data only (a malformed config is refused later, when it is resolved). */
function channelCredentialRefNames(options: AgentServerOptions): string[] {
  const own = (value: unknown, key: string): unknown => value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
  const list = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value)
    ? Array.from({ length: value.length }, (_, index) => Object.getOwnPropertyDescriptor(value, String(index))?.value) : [value];
  const refs: Record<string, readonly string[]> = {
    slack: ["signingSecretRef", "botTokenRef"], gmail: ["clientIdRef", "clientSecretRef", "refreshTokenRef"], teams: ["appPasswordRef"],
    telegram: ["botTokenRef", "secretTokenRef"], whatsapp: ["verifyTokenRef", "appSecretRef", "accessTokenRef"]
  };
  const names: string[] = [];
  for (const [channel, keys] of Object.entries(refs)) {
    for (const config of list(own(options, channel))) for (const key of keys) {
      const name = own(own(config, key), "env");
      if (typeof name === "string") names.push(name);
    }
  }
  return names;
}

/** The server environment an auth worker is built from: without server, channel, gateway (`NEON_*`) or model-provider credentials. */
export function authWorkerBase(options: AgentServerOptions, startEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = stripProviderCredentialEnv(withoutRunEventsCredential(withoutServerToken(withoutStudioToolJournalEnv(startEnv))));
  const credentialNames = new Set(channelCredentialRefNames(options).map(name => name.toUpperCase()));
  for (const key of Object.keys(env)) if (credentialNames.has(key.toUpperCase())) delete env[key];
  return env;
}

function channelConfigs<T extends { readonly entryId: string }>(config: T | readonly T[] | undefined): readonly T[] {
  const configs: readonly T[] = config === undefined ? [] : Array.isArray(config) ? config : [config as T];
  const seen = new Set<string>();
  for (const item of configs) {
    if (seen.has(item.entryId)) throw new Error("Duplicate channel entryId");
    seen.add(item.entryId);
  }
  return configs;
}

/** The MCP continuation store for this server and, for managed revision N, the stores of revisions before it. */
function continuationPaths(store: string, revision: number | undefined): { mcpContinuationPath: string; mcpContinuationPredecessors?: string[] } {
  if (revision === undefined) return { mcpContinuationPath: `${store}.mcp-continuations.sqlite` };
  const earlier = Array.from({ length: Math.min(Math.max(revision - 1, 0), 63) }, (_, index) => `${store}.mcp-continuations.r${revision - 1 - index}.sqlite`);
  return { mcpContinuationPath: `${store}.mcp-continuations.r${revision}.sqlite`, mcpContinuationPredecessors: [...earlier, `${store}.mcp-continuations.sqlite`] };
}

/** A worker environment copy without the serve token, the control credential digest or the platform credential digest. */
export function withoutServerToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // The same copy a manifest Python policy's worker starts from (auth/python-auth.ts).
  return withoutServerCredentials(env);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `env` with the answer byte cap the served daemon resolved, as digits or `false`. */
function withOutputTruncation(env: NodeJS.ProcessEnv, limit: number | false): NodeJS.ProcessEnv {
  return { ...env, [OUTPUT_TRUNCATION_ENV]: limit === false ? "off" : String(limit) };
}

/** `env` with the worker variables that name the promoted context repair policies, when there are any. */
function withContextRepairPolicies(env: NodeJS.ProcessEnv, policies: AgentServerOptions["contextRepairPolicies"]): NodeJS.ProcessEnv {
  if (policies === undefined) return env;
  return {
    ...env,
    [STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV]: path.resolve(policies.recordStore),
    ...(policies.contextStore === undefined ? {} : { [STUDIO_CONTEXT_STORE_ENV]: path.resolve(policies.contextStore) })
  };
}

export interface AgentServerOptions {
  /** Trusted host-only semantic embedder and TTL clock; keyed memory shares storePath. */
  readonly memoryStore?: Omit<ServeMemoryStoreOptions, "storePolicy">;
  /** Mount /v1/memories over this trusted store; stable ids/history share storePath. Caller owns store lifecycle. */
  readonly omegaMemoryStore?: MemoryStore | undefined;
  /**
   * (`omega serve --memory-store <path>`): the FileMemoryStore file `omega chat --memory-store <path>` writes (sealed with
   * the keyfile beside it, or OMEGA_MEMORY_FILE_KEY). Studio's GET /studio/v1/memory/records and /blocks read it and POST
   * /studio/v1/memory/erase erases from it, for the deployment's operator only. Unset, those routes answer 404
   * memory_store_not_configured. The path is the operator's, read once at start; no request names a store.
   */
  readonly projectMemoryStorePath?: string;
  /**
   * The verified user Python LangGraph bridge runs receive as `langgraph_auth_user`. `includeEmail` (default true) adds the
   * requesting principal's own `attributes.email`, never another member's: it is visible to the deployed graph and may reach
   * its model provider and traces. `includeEmail: false`, or OMEGA_SERVE_AUTH_USER_EMAIL=off (also false, 0, no), turns it off;
   * either one is enough. The email is never stored, and no share link, export or webhook payload carries it.
   */
  readonly authUser?: { readonly includeEmail?: boolean };
  /**
   * The platform credential's digest, `sha256:<64 hex digits>` (default: the OMEGA_PLATFORM_CREDENTIAL_DIGEST variable,
   * which the project's worker does not inherit). Only with project authentication: a request that carries the serve token
   * in `Authorization` and this credential in `x-omega-platform-authorization` is the platform's `{ kind: "service" }`.
   * Unset, no request is. An invalid value refuses to start.
   */
  readonly platformCredentialDigest?: string;
  /** Internal: the staged code-ready listener a candidate waits at until its admission is enabled. */
  readonly stage?: AgentServerStage; readonly telemetry?: AgentServerTelemetryOptions;
}

/** Whether `host` is a loopback address, so only this machine can reach the page. */
function isLoopbackHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || name === "::ffff:127.0.0.1" || /^127(\.\d{1,3}){3}$/.test(name);
}

import { createAgentServerTelemetryMount, startAgentServerTelemetryLifecycle, type AgentServerTelemetryOptions } from "./mounts/telemetry.js";
