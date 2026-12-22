// Starting one worker process: one concern. It finds the worker entry (beside this module in the workspace
// build, or beside the CLI bundle's files), checks every startup input against the worker's startup profile
// (launch-policy.ts: dev refuses; explicit serve mode filters NODE_OPTIONS), and forks it with this Node (fork's default executable; only module-scope.ts names the Node executable), an explicit execArgv
// (empty, plus the Node inspector on loopback with --inspect), fresh stdio pipes and the bootstrap packet as its one
// script argument. It waits for the worker's ready notice and has it load the project. The host's cancellation
// signal is checked before the fork and after every await; a revoked or failed start kills and reaps its child. A
// worker that exits or says nothing before it is ready fails the start with what it printed last.

import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { firstOwnFile, forkOwnScript } from "../module-scope.js";
import { StudioIpc, type StudioIpcChannel, type StudioWorkerLoadStartup, type StudioWorkerStartup } from "./ipc.js";
import type { StudioParentIpc } from "./attempts.js";
import type { StudioWorkerProject, StudioWorkerReady, StudioWorkerTarget } from "./messages.js";
import type { StudioTypeScriptChoice } from "./typescript.js";
import type { StudioSpawnObservationOptions, StudioObservationSession } from "./observation-carrier.js";
import {
  StudioLaunchRefusal, canonicalStartupToken, classifyNodeOptions, classifyStartupArgv, rebuildNodeOptions,
  startupEnvironmentValue as profileEnvironmentValue, validateStartup, filterServeNodeOptions, type StartupStage, type StudioWorkerLaunchMode
} from "./launch-policy.js";
import { studioHostEnvNameClass } from "@omega/studio-protocol";
import { workerEnvWriteProblem } from "./worker-env.js";
import { resolveInstalledRuntime, studioProjectRoot } from "./installed-runtime.js";
import {
  consumeLaunchPermit, permitLaunch, prepareLaunchSnapshot, studioBootstrapArgument, studioBootstrapPacket, studioTypeScriptPlan, studioWorkerStdio
} from "./native-launch.js";

const ENTRY_LAYOUTS = ["./worker-main.js", "./studio-worker.mjs", "../studio-worker.mjs"] as const;

// KI-09 U2 / fi-security W1: a new platform-injected name joins this policy only
// with fi-security confirmation. The prefix also covers future managed names.
// Module-only export: this policy is not part of the package barrel/public API.
export const STUDIO_WORKER_PLATFORM_ENV = Object.freeze({
  names: Object.freeze(["OMEGA_MANAGED_BEARER", "OMEGA_MANAGED_ACCOUNT_BEARER"] as const),
  prefix: "OMEGA_MANAGED_"
});

// fi-security L04 addendum-1: the Node.js variables that can load or redirect worker code. NODE_OPTIONS is rebuilt
// from the checked startup profile (never the parent's raw string); the others are removed. Nothing else is removed:
// the worker keeps the user's environment, provider keys included (ledger L02; no positive list of kept names).
export const STUDIO_WORKER_NODE_CODE_ENV = Object.freeze({
  removed: Object.freeze(["NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE"] as const),
  rebuilt: "NODE_OPTIONS" as const
});

/** Whether the worker environment drops `name`: a managed platform credential, or a Node code-loading variable. */
export function studioWorkerEnvironmentRemoves(name: string, platform: NodeJS.Platform = process.platform): boolean {
  // Windows environment names are case-insensitive, so any spelling of a managed name is that slot there.
  const upper = name.toUpperCase();
  if (upper.startsWith(STUDIO_WORKER_PLATFORM_ENV.prefix) || STUDIO_WORKER_PLATFORM_ENV.names.some((blocked) => upper === blocked)) return true;
  // Node reads its own variables by exact name, except on Windows.
  const spelled = platform === "win32" ? upper : name;
  return spelled === STUDIO_WORKER_NODE_CODE_ENV.rebuilt || (STUDIO_WORKER_NODE_CODE_ENV.removed as readonly string[]).includes(spelled);
}

/** Copies the fork environment without the removed slots; never mutates the parent's or caller's env. The launch adds the rebuilt NODE_OPTIONS. */
export function studioWorkerEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = Object.create(null) as NodeJS.ProcessEnv;
  // Match fork's enumerable env keys, including inherited ones, without copying
  // their prototype or invoking an inherited __proto__ setter on the result.
  for (const name in env) {
    if (studioWorkerEnvironmentRemoves(name, platform)) continue;
    kept[name] = env[name];
  }
  return kept;
}

/** The managed-credential copy the J06 startup tuple has always been computed from (unchanged semantics). */
function withoutManagedSlots(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = Object.create(null) as NodeJS.ProcessEnv;
  for (const name in env) {
    const upper = name.toUpperCase();
    if (upper.startsWith(STUDIO_WORKER_PLATFORM_ENV.prefix) ||
        STUDIO_WORKER_PLATFORM_ENV.names.some((blocked) => upper === blocked)) continue;
    kept[name] = env[name];
  }
  return kept;
}

export interface StudioSessionEnvRevisionCandidate {
  /** The host's base environment (its explicit env, or this process's). */
  readonly inherited: NodeJS.ProcessEnv;
  /** The proposed revision: values, and null for removals. */
  readonly patch: Readonly<Record<string, string | null>>;
  /** The complete environment a worker would start with if the revision were committed. */
  readonly effective: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** The revision comes from a session key give or forget: the exact name AGENTCC_API_KEY is admitted. */
  readonly sessionKeys?: boolean;
}

/**
 * Ledger L10b: a session env revision is checked BEFORE the host commits it. A revision naming a removed slot is refused
 * (it could otherwise reach a running worker), and NODE_OPTIONS is checked in every raw source under the startup profile.
 */
export function validateStudioSessionEnvRevision(candidate: StudioSessionEnvRevisionCandidate): void {
  const platform = candidate.platform ?? process.platform;
  const nodeOptions = (name: string): boolean => (platform === "win32" ? name.toUpperCase() : name) === STUDIO_WORKER_NODE_CODE_ENV.rebuilt;
  const named = Object.keys(candidate.patch);
  for (const name of named) {
    if (nodeOptions(name) || !studioWorkerEnvironmentRemoves(name, platform)) continue;
    const refusedClass = studioHostEnvNameClass(name);
    throw new StudioLaunchRefusal("POLICY_DENIED", "env-revision", "supplied.env", name,
      `Omega's managed platform credentials and the Node.js variables that could load other code are never given to the worker.${refusedClass === undefined || refusedClass === "malformed" ? "" : ` The name is a host ${refusedClass} name.`}`);
  }
  // The same names every other path that writes the host's environment refuses, NODE_OPTIONS included: a value check is not a control,
  // so a node option comes from the host's launch environment and a revision cannot name it.
  for (const name of named) {
    const problem = workerEnvWriteProblem(name, platform, candidate.sessionKeys === true);
    if (problem === undefined) continue;
    throw new StudioLaunchRefusal("POLICY_DENIED", "env-revision", "supplied.env", studioHostEnvNameClass(name) === "malformed" ? "(malformed name)" : name,
      `${problem}. A session key names a provider variable, not the host's own environment.`);
  }
  validateStartup({
    stage: "env-revision", inheritedExecArgv: [], explicitExecArgv: [],
    inheritedNodeOptions: profileEnvironmentValue(candidate.inherited, "NODE_OPTIONS", "env-revision", "process.NODE_OPTIONS", platform),
    suppliedNodeOptions: undefined,
    effectiveNodeOptions: profileEnvironmentValue(candidate.effective, "NODE_OPTIONS", "env-revision", "effective.NODE_OPTIONS", platform)
  });
}

/** The worker entry modules looked for, nearest first. */
export function studioWorkerEntryCandidates(from: string = import.meta.url): string[] {
  return ENTRY_LAYOUTS.map((layout) => fileURLToPath(new URL(layout, from)));
}

/** The worker entry inside omega's own package (module-scope.ts), never a file found outside it. */
export function findStudioWorkerEntry(from: string = import.meta.url): string {
  const found = firstOwnFile(from, ENTRY_LAYOUTS);
  if (found === undefined) throw new Error(`The Omega Studio worker entry is missing (looked for ${studioWorkerEntryCandidates(from).join(", ")}); rebuild omega.`);
  return found;
}

export interface StudioWorkerSpawnOptions {
  readonly entry: string;
  readonly target: StudioWorkerTarget;
  readonly typescript: StudioTypeScriptChoice;
  /** --inspect: the inspector's loopback port (0: any free one). */
  readonly inspectPort?: number;
  /** More flags (tests): each must pass the startup profile; permitted ones are passed on as they are checked. */
  readonly execArgv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  /** Explicit host intent; absent means dev/refuse. Never inferred from env or reload mode. */
  readonly startupMode?: StudioWorkerLaunchMode;
  readonly timeoutMs: number;
  /** Operator-owned qualification only. Never enabled by an environment variable. */
  readonly observation?: StudioSpawnObservationOptions;
}

/** Ledger L10a: the host's live generation for this start. Required: there is no default, never-revoked signal. */
export interface HostSpawnContext {
  /** The host's worker generation, a decimal integer from 1. */
  readonly generationId: string;
  /** Aborted by the host when it stops; the start is then revoked, and a forked child is killed and reaped. */
  readonly signal: AbortSignal;
  readonly sessionRevision: number;
}

export type CancellableStudioWorkerSpawnOptions = StudioWorkerSpawnOptions & HostSpawnContext;

export interface StudioSpawnedWorker {
  readonly child: ChildProcess;
  readonly ipc: StudioParentIpc;
  readonly ready: StudioWorkerReady;
  readonly project: StudioWorkerProject;
  readonly observation?: StudioObservationSession;
}

const INSPECT_FLAG = /^--(inspect|inspect-brk|inspect-wait|inspect-port|debug-port)(=|$)/;

/**
 * Worker code runs as this user, so it can signal this host. SIGUSR1 would open Node's inspector on loopback and let it
 * run code here, with what only the host holds (managed credentials, serve tokens). The host takes the signal instead,
 * from before its first worker starts; `--inspect` at launch still opens the inspector. Windows has no SIGUSR1.
 */
function ignoreInspectorSignal(): void {
  if (process.platform !== "win32" && !process.listeners("SIGUSR1").includes(inspectorSignalIgnored)) process.on("SIGUSR1", inspectorSignalIgnored);
}

function inspectorSignalIgnored(): void {}
const REAP_MS = 5_000;
/** Stands in for the project of an observed start revoked after ready: no load was sent. Never published (the host is stopped). */
const REVOKED_UNLOADED_PROJECT: StudioWorkerProject = Object.freeze({
  name: "", root: "", source: "workflow", entries: Object.freeze([]), secretValues: Object.freeze([]), tracing: "off"
});

function startupEnvironmentValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const keys = Object.keys(env).filter((key) => env[key] !== undefined &&
    (process.platform === "win32" ? key.toUpperCase() === name : key === name));
  // Windows fork chooses among case-insensitive duplicates. Do not guess that choice.
  if (keys.length > 1) return null;
  return keys.length === 0 ? "" : env[keys[0]!]!;
}

interface HostGeneration {
  readonly generation: number;
  readonly stage: StartupStage;
  readonly signal: AbortSignal | undefined;
}

/** Reads the caller's host context without trusting its shape; anything malformed carries no live generation. */
function hostGeneration(options: Partial<HostSpawnContext>): HostGeneration {
  const generation = typeof options.generationId === "string" && /^[1-9][0-9]{0,14}$/.test(options.generationId) ? Number(options.generationId) : 0;
  const revision = options.sessionRevision;
  const live = generation > 0 && typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 && options.signal instanceof AbortSignal;
  return { generation, stage: generation > 1 ? "restart" : "fork", signal: live ? options.signal : undefined };
}

function revoked(stage: StartupStage): StudioLaunchRefusal {
  return new StudioLaunchRefusal("LAUNCH_GENERATION_REVOKED", stage, "host", "generation", "The Studio worker host stopped before this worker was ready.");
}

/** Kills a child that is still running and waits (bounded) for its actual exit. */
function reap(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, REAP_MS);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.kill("SIGKILL");
  });
}

/** Forks a worker and has it load the project; `prepare` runs on the channel before anything arrives on it. */
export async function spawnStudioWorker(options: CancellableStudioWorkerSpawnOptions, prepare: (ipc: StudioParentIpc) => void): Promise<StudioSpawnedWorker> {
  const host = hostGeneration(options);
  if (host.signal?.aborted === true) throw revoked(host.stage);
  // No runtime carrier import, identity sampling, extra argv or descriptor on the default branch.
  const observationPlan = options.observation === undefined ? undefined :
    (await import("./observation-carrier.js")).prepareObservation(options.observation);
  const inspect = options.inspectPort === undefined ? [] : [`--inspect=127.0.0.1:${options.inspectPort}`];
  const source = options.env ?? process.env;
  // J06 first, on the unchanged tuple: the observed verifier judges exactly what the launcher has always computed
  // (parent flags, loader, inspector, caller flags; NODE_OPTIONS after the managed-slot copy). The startup profile
  // below is stricter and decides what is actually forked.
  const legacyExecArgv = [...process.execArgv.filter((flag) => !INSPECT_FLAG.test(flag)), ...options.typescript.execArgv, ...inspect, ...(options.execArgv ?? [])];
  observationPlan?.verifyStartup({ execArgv: legacyExecArgv, nodeOptions: startupEnvironmentValue(withoutManagedSlots(source), "NODE_OPTIONS") });
  const signal = host.signal;
  if (signal === undefined) {
    throw new StudioLaunchRefusal("LAUNCH_GENERATION_REVOKED", host.stage, "host", "generation",
      "This start carries no live host generation (generationId, signal and sessionRevision are required); no worker is started without one.");
  }
  if (signal.aborted) throw revoked(host.stage);

  // Dev keeps ledger L06 refusal. Only an explicit serve host may filter NODE_OPTIONS; explicit worker flags and
  // the TypeScript plan remain strict. The worker inherits no parent execArgv and no raw NODE_OPTIONS.
  const typescript = studioTypeScriptPlan(options.typescript, host.stage);
  const inheritedNodeOptions = options.env === undefined ? profileEnvironmentValue(process.env, "NODE_OPTIONS", host.stage, "process.NODE_OPTIONS") : undefined;
  const suppliedNodeOptions = options.env === undefined ? undefined : profileEnvironmentValue(options.env, "NODE_OPTIONS", host.stage, "supplied.NODE_OPTIONS");
  const filtered = options.startupMode === "serve" ?
    filterServeNodeOptions(inheritedNodeOptions ?? suppliedNodeOptions, host.stage, "effective.NODE_OPTIONS") : undefined;
  validateStartup({
    stage: host.stage, inheritedExecArgv: [], explicitExecArgv: options.execArgv ?? [],
    inheritedNodeOptions: filtered === undefined ? inheritedNodeOptions : undefined,
    suppliedNodeOptions: filtered === undefined ? suppliedNodeOptions : undefined,
    effectiveNodeOptions: filtered === undefined ? inheritedNodeOptions ?? suppliedNodeOptions : rebuildNodeOptions(filtered.permitted),
    ...(options.inspectPort === undefined ? {} : { studioInspectPort: options.inspectPort })
  });
  const explicit = classifyStartupArgv(options.execArgv ?? [], host.stage, "options.execArgv");
  const fromNodeOptions = filtered?.permitted ?? classifyNodeOptions(inheritedNodeOptions ?? suppliedNodeOptions, host.stage, "effective.NODE_OPTIONS");
  const execArgv = [...explicit.map(canonicalStartupToken), ...inspect];
  const nodeOptions = rebuildNodeOptions(fromNodeOptions);
  const installed = resolveInstalledRuntime(import.meta.url, options.entry, host.stage);
  const env = studioWorkerEnvironment(source);
  if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions;
  // Bind the exact fork inputs BEFORE child code can change its process view. The copy survives
  // the ready wait and manifest/history handshakes; no late worker environment is authoritative.
  const startup: StudioWorkerStartup = Object.freeze({
    execArgv: Object.freeze([...execArgv]),
    nodeOptions: startupEnvironmentValue(env, "NODE_OPTIONS"),
    preserveSymlinks: startupEnvironmentValue(env, "NODE_PRESERVE_SYMLINKS"),
    preserveSymlinksMain: startupEnvironmentValue(env, "NODE_PRESERVE_SYMLINKS_MAIN")
  });
  const projectRoot = studioProjectRoot(options.target);
  if (projectRoot === undefined) {
    throw new StudioLaunchRefusal(
      "POLICY_DENIED",
      host.stage,
      "host",
      "projectRoot",
      "A worker start requires a canonical project root for the target."
    );
  }
  const packet = studioBootstrapPacket({
    generation: host.generation, projectRoot, installedRuntimeDir: installed.installedRuntimeRoot,
    permittedStartupTokens: [...explicit, ...fromNodeOptions].map(canonicalStartupToken), inspect: options.inspectPort !== undefined
  });
  const snapshot = prepareLaunchSnapshot({
    generationId: options.generationId, sessionRevision: options.sessionRevision, execArgv, env,
    args: [...(observationPlan?.argv ?? []), studioBootstrapArgument(packet)], stdio: studioWorkerStdio(observationPlan !== undefined),
    observed: observationPlan !== undefined
  });
  const permit = permitLaunch(snapshot);
  // Check and fork in one synchronous step: nothing can revoke this generation between them.
  consumeLaunchPermit(permit, snapshot, signal, host.stage);
  ignoreInspectorSignal();
  const child = forkOwnScript(import.meta.url, installed.bootstrapRealpath, snapshot.args, {
    execArgv: [...snapshot.execArgv], env: snapshot.env as NodeJS.ProcessEnv, stdio: [...snapshot.stdio], serialization: "json"
  });
  if (filtered !== undefined && filtered.droppedFlags.length > 0) {
    process.stderr.write(`omega serve: worker NODE_OPTIONS omitted flags: ${filtered.droppedFlags.join(", ")}\n`);
  }
  child.stdin?.on("error", () => undefined);
  child.stdin?.end();
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => { process.stdout.write(chunk); });
  child.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
    stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
  });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(revoked(host.stage));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  void aborted.catch(() => undefined);
  const ipc: StudioParentIpc = new StudioIpc(child as unknown as StudioIpcChannel);
  if (observationPlan === undefined) prepare(ipc);
  let observation: StudioObservationSession | undefined;
  let cancelReady: (() => void) | undefined;
  try {
    if (observationPlan !== undefined) prepare(ipc);
    const readyPromise = new Promise<StudioWorkerReady>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The Omega Studio worker said nothing for ${options.timeoutMs} ms`)), options.timeoutMs);
      const exited = (code: number | null, exitSignal: NodeJS.Signals | null) => {
        clearTimeout(timer);
        reject(new Error(`The Omega Studio worker exited (${exitSignal ?? `code ${code}`}) before it was ready${lastLine(stderr)}`));
      };
      child.once("exit", exited);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      ipc.onNotice("ready", (notice) => { clearTimeout(timer); child.off("exit", exited); resolve(notice); });
      cancelReady = () => { clearTimeout(timer); child.off("exit", exited); };
    });
    // Install the fd3 ready listener before awaiting independent enrollment on fd4; a revoked start leaves it unsettled.
    void readyPromise.catch(() => undefined);
    observation = observationPlan?.attach(child);
    // J06 owns an observed generation's teardown: its terminal transport needs START, then an orderly END, so a
    // revoked observed start is never killed mid-START. It waits for ready as before. Revoked before the load call is
    // sent, it is handed back UNLOADED; revoked after, the load already in flight completes (project modules may be
    // imported after close) and the stopped host tears it down unpublished (host.ts stopAfterStartup).
    const ready = observation === undefined ? await Promise.race([readyPromise, aborted]) : await Promise.race([
      Promise.all([readyPromise, observation.ready]).then(([notice]) => notice), observation.failed
    ]);
    if (observation !== undefined && ready.pid !== child.pid) throw new Error("Studio observation: ready pid does not join retained child");
    if (signal.aborted) {
      if (observation === undefined) throw revoked(host.stage);
      // No load is dispatched after the stop, so no project code is imported. The host sees it is stopped before it
      // reads the project and shuts this worker down through the J06 terminal path (host.ts stopAfterStartup).
      return { child, ipc, ready, project: REVOKED_UNLOADED_PROJECT, observation };
    }
    let onExit: ((code: number | null, exitSignal: NodeJS.Signals | null) => void) | undefined;
    const exitedWhileLoading = new Promise<never>((_, reject) => {
      onExit = (code, exitSignal) => reject(new Error(`The Omega Studio worker exited (${exitSignal ?? `code ${code}`}) while loading the project${lastLine(stderr)}`));
      child.once("exit", onExit);
    });
    try {
      const request = { target: options.target, typescript: typescript.loader, startup } satisfies StudioWorkerLoadStartup & {
        readonly target: StudioWorkerTarget; readonly typescript: StudioTypeScriptChoice["loader"];
      };
      const load = observation === undefined ? Promise.race([ipc.call("load", request), exitedWhileLoading, aborted]) :
        Promise.race([ipc.call("load", request), exitedWhileLoading]);
      const project = observation === undefined ? await load : await Promise.race([load, observation.failed]);
      // A default start revoked during load fails here; an observed one is returned and the stopped host tears it down.
      if (signal.aborted && observation === undefined) throw revoked(host.stage);
      return { child, ipc, ready, project, ...(observation === undefined ? {} : { observation }) };
    } finally { child.off("exit", onExit!); }
  } catch (error) {
    cancelReady?.();
    observation?.abort(new Error("Studio observation: worker startup failed"));
    ipc.close(error instanceof Error ? error : new Error(String(error)));
    await reap(child);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

function lastLine(text: string): string {
  const line = text.trim().split("\n").filter((item) => item.trim() !== "").at(-1);
  return line === undefined ? "" : `: ${line.trim()}`;
}
