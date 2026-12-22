// The worker host: one concern, the worker's lifecycle in the parent. It starts the worker that runs the
// project's code, sends it every run (remote-project.ts), restarts it when project files change (in-flight
// runs get a grace period, or with `defer` are waited for) and when it exits on its own (its runs are then
// interrupted; Continue finishes them in the next worker), and reports all of it as dev events. The parent's
// server, token, store and threads are never touched by any of this. Each worker names its manifest env values
// before its code runs, so a reason the host reports (what a worker printed as it died) never carries one.

import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentWorkflowRunOutput, RunSteerOutcome } from "@omega/core";
import {
  StudioProtocolError, type StudioDevEvent, type StudioReloadMode, type StudioSocietyControlAction, type StudioSocietyControlResult,
  type StudioWorkerFailure, type StudioWorkerInfo, type StudioWorkerState
} from "@omega/studio-protocol";
import { StudioSecretValues } from "../http/redaction.js";
import { MEMORY_UNAVAILABLE } from "../runs/memory-list.js";
import { StudioIpcRemoteError } from "./ipc.js";
import type { StudioProject } from "../project/types.js";
import { StudioRemoteAttempts, type StudioParentIpc, type StudioRemoteAttempt, type StudioRemoteRunStarted } from "./attempts.js";
import { StudioWorkerExited, type StudioDevControl, type StudioDevEventRecord } from "./dev-control.js";
import type { StudioWorkerProject, StudioWorkerTarget } from "./messages.js";
import { projectFingerprints, remoteProject } from "./remote-project.js";
import { remoteRunStore } from "./remote-store.js";
import { findStudioWorkerEntry, spawnStudioWorker, validateStudioSessionEnvRevision, type StudioSpawnedWorker } from "./spawn.js";
import { STUDIO_PYTHON_DEBUG_VARIABLE } from "./python-debug.js";
import { chooseStudioTypeScript, type StudioTypeScriptChoice } from "./typescript.js";
import { studioProjectContextRepairPolicyEnv } from "./context-repair-policy-env.js";
import { studioTypeScriptPlan } from "./native-launch.js";
import { projectEntryUi, withEntryUi } from "../ui/project-ui.js";
import type { StudioWorkerLaunchMode } from "./launch-policy.js";
import type { StudioObservationOptions, StudioObservationSession } from "./observation-carrier.js";

export const DEFAULT_RELOAD_GRACE_MS = 10_000;
const READY_WAIT_MS = 60_000;
const RECENT_EVENTS = 50;
const SHUTDOWN_MS = 3_000;
/** A worker that exits on its own this many times within the window is not started again until a file changes. */
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 30_000;
/** Production serve has no file watcher to start a worker again: after a failure it waits this long, then twice as long each time, up to the cap. */
const SERVE_RETRY_MS = 30_000;
const SERVE_RETRY_MAX_MS = 5 * 60_000;

export interface StudioWorkerHostOptions {
  readonly target: StudioWorkerTarget;
  /** The project directory (where tsx is looked for). */
  readonly root: string;
  readonly reload?: StudioReloadMode;
  readonly graceMs?: number;
  /** --inspect: the worker's inspector port on 127.0.0.1 (0: any free one). */
  readonly inspectPort?: number;
  /** --debug-port / --wait-for-client: carried to the worker as OMEGA_STUDIO_PYTHON_DEBUG, read by the project loader. */
  readonly pythonDebug?: { readonly port: number; readonly wait: boolean };
  readonly workerEntry?: string;
  /** More worker flags, and a TypeScript choice instead of the detected one (tests). */
  readonly execArgv?: readonly string[];
  readonly typescript?: StudioTypeScriptChoice;
  readonly env?: NodeJS.ProcessEnv;
  /** Production serve explicitly selects filtering; local Studio/dev keeps startup refusal by default. */
  readonly startupMode?: StudioWorkerLaunchMode;
  /** Serve only: the first wait before a worker that failed is started again (tests; default 30 s, doubling up to 5 minutes). */
  readonly serveRetryMs?: number;
  /** Keep model text with model-stream events (the local content lane, on by default; `--content-lane=off`). */
  readonly contentLane?: boolean;
  /** Explicit operator-owned qualification. Each generation receives a fresh fd4 endpoint. */
  readonly observation?: StudioObservationOptions;
}

interface Current {
  readonly child: ChildProcess;
  readonly ipc: StudioParentIpc;
  readonly pid: number;
  readonly generation: number;
  readonly startedAt: string;
  readonly inspector: string | null;
  expectedExit: "reload" | "close" | undefined;
  readonly observation?: StudioObservationSession;
}

export class StudioWorkerHost implements StudioDevControl {
  readonly hostEpoch = randomUUID();
  private current: Current | undefined;
  private observationFailure: Error | undefined;
  // Observation lifecycle work stays owned even while no ready `current` exists. Default mode
  // uses its original paths; only an explicit observation option enables these joins.
  private observationClose: Promise<void> | undefined;
  private readonly observationStarts = new Set<Promise<void>>();
  private readonly observationStops = new WeakMap<Current, Promise<string[]>>();
  private readonly observationStopping = new Set<Promise<string[]>>();
  private readonly observationStopErrors: string[] = [];
  private generation = 0;
  // Ledger L10 seam. Both close paths assign "stopped" synchronously when called (close() for observation,
  // closeDefault() otherwise); that one assignment revokes every pending worker start, so no start can succeed
  // after close. The J06 carrier lines that perform the assignment stay byte-equal.
  private stateValue: StudioWorkerState = "starting";
  private readonly startControllers = new Set<AbortController>();
  private readonly pendingStarts = new Set<Promise<void>>();
  private get state(): StudioWorkerState { return this.stateValue; }
  private set state(next: StudioWorkerState) {
    this.stateValue = next;
    if (next === "stopped") { clearTimeout(this.retryTimer); for (const controller of this.startControllers) controller.abort(); }
  }
  private problem: string | null = null;
  private failure: StudioWorkerFailure | null = null;
  private description!: StudioWorkerProject;
  private loaded!: StudioProject;
  private fingerprints = new Map<string, string | null>();
  private ready: Promise<void> = Promise.resolve();
  private reloading: Promise<void> | undefined;
  private reloadAgain: string[] | undefined;
  private eventId = 0;
  private readonly recent: StudioDevEventRecord[] = [];
  private readonly eventListeners = new Set<(record: StudioDevEventRecord) => void>();
  private readonly projectListeners = new Set<(project: StudioProject) => void>();
  private readonly runListeners = new Set<(start: StudioRemoteRunStarted) => void>();
  private readonly secretListeners = new Set<(values: readonly string[], exactValues?: readonly string[]) => void>();
  // Values only, monotonic across generations: manifest announcements and applied session values.
  // Never seed this from the parent's env or the server token (neither belongs in the worker).
  private readonly secrets = new StudioSecretValues();
  private readonly attempts: StudioRemoteAttempts;
  private readonly generationFingerprints = new Map<number, ReadonlyMap<string, string | null>>();
  /** Model keys given this session, as variables (null: removed); every worker gets them. */
  private readonly sessionEnv = new Map<string, string | null>();
  private sessionRevision = 0;
  /** The project's promoted context repair policies named for every worker; empty when there is nothing to add. */
  private readonly projectPolicyEnv: Readonly<Record<string, string>>;
  private crashes: number[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retries = 0;
  private readonly entry: string;
  private readonly typescript: StudioTypeScriptChoice;
  private readonly mode: StudioReloadMode;

  private constructor(private readonly options: StudioWorkerHostOptions) {
    this.entry = options.workerEntry ?? findStudioWorkerEntry();
    this.typescript = options.typescript ?? chooseStudioTypeScript(options.root);
    this.mode = options.reload ?? "restart";
    this.projectPolicyEnv = studioProjectContextRepairPolicyEnv(options.env ?? process.env, options.root, (line) => { process.stderr.write(`${line}\n`); });
    this.attempts = new StudioRemoteAttempts((start) => { for (const listener of this.runListeners) listener(start); }, options.contentLane ?? true);
  }

  /** Starts the first worker; a project that cannot be loaded fails here with its message. */
  static async start(options: StudioWorkerHostOptions): Promise<StudioWorkerHost> {
    const host = new StudioWorkerHost(options);
    await host.startWorker();
    return host;
  }

  get project(): StudioProject { return this.loaded; }
  get reloadMode(): StudioReloadMode { return this.mode; }
  get inFlight(): number { return this.attempts.size; }
  /** Read through a getter so a close during an await is seen (TypeScript narrows a plain field). */
  private get stopped(): boolean { return this.state === "stopped" || this.observationClose !== undefined; }

  info(): StudioWorkerInfo {
    // The reason is reported while the worker is failed only, not while the next one starts.
    const failed = this.state === "failed";
    return {
      pid: this.current?.pid ?? null, generation: this.generation, state: this.state, startedAt: this.current?.startedAt ?? null,
      typescript: effectiveTypeScriptLoader(this.typescript), inspector: this.current?.inspector ?? null, reload: this.mode,
      problem: failed ? this.problem : null, failure: failed ? this.failure : null
    };
  }

  tracing(): "on" | "off" { return this.description.tracing; }
  recentEvents(): readonly StudioDevEventRecord[] { return [...this.recent]; }
  subscribe(listener: (record: StudioDevEventRecord) => void): () => void { return listen(this.eventListeners, listener); }
  onProject(listener: (project: StudioProject) => void): () => void { return listen(this.projectListeners, listener); }
  onRunStarted(listener: (start: StudioRemoteRunStarted) => void): () => void { return listen(this.runListeners, listener); }
  onSecretValues(listener: (values: readonly string[], exactValues?: readonly string[]) => void): () => void { return listen(this.secretListeners, listener); }

  /** A `--workflow` module's own `store` export, reached through the worker; undefined when it has none. */
  moduleStore() {
    const methods = this.description.store?.methods;
    if (methods === undefined) return undefined;
    for (const name of ["save", "get", "list"] as const) {
      if (!methods.includes(name)) throw new Error("Workflow module export `store` must implement save(), get(), and list().");
    }
    return remoteRunStore((call) => this.whenReady().then(() => this.current!.ipc.call("store", call)), methods);
  }

  /** Project files changed: restart the worker once in-flight runs finish or the grace period ends. Coalesces. */
  reload(files: readonly string[]): Promise<void> {
    if (this.options.observation !== undefined && this.observationFailure !== undefined) return Promise.reject(this.observationFailure);
    if (this.stopped) return this.observationClose ?? Promise.resolve();
    if (this.reloading !== undefined) {
      this.reloadAgain = [...(this.reloadAgain ?? []), ...files];
      return this.reloading;
    }
    // Register the observed reload before it can emit an event whose listener calls close().
    const work = this.options.observation === undefined ? this.runReload(files) : Promise.resolve().then(() => this.runReload(files));
    this.reloading = work.finally(() => {
      this.reloading = undefined;
      const again = this.reloadAgain;
      this.reloadAgain = undefined;
      if (again !== undefined) {
        const next = this.reload(again);
        if (this.options.observation !== undefined) void next.catch(() => undefined); // Refusal remains sticky on the host.
        else void next;
      }
    });
    return this.reloading;
  }

  /** Sets (or, with null, removes) variables for the worker running now and every worker started later. */
  async applySessionEnv(values: Readonly<Record<string, string | null>>, options: { readonly sessionKeys?: boolean } = {}): Promise<void> {
    const sessionKeys = options.sessionKeys === true;
    // Learn before applying: replacement and null deletion must not forget earlier values.
    this.learnSecrets(Object.values(values).filter((value): value is string => value !== null));
    // Ledger L10 seam: a stopped host commits nothing. The complete proposed environment is checked (startup profile,
    // worker denylist) BEFORE the revision is committed; a refused revision is never kept, sent, or used by a restart.
    if (this.stopped) return;
    const proposed = new Map(this.sessionEnv);
    for (const [name, value] of Object.entries(values)) proposed.set(name, value);
    const inherited = this.baseEnv() ?? process.env;
    validateStudioSessionEnvRevision({ inherited, patch: values, effective: withSessionEnv(inherited, proposed), sessionKeys });
    for (const [name, value] of Object.entries(values)) this.sessionEnv.set(name, value);
    this.sessionRevision += 1;
    const current = this.current;
    if (current !== undefined) await current.ipc.call("env", { values, sessionKeys });
  }

  /** A steer for a run the worker executes: the worker's core queues it and answers when it is folded in or the run settles. */
  async steerRun(request: { readonly runId: string; readonly message: string; readonly from?: string }): Promise<RunSteerOutcome> {
    const current = this.current;
    if (current === undefined || this.state !== "ready") return { status: "not_running", runId: request.runId };
    return current.ipc.call("steer", request);
  }

  /** Apply a society control in the worker that owns the society entry. */
  async societyControl(request: {
    readonly runId: string;
    readonly scope: "member" | "swarm";
    readonly taskId?: string;
    readonly action: StudioSocietyControlAction;
    readonly note?: string;
  }): Promise<StudioSocietyControlResult> {
    const current = this.current;
    if (current === undefined || this.state !== "ready") return { runId: request.runId, scope: request.scope, action: request.action, status: "not_running", ...(request.taskId === undefined ? {} : { taskId: request.taskId }) };
    return current.ipc.call("societyControl", request);
  }

  /** The environment a worker starts from before session keys: the given one (or this process's) with the project's promoted policies named. */
  private baseEnv(): NodeJS.ProcessEnv | undefined {
    return Object.keys(this.projectPolicyEnv).length === 0 ? this.options.env : { ...(this.options.env ?? process.env), ...this.projectPolicyEnv };
  }

  /** Deployment data erase: stops (or re-allows) the live bridge children of the worker running now. */
  async bridgeLifecycle(action: "stop" | "allow"): Promise<number> {
    const current = this.current;
    if (current !== undefined && this.state === "ready") return (await current.ipc.call("bridgeLifecycle", { action })).stopped;
    // A worker that is starting or reloading may start bridge children during the erase: refuse (fail closed), never answer 0.
    if (action === "stop" && (this.state === "starting" || this.state === "reloading")) throw new Error("The worker is not ready");
    return 0;
  }

  /** The environment a new worker starts with: the given one (or this process's), with this session's keys applied. */
  private workerEnv(): NodeJS.ProcessEnv | undefined {
    const debug = this.options.pythonDebug;
    if (this.sessionEnv.size === 0 && debug === undefined) return this.baseEnv();
    const env: NodeJS.ProcessEnv = { ...(this.baseEnv() ?? process.env) };
    if (debug !== undefined) env[STUDIO_PYTHON_DEBUG_VARIABLE] = `${debug.port}${debug.wait ? ":wait" : ""}`;
    for (const [name, value] of this.sessionEnv) { if (value === null) delete env[name]; else env[name] = value; }
    return env;
  }

  /** Ledger L10 seam: one revocable start. Stop aborts its signal synchronously; close joins it and the exit of any child it produced. */
  private trackStart(launch: (signal: AbortSignal) => Promise<StudioSpawnedWorker>): Promise<StudioSpawnedWorker> {
    const controller = new AbortController();
    this.startControllers.add(controller);
    const started = launch(controller.signal);
    // Registered before the caller's await, so this sees a stop that lands before the start is taken over.
    const settled: Promise<void> = started.then(
      (spawned) => (controller.signal.aborted ? ended(spawned.child).then(() => undefined) : undefined), () => undefined
    ).finally(() => { this.startControllers.delete(controller); this.pendingStarts.delete(settled); });
    this.pendingStarts.add(settled);
    return started;
  }

  /** Ledger L10 seam: settles once every tracked start, and the exit of any child it produced, has settled. */
  private async joinPendingStarts(): Promise<void> {
    while (this.pendingStarts.size > 0) await Promise.allSettled([...this.pendingStarts]);
  }

  /** Stops the worker (closing a module store it holds); store close errors are thrown here. */
  close(): Promise<void> {
    if (this.options.observation === undefined) return this.closeDefault();
    if (this.observationClose !== undefined) return this.observationClose;
    this.state = "stopped";
    this.reloadAgain = undefined;
    // Non-async public method: callers receive the SAME promise, not async wrapper promises.
    // Defer the join until the promise is installed, including for reentrant event listeners.
    this.observationClose = Promise.resolve().then(() => this.closeObserved());
    return this.observationClose;
  }

  private async closeDefault(): Promise<void> {
    if (this.state === "stopped") { if (this.observationFailure !== undefined) throw this.observationFailure; return; }
    this.state = "stopped";
    // Ledger L10 seam: the assignment above revoked every pending start; join them and their actual exits, Current or not.
    await this.joinPendingStarts();
    const current = this.current;
    if (current === undefined) { if (this.observationFailure !== undefined) throw this.observationFailure; return; }
    const errors = await this.stopWorker(current, "close");
    if (errors.length > 0) throw new Error(errors.join("; "));
    if (this.observationFailure !== undefined) throw this.observationFailure;
  }

  private async closeObserved(): Promise<void> {
    // Recheck after each await: a startup already in flight may produce a Current and then
    // start its own observed teardown. A rejection does not excuse joining the other work.
    for (;;) {
      if (this.current !== undefined) void this.stopWorker(this.current, "close").catch(() => undefined);
      const pending: Promise<unknown>[] = [...this.observationStarts, ...this.observationStopping];
      if (this.reloading !== undefined) pending.push(this.reloading);
      if (pending.length === 0) break;
      const results = await Promise.allSettled(pending);
      if (results.some((result) => result.status === "rejected")) {
        this.observationFailure ??= new Error("Studio observation: lifecycle operation refused");
      }
    }
    this.state = "stopped";
    if (this.observationStopErrors.length > 0) throw new Error(this.observationStopErrors.join("; "));
    if (this.observationFailure !== undefined) throw this.observationFailure;
  }

  private async runReload(files: readonly string[]): Promise<void> {
    if (this.options.observation !== undefined && this.stopped) return;
    let release!: () => void;
    this.ready = new Promise<void>((resolve) => { release = resolve; });
    this.state = "reloading";
    const graceMs = this.mode === "defer" ? null : this.options.graceMs ?? DEFAULT_RELOAD_GRACE_MS;
    this.emit({ kind: "studio.worker.reloading", at: now(), files: files.slice(0, 20), inFlight: this.attempts.size, graceMs });
    try {
      const idle = this.attempts.whenIdle();
      if (graceMs === null) await idle;
      else await Promise.race([idle, new Promise((resolve) => setTimeout(resolve, graceMs).unref())]);
      if (this.stopped) return;
      if (this.current !== undefined) {
        const current = this.current; const errors = await this.stopWorker(current, "reload");
        if (current.observation !== undefined && errors.length > 0) {
          this.fail("load", "Studio observation: prior generation did not close cleanly", current.generation);
          throw this.observationFailure ?? new Error("Studio observation: prior generation incomplete");
        }
      }
      if (this.options.observation !== undefined && this.stopped) return;
      this.crashes = [];
      await this.startWorker("files");
    } finally { release(); }
  }

  /** Register observed startup before it can call out; close joins it even with no current worker. */
  private startWorker(reason?: "files" | "crash"): Promise<void> {
    if (this.options.observation === undefined) return this.startWorkerGeneration(reason);
    const pending = Promise.resolve().then(() => this.stopped ? undefined : this.startWorkerGeneration(reason));
    this.observationStarts.add(pending);
    void pending.then(() => { this.observationStarts.delete(pending); }, () => {
      this.observationFailure ??= new Error("Studio observation: generation startup refused");
      this.observationStarts.delete(pending);
    });
    return pending;
  }

  /** Starts a worker and swaps in the project it loaded. On a reload, a failure keeps the host up and says why. */
  private async startWorkerGeneration(reason?: "files" | "crash"): Promise<void> {
    // Ledger L10 seam: a stopped host starts nothing (and never leaves "stopped" for "starting").
    if (this.stopped) return;
    const generation = ++this.generation;
    this.state = "starting";
    let spawned;
    try {
      if (this.observationFailure !== undefined) throw this.observationFailure;
      spawned = await this.trackStart((signal) => spawnStudioWorker({
        entry: this.entry, target: this.options.target, typescript: this.typescript, timeoutMs: READY_WAIT_MS,
        generationId: String(generation), signal, sessionRevision: this.sessionRevision,
        ...(this.options.startupMode === undefined ? {} : { startupMode: this.options.startupMode }),
        ...(this.options.inspectPort === undefined ? {} : { inspectPort: this.options.inspectPort }),
        ...(this.options.execArgv === undefined ? {} : { execArgv: this.options.execArgv }),
        ...(this.workerEnv() === undefined ? {} : { env: this.workerEnv()! }),
        ...(this.options.observation === undefined ? {} : { observation: { ...this.options.observation, generation } })
      }, (ipc) => {
        this.attempts.bind(ipc);
        // Answered before the worker imports any entry module (worker-main.ts waits for it).
        ipc.handle("secrets", async ({ values, exactValues }) => {
          this.learnSecrets(values, exactValues);
          // loadWorkerProject's beforeImport awaits this reply. A separate values-only call populates
          // the new registry BEFORE entry loading, never restoring old/forgotten values to process.env.
          // Repeat if a session update arrived during either acknowledgement, so the handshake cannot
          // release an obsolete snapshot. The final revision check and return have no intervening await.
          let revision: number;
          do {
            revision = this.sessionRevision;
            const exact = this.secrets.exactValues();
            await ipc.call("maskingHistory", { values: this.secrets.values(), ...(exact.length === 0 ? {} : { exactValues: exact }) });
            if (this.sessionEnv.size > 0) await ipc.call("env", { values: Object.fromEntries(this.sessionEnv), sessionKeys: true });
          } while (revision !== this.sessionRevision);
          return null;
        });
      }));
    } catch (error) {
      if (this.options.observation !== undefined) {
        this.observationFailure ??= new Error("Studio observation: generation startup refused");
        if (!this.stopped) this.fail("load", this.observationFailure.message, generation);
        // Unlike default reload's recoverable load error, an observed generation refusal must
        // reject the initiating reload AND any close waiting for this startup.
        throw this.observationFailure;
      }
      if (reason === undefined) throw error;
      // Ledger L10 seam: a start revoked by close reports nothing after close.
      if (this.stopped) return;
      this.fail("load", error instanceof Error ? error.message : String(error), generation);
      return;
    }
    const current: Current = {
      child: spawned.child, ipc: spawned.ipc, pid: spawned.ready.pid, generation, startedAt: now(), inspector: spawned.ready.inspector, expectedExit: undefined,
      ...(spawned.observation === undefined ? {} : { observation: spawned.observation })
    };
    if (current.observation !== undefined) void current.observation.failed.catch(() => {
      this.observationFailure ??= new Error("Studio observation: generation transport failed");
      if (this.current === current && !this.stopped) this.fail("load", this.observationFailure.message, current.generation);
    });
    if (this.stopped) { await this.stopAfterStartup(current); return; }
    this.learnSecrets(spawned.project.secretValues, spawned.project.exactSecretValues);
    this.current = current;
    // In observation mode, a crash during the awaited session update must close the pending IPC call.
    if (current.observation !== undefined) void ended(spawned.child).then(({ code, signal }) => this.exited(current, code, signal));
    // A key given while this worker was starting reached the environment after it was forked: send it now.
    if (this.sessionEnv.size > 0) await current.ipc.call("env", { values: Object.fromEntries(this.sessionEnv), sessionKeys: true }).catch(() => undefined);
    // Generative UI components are built here, beside the server that serves them, never in the worker.
    const entryUi = await projectEntryUi(spawned.project.root);
    // Ledger L10 seam: a default-mode close during that send revoked this start. closeDefault stops this Current; publish nothing.
    if (current.observation === undefined && this.stopped) return;
    if (current.observation !== undefined && this.stopped) { await this.stopAfterStartup(current); return; }
    // Re-read: observation callbacks set this asynchronously, which the earlier narrowing cannot see.
    const observedFailure = this.observationFailure as Error | undefined;
    if (current.observation !== undefined && observedFailure !== undefined) {
      current.observation.abort(observedFailure);
      if (reason !== undefined) this.fail("load", observedFailure.message, current.generation);
      throw observedFailure;
    }
    if (current.observation === undefined) void ended(spawned.child).then(({ code, signal }) => this.exited(current, code, signal));
    const before = this.fingerprints;
    this.description = spawned.project;
    this.loaded = withEntryUi(remoteProject(spawned.project, generation, (bound, attempt) => this.execute(bound, attempt),
      (request) => this.whenReady().then(() => this.current!.ipc.call("tryCall", request)),
      async (bound, request) => {
        const current = this.current;
        // A worker that is not ready or was replaced was never asked: "not_dispatched" is refused like any non-copy (409), never read
        // as "no native copy" (which would publish a mirror-only copy), and owes no cleanup since nothing was dispatched.
        if (this.state !== "ready" || current?.generation !== bound) return { status: "not_dispatched" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Copy acknowledgement timed out")), 35_000).unref(); });
          const { checkpointId, ...whole } = request;
          const result = await Promise.race([checkpointId === undefined ? current.ipc.call("copyBridgeThread", whole) : current.ipc.call("forkBridgeThread", { ...whole, checkpointId }), deadline]);
          return result.status === "copied" && (this.current !== current || this.state !== "ready") ? { status: "ambiguous" } : result;
        } catch { return { status: "ambiguous" }; } // Never replay a copy into a replacement worker.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return MEMORY_UNAVAILABLE;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Memory operation timed out")), 5_000).unref(); });
          const result = await Promise.race([current.ipc.call("listMemory", request), deadline]);
          return this.current === current && this.state === "ready" ? result : MEMORY_UNAVAILABLE;
        } catch (error: unknown) {
          if (this.current === current && this.state === "ready" && Object.hasOwn(request, "mutation") && error instanceof StudioIpcRemoteError) {
            const code = Object.hasOwn(error, "code") ? error.code : undefined;
            if (code === "invalid_request" || code === "not_found") throw new StudioProtocolError(code,
              code === "invalid_request" ? "Provide content (1–10000 characters), up to 20 tags (64 characters each), and a writable scope." : "No memory with this id is available to this run.", code === "invalid_request" ? 400 : 404);
          }
          return MEMORY_UNAVAILABLE; // Never replay an operation into a replacement generation.
        } finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Cleanup acknowledgement timed out")), 5_000).unref(); });
          const result = await Promise.race([current.ipc.call("forgetBridgeThread", request), deadline]);
          return result === false ? false : this.current === current && this.state === "ready" ? result : "ambiguous";
        } catch { return "ambiguous"; } // Never dispatch cleanup into a replacement generation.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return { status: "failed" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Native history read timed out")), 35_000).unref(); });
          const result = await Promise.race([current.ipc.call("readBridgeHistory", request), deadline]);
          return this.current === current && this.state === "ready" ? result : { status: "failed" };
        } catch { return { status: "failed" }; } // A replacement worker cannot reconcile this admission's native head.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return { status: "failed" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Past the client's own 30 s read deadline, so its outcome arrives first.
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Store read timed out")), 35_000).unref(); });
          const result = await Promise.race([current.ipc.call("readBridgeStore", request), deadline]);
          return this.current === current && this.state === "ready" ? result : { status: "failed" };
        } catch { return { status: "failed" }; } // A read is never replayed into a replacement generation.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return { status: "unsupported" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Native seed acknowledgement timed out")), 35_000).unref(); });
          const result = await Promise.race([current.ipc.call("seedBridgeThread", request), deadline]);
          return result.status === "seeded" && (this.current !== current || this.state !== "ready") ? { status: "ambiguous" } : result;
        } catch { return { status: "ambiguous" }; } // Never replay a seed into a replacement worker.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        // Not ready (reload, restart, failure) is transient: never "unsupported", which would select the serve table.
        if (this.state !== "ready" || current?.generation !== bound) return { status: "timeout" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Store operation timed out")), 35_000).unref(); });
          return await Promise.race([current.ipc.call("bridgeStore", request), deadline]);
        } catch { return { status: "failed" }; } // Never replay a store write into a replacement worker.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return { status: "failed" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Native subgraph state read timed out")), 35_000).unref(); });
          const result = await Promise.race([current.ipc.call("readBridgeSubgraphs", request), deadline]);
          return this.current === current && this.state === "ready" ? result : { status: "failed" };
        } catch { return { status: "failed" }; } // A read is never replayed into a replacement generation.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return { status: "failed" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Subgraph checkpoint read timed out")), 70_000).unref(); });
          const result = await Promise.race([current.ipc.call("readBridgeSubgraphCheckpoints", request), deadline]);
          return this.current === current && this.state === "ready" ? result : { status: "failed" };
        } catch { return { status: "failed" }; } // A read: nothing to replay, and no replacement generation answers for this one.
        finally { clearTimeout(timer); }
      }, async (bound, request) => {
        const current = this.current;
        if (this.state !== "ready" || current?.generation !== bound) return { status: "failed" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Native pending-interrupts read timed out")), 35_000).unref(); });
          const result = await Promise.race([current.ipc.call("readBridgePendingInterrupts", request), deadline]);
          return this.current === current && this.state === "ready" ? result : { status: "failed" };
        } catch { return { status: "failed" }; } // A read is never replayed into a replacement generation.
        finally { clearTimeout(timer); }
      }), entryUi);
    this.fingerprints = projectFingerprints(this.loaded);
    this.generationFingerprints.set(generation, this.fingerprints);
    this.state = "ready";
    this.problem = null;
    this.failure = null;
    for (const listener of this.projectListeners) listener(this.loaded);
    if (reason !== undefined) {
      const ids = new Set([...before.keys(), ...this.fingerprints.keys()]);
      this.emit({
        kind: "studio.worker.reloaded", at: now(), reason, generation, pid: current.pid,
        fingerprints: Object.fromEntries(this.fingerprints), changedEntries: [...ids].filter((id) => before.get(id) !== this.fingerprints.get(id))
      });
    }
  }

  private async stopAfterStartup(current: Current): Promise<void> {
    const errors = await this.stopWorker(current, "close");
    // Retain default mode's stopped-after-spawn behavior. Observation cannot discard a late
    // store/terminal refusal merely because close started before the spawn returned.
    if (this.options.observation !== undefined) {
      if (errors.length > 0) throw new Error(errors.join("; "));
      if (this.observationFailure !== undefined) throw this.observationFailure;
    }
  }

  private exited(current: Current, code: number | null, signal: NodeJS.Signals | null): void {
    const why = current.expectedExit ?? "exit";
    current.ipc.close(new StudioWorkerExited(current.pid, code, signal, why));
    if (why !== "exit" || this.current !== current) return;
    this.current = undefined;
    this.emit({ kind: "studio.worker.exited", at: now(), generation: current.generation, pid: current.pid, code, signal, inFlight: this.attempts.size });
    if (current.observation !== undefined) {
      // A replacement worker never repairs a missing terminal join and never implies a server restart.
      this.observationFailure = new Error("Studio observation: unexpected worker exit");
      if (!this.stopped) this.fail("crashes", this.observationFailure.message, current.generation);
      return;
    }
    if (this.state === "stopped" || this.reloading !== undefined) return;
    this.crashes = [...this.crashes.filter((at) => Date.now() - at < CRASH_WINDOW_MS), Date.now()];
    // A worker that ran past the crash window was healthy: the next failure waits the first, short time again.
    if (Date.now() - Date.parse(current.startedAt) >= CRASH_WINDOW_MS) this.retries = 0;
    if (this.crashes.length >= CRASH_LIMIT) {
      this.fail("crashes", `the worker exited on its own ${CRASH_LIMIT} times within ${CRASH_WINDOW_MS / 1000} s${this.retriesItself ? "" : ", so it was not started again"}`,
        current.generation);
      return;
    }
    this.replaceWorker();
  }

  /** The worker is gone: start the next one now; requests wait for it. */
  private replaceWorker(): void {
    let release!: () => void;
    this.ready = new Promise<void>((resolve) => { release = resolve; });
    void this.startWorker("crash").finally(() => release());
  }

  /** Production serve, where nobody saves a file to start a worker again. */
  private get retriesItself(): boolean { return this.options.startupMode === "serve" && this.options.observation === undefined; }

  /** Starts a failed worker again after a wait, and returns that wait. */
  private retryLater(): number {
    const delay = Math.min((this.options.serveRetryMs ?? SERVE_RETRY_MS) * 2 ** this.retries, SERVE_RETRY_MAX_MS);
    this.retries += 1;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { if (this.state === "failed") this.replaceWorker(); }, delay).unref();
    return delay;
  }

  /** Runs an attempt in the current worker, once it is ready; refused if the entry changed since `generation`. */
  private async execute(generation: number, attempt: StudioRemoteAttempt): Promise<AgentWorkflowRunOutput> {
    await this.whenReady();
    const current = this.current!;
    if (current.generation !== generation && this.fingerprintAt(generation, attempt.entryId) !== this.fingerprints.get(attempt.entryId)) {
      throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(attempt.entryId)} changed while this run was starting; start it again.`, 409,
        { entryId: attempt.entryId });
    }
    return this.attempts.run(current.ipc, current.generation, attempt);
  }

  private fingerprintAt(generation: number, entryId: string): string | null | undefined {
    return this.generationFingerprints.get(generation)?.get(entryId);
  }

  private async whenReady(): Promise<void> {
    const deadline = new Promise<never>((_, reject) => setTimeout(() => reject(new StudioProtocolError("worker_unavailable",
      "Studio's worker did not become ready within a minute.", 503)), READY_WAIT_MS).unref());
    await Promise.race([this.ready, deadline]);
    if (this.state === "stopped") throw new StudioProtocolError("server_closing", "Studio is closing", 503);
    if (this.state === "failed" || this.current === undefined) throw new StudioProtocolError("worker_unavailable", this.unavailable(), 503);
  }

  /** No worker runs now, and why: the project could not be loaded, or workers kept exiting (`failure`). */
  private fail(failure: StudioWorkerFailure, reason: string, generation: number): void {
    if (this.options.observation !== undefined && this.stopped) return;
    const wait = this.retriesItself ? this.retryLater() / 1000 : undefined;
    const problem = `${this.secrets.redact(reason)}${wait === undefined ? "" : ` (the next start is after ${wait} s)`}`;
    this.state = "failed";
    this.problem = problem;
    this.failure = failure;
    this.emit({ kind: "studio.worker.failed", at: now(), generation, failure, problem });
  }

  /** Manifest/session masking history: every listener (the server's redactor) hears the whole set when it grows. */
  private learnSecrets(values: readonly string[], exactValues: readonly string[] = []): void {
    if (!this.secrets.add(values, exactValues)) return;
    const all = this.secrets.values();
    const exact = this.secrets.exactValues();
    for (const listener of this.secretListeners) {
      if (exact.length === 0) listener(all); else listener(all, exact);
    }
  }

  /** What a request waiting for a worker is told when none runs: the real reason, and what starts one again. */
  private unavailable(): string {
    if (this.retriesItself) {
      return `The server's worker ${this.failure === "crashes" ? "is not running" : "could not load the project"}: ${this.problem ?? "it is not running"}. Retry later, or see the server's log.`;
    }
    if (this.failure === "crashes") {
      const next = this.mode === "off" ? "Restart omega dev to start it again." : "Fix what made it exit and save; Studio starts it again on its own.";
      return `Studio's worker is not running: ${this.problem}. ${next}`;
    }
    const next = this.mode === "off" ? "Fix it and restart omega dev." : "Fix it and save; Studio reloads on its own.";
    return `Studio's worker could not load the project: ${this.problem ?? "it is not running"}. ${next}`;
  }

  /** Asks the worker to shut down (closing a module store), then makes sure it is gone. */
  private stopWorker(current: Current, why: "reload" | "close"): Promise<string[]> {
    const observation = current.observation;
    if (observation === undefined) return this.stopDefaultWorker(current, why);
    const existing = this.observationStops.get(current);
    if (existing !== undefined) return existing;
    // Memoize per Current even after completion: a startup suspended on a session update can
    // reach its stopped branch after close has already finished shutting down that same child.
    const pending = Promise.resolve().then(() => this.stopObservedWorker(current, why, observation));
    this.observationStops.set(current, pending); this.observationStopping.add(pending);
    void pending.then((errors) => {
      this.observationStopErrors.push(...errors); this.observationStopping.delete(pending);
    }, () => {
      this.observationFailure ??= new Error("Studio observation: teardown refused");
      observation.abort(this.observationFailure);
      if (this.current === current) this.current = undefined;
      this.observationStopping.delete(pending);
    });
    return pending;
  }

  private async stopDefaultWorker(current: Current, why: "reload" | "close"): Promise<string[]> {
    current.expectedExit = why;
    const gone = ended(current.child);
    const reply = await Promise.race([current.ipc.call("shutdown", {}).catch(() => ({ errors: [] as string[] })),
      // Bridge group escalation takes 3 s; allow its exit join before disconnecting the worker.
      new Promise<{ errors: string[] }>((resolve) => setTimeout(() => resolve({ errors: [] }), 5_000).unref())]);
    // Disconnecting ends the worker (it exits when its parent channel closes); a worker that hangs is killed.
    if (current.child.connected) current.child.disconnect();
    const killed = setTimeout(() => current.child.kill("SIGKILL"), SHUTDOWN_MS);
    await gone;
    clearTimeout(killed);
    if (this.current === current) this.current = undefined;
    return [...reply.errors];
  }

  /** Observation-only shutdown: do not swallow IPC errors, missing END/ACK/return, or abnormal exit. */
  private async stopObservedWorker(current: Current, why: "reload" | "close", observation: StudioObservationSession): Promise<string[]> {
    current.expectedExit = why;
    const gone = ended(current.child);
    const errors: string[] = [];
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Studio observation: shutdown timeout")), 10_000);
    });
    try {
      const reply = await Promise.race([current.ipc.call("shutdown", {}), observation.failed, deadline]);
      errors.push(...reply.errors);
      await Promise.race([observation.closed, observation.failed, deadline]);
      if (!observation.complete) throw new Error("Studio observation: incomplete terminal transport");
    } catch {
      this.observationFailure = new Error("Studio observation: terminal closure refused");
      errors.push(this.observationFailure.message); observation.abort(this.observationFailure);
    } finally { clearTimeout(timeout); }
    if (current.child.connected) current.child.disconnect();
    const killed = setTimeout(() => current.child.kill("SIGKILL"), SHUTDOWN_MS);
    const exit = await gone; clearTimeout(killed);
    if (exit.code !== 0 || exit.signal !== null || !observation.complete) {
      this.observationFailure = new Error("Studio observation: owned worker did not exit cleanly");
      observation.abort(this.observationFailure); errors.push(this.observationFailure.message);
    }
    if (errors.length > 0 && this.observationFailure === undefined) this.observationFailure = new Error("Studio observation: worker shutdown errors");
    if (this.current === current) this.current = undefined;
    return errors;
  }

  private emit(event: StudioDevEvent): void {
    const record = { id: ++this.eventId, event };
    this.recent.push(record);
    if (this.recent.length > RECENT_EVENTS) this.recent.shift();
    for (const listener of this.eventListeners) listener(record);
  }
}

/**
 * The worker ended: on `close` (every message it sent before it ended has been handled by then), or shortly
 * after `exit` when no `close` comes (Node emits none after the parent itself disconnected the channel).
 */
function ended(child: ChildProcess): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (code: number | null, signal: NodeJS.Signals | null) => { if (!settled) { settled = true; resolve({ code, signal }); } };
    child.once("close", done);
    child.once("exit", (code, signal) => { setTimeout(() => done(code, signal), 250); });
    if (child.exitCode !== null || child.signalCode !== null) setTimeout(() => done(child.exitCode, child.signalCode), 250);
  });
}

function listen<T>(set: Set<T>, listener: T): () => void {
  set.add(listener);
  return () => { set.delete(listener); };
}

/** `base` with session values applied (null: removed), as workerEnv builds it; never mutates `base`. */
function withSessionEnv(base: NodeJS.ProcessEnv, session: ReadonlyMap<string, string | null>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [name, value] of session) { if (value === null) delete env[name]; else env[name] = value; }
  return env;
}

const now = () => new Date().toISOString();

/** What the worker really loads TypeScript with: B2's launch plan (ledger L06) runs a tsx project on Node's own type
 * stripping, so a project's tsx choice is reported as the native loader the worker uses, not as "tsx". */
function effectiveTypeScriptLoader(choice: StudioTypeScriptChoice): StudioTypeScriptChoice["loader"] {
  try { return studioTypeScriptPlan(choice, "fork").loader; } catch { return choice.loader; }
}
