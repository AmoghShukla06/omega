// The worker runtime continuation (ledger L05): the former worker-main body, loaded by the builtins-only bootstrap
// (worker-main.ts) through its broker. IPC loop and dispatch only. It loads the project the parent names, runs
// attempts, answers store calls for a `--workflow` module's own store, and exits when the parent asks it to or
// goes away. User code runs only here, never in the parent. Nothing runs at module evaluation: startWorkerRuntime
// first opens the one-shot bootstrap seam with the handoff (a forged handoff refuses before any callback), then
// assembles the lifecycle, protected imports and the actual-send gate from that capability alone.

import inspector from "node:inspector";
import { steerRun } from "@omega/core";
import { debuglog } from "node:util";
import type { StudioTypeScriptLoader } from "@omega/studio-protocol";
import type { BridgeStoreApp as BridgeStoreOpApp, BridgeThreadCopyApp, BridgeThreadHistoryApp, BridgeThreadSeedApp, BridgeThreadSubgraphsApp, BridgePendingInterruptsApp } from "@omega/studio-adapter-bridge";
import { withBridgeConfigurable } from "@omega/studio-adapter-bridge/ambient-configurable";
import type { BridgeStoreApp } from "../memory/bridge-store.js";
import { hardenOmegaEntryPoint, registerWorkerCore } from "./core-origin.js";
import { StudioSecretValues } from "../http/redaction.js";
import type { LoadedWorkerProject } from "./entries.js";
import { studioTryModel } from "../call-try/try-model.js";
import { controlStudioSociety } from "../society/watch.js";
import { listRuntimeMemory, MEMORY_UNAVAILABLE } from "../runs/memory-list.js";
import { fixtureMemoryWriter } from "../runs/memory-write.js";
import { abortWorkerAttempt, executeWorkerAttempt } from "./exec.js";
import { StudioIpc, type StudioIpcChannel, type StudioWorkerLoadStartup, type StudioWorkerStartup } from "./ipc.js";
import type {
  StudioParentCalls, StudioParentNotices, StudioWorkerCalls, StudioWorkerNotices, StudioWorkerStoreCall, StudioWorkerTarget
} from "./messages.js";
import { applyWorkerEnvValues } from "./worker-env.js";
import { studioRecordDigest } from "./remote-store.js";
import { importProjectDependencyWithAuthority } from "../module-scope.js";
import { withProjectCoreEntries } from "./project-core-entry-scope.js";
import { isBoundaryFailure } from "../boundary/contracts.js";
import type { BootstrapCapability, BootstrapHandoff, BoundaryTicket, CloseTicket, State, StopCause, WorkerLifecycle } from "../boundary/contracts.js";
import { createGuardedChannel, type GuardedChannel } from "../boundary/guarded-channel.js";
import { createLifecycle } from "../boundary/lifecycle.js";
import { openBootstrapSeam } from "../boundary/private-runtime-bridge.js";
import { createProtectedImports } from "../boundary/protected-imports.js";
import { allowBridgesAfterErase, stopBridgesForErase, stopProtectedProjectBridges } from "../boundary/protected-project-loader.js";
import { createProtectedWorkerEntries } from "./protected-entries.js";
import { installWorkerToolJournal } from "./tool-journal.js";
import { installQuietSqliteWarning } from "./quiet-sqlite-warning.js";

const LOAD_REQUEST: string = "load-1";
const LOADING_STATES: readonly State[] = Object.freeze(["PROJECT_LOADING"] as const);
const LOADED_STATES: readonly State[] = Object.freeze(["PROJECT_LOADING", "PROJECT_READY"] as const);

/** Called once by the bootstrap with its handoff. Refuses (NO_WORKER_AUTHORITY) before any callback without it. */
export async function startWorkerRuntime(handoff: BootstrapHandoff): Promise<void> {
  // First: the run store loads node:sqlite in this process, and serve and dev copy its stderr to the terminal.
  installQuietSqliteWarning();
  const capability: BootstrapCapability = openBootstrapSeam(handoff);
  const lifecycle: WorkerLifecycle = createLifecycle(capability);
  createProtectedImports(capability);

  // Only spawn.ts's explicit API option adds this argv marker AND fd4. No environment switch. The bootstrap
  // already removed its own argv element, so the observation arguments are exactly argv[2..3] again.
  // Observation: START must be independently joined, persisted and returned before any load handler or ready.
  const observed: boolean = process.argv[2] === "--studio-observation-fd4";
  lifecycle.startPending(observed);
  const observation = observed ? await (await import("./observation-carrier.js")).startWorkerObservation(process.argv.slice(2)) : undefined;
  if (observation !== undefined) void observation.failed.catch(() => process.exit(1));
  lifecycle.startReturned();

  // Freeze the built-in prototypes before the parent names a project (P-POLL ruling 51), as `omega serve` does before it
  // loads one: the project's modules load after this. OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, with a warning.
  hardenOmegaEntryPoint({ entry: "omega-studio-worker" });

  // Every frame leaves through the actual-send gate, never through `process.send` directly.
  const channel: GuardedChannel = createGuardedChannel(capability, process as StudioIpcChannel);
  const ipc = new StudioIpc<StudioWorkerCalls, StudioParentCalls, StudioWorkerNotices, StudioParentNotices>(channel);
  let loaded: LoadedWorkerProject | undefined;
  // This worker's redaction set, not a snapshot of arbitrary shell variables. Keep manifest values even
  // when the shell shadows them, and session values even after a key is replaced or forgotten. Register
  // before entry import; sharing this source with a separately installed core is core's W-C14 contract.
  const secrets = new StudioSecretValues();
  const workerRegistration = registerWorkerCore(() => secrets.values());
  // `omega serve` names its run store here: the project's runtimes and runners journal tool calls into it unless they
  // set their own. Before any entry import, so a runtime built at module load sees the default.
  installWorkerToolJournal();
  process.once("exit", (code: number) => {
    workerRegistration.stop();
    lifecycle.confirmExit(code === 0);
  });

  function close(cause: StopCause): CloseTicket {
    const ticket: CloseTicket = lifecycle.beginClose(cause);
    channel.publication.rejectPending(cause);
    return ticket;
  }

  // The parent gone (or done with this worker): nothing here may outlive it.
  process.on("disconnect", () => {
    close("disconnect");
    if (observation !== undefined && !observation.complete) {
      observation.abort(new Error("Studio observation: parent disconnected before terminal closure")); process.exit(1);
    }
    process.exit(0);
  });

  ipc.handle("load", async (request) => {
    // The synchronous reservation is the load linearization point: a second load refuses before any await.
    const ticket: BoundaryTicket = lifecycle.reserveLoad(LOAD_REQUEST);
    try {
      const target: StudioWorkerTarget = request.target;
      const typescript: StudioTypeScriptLoader = request.typescript;
      // Only the spawning parent knows the pre-preload fork inputs. Missing evidence is not inferred
      // from this process's current environment/argv; the bridge fails closed if it needs an import.
      const startup: StudioWorkerStartup | undefined = (request as typeof request & StudioWorkerLoadStartup).startup;
      // Parent-computed project root from the bootstrap packet; synchronous, all-or-nothing.
      lifecycle.activate(ticket, handoff.packet);
      lifecycle.beginProjectLoad(ticket);
      // The parent learns every env value (and acknowledges it) before any entry code runs: code that prints one and
      // exits while loading leaves a message the parent can still redact.
      const project: LoadedWorkerProject = await lifecycle.afterAwait(ticket, LOADED_STATES, withProjectCoreEntries(target, async (entries) => {
        const protectedEntries = createProtectedWorkerEntries(capability, async (values: readonly string[], exactValues?: readonly string[]): Promise<void> => {
          secrets.add(values, exactValues);
          await lifecycle.afterAwait(ticket, LOADING_STATES, ipc.call("secrets", { values, ...(exactValues === undefined ? {} : { exactValues }) }));
          // The parent replays history during the awaited handshake above. Share the LIVE source,
          // never copy history into process.env, and finish every registration before any entry import.
          const registered = new Set<Readonly<Record<string, unknown>>>();
          // Native B reuses precisely this verified, already-registered namespace. In embedded mode
          // the inlined core is unreachable by project imports, so there is no namespace to seed:
          // every admitted A is still registered once and every B is refused before A imports.
          if (workerRegistration.core.origin.mode === "native-esm" && workerRegistration.core.namespace !== undefined) {
            registered.add(workerRegistration.core.namespace);
          }
          // registerWorkerCore already registered one copy, even when the bundle has no namespace.
          let registeredCopies = 1;
          let incomplete = false;
          for (const entry of entries) {
            const status = { skippedProjectCore: false };
            const cores = await lifecycle.afterAwait(ticket, LOADING_STATES,
              importProjectDependencyWithAuthority(capability, entry, startup, workerRegistration.core, status));
            // No project copy needs no upgrade: the worker's own copy is already registered.
            if (status.skippedProjectCore) incomplete = true;
            for (const core of cores) {
              if (registered.has(core)) continue;
              const register: unknown = lifecycle.dispatch(ticket, (): unknown => core["registerKnownSecretValuesSource"]);
              if (typeof register !== "function") { incomplete = true; continue; }
              try { lifecycle.dispatch(ticket, (): unknown => (register as (source: () => readonly string[]) => unknown)(() => secrets.values())); }
              catch (error: unknown) {
                // Revocation and boundary refusals dominate; anything else keeps the base diagnostic.
                lifecycle.assertLive(ticket, LOADING_STATES);
                if (isBoundaryFailure(error)) throw error;
                throw new Error("Studio could not register project-core masking.");
              }
              registered.add(core);
              registeredCopies++;
            }
          }
          if (incomplete) process.stderr.write("Studio: project-core masking unavailable for an entry (core missing or too old). Upgrade the project's core.\n");
          // Two copies have two registries. Do not imply coverage for copies no admitted entry resolves. This note asks
          // nothing of the user (an omega init project run by the CLI has two copies), so omega dev's output leaves it
          // out; NODE_DEBUG=omega-studio prints it.
          if (registeredCopies > 1) debuglog("omega-studio")("Studio: project-core masking covers only core copies resolved by project entries; other copies are not registered.");
        }, secrets);
        return protectedEntries.loadWorkerProject(ticket, target, typescript);
      }));
      // The private loader commits as its last synchronous step; commit here only if it did not (never twice).
      if (lifecycle.view().state !== "PROJECT_READY") lifecycle.commitLoaded(ticket, project);
      loaded = project;
      channel.publication.beforeSuccess(LOAD_REQUEST, ticket);
      return project.description;
    } catch (error: unknown) {
      lifecycle.failLoad(ticket);
      throw error;
    }
  });

  ipc.handle("run", (request) => {
    lifecycle.assertServing();
    if (loaded === undefined) throw new Error("The worker has not loaded its project yet");
    const bridgeConfigurable = Object.hasOwn(request, "bridgeConfigurable") ? request.bridgeConfigurable : undefined;
    const attempt = () => executeWorkerAttempt({
      fixtures: loaded!.fixtures, sendEvent: (message) => ipc.call("event", message), askTool: (message) => ipc.call("toolApproval", message), fence: (message) => ipc.call("attemptFence", message),
      childStore: (call) => ipc.call("childStore", call), askedRun: (call) => ipc.call("askedRun", call)
    }, request);
    return bridgeConfigurable === undefined ? attempt() : withBridgeConfigurable(bridgeConfigurable, attempt);
  });

  ipc.handle("forgetBridgeThread", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return false;
    const app = loaded.fixtures.get(request.entryId)?.app as unknown as BridgeThreadCopyApp | undefined;
    return app?.forgetBridgeThread?.(request.threadId) ?? false;
  });

  ipc.handle("bridgeLifecycle", async (request) => {
    lifecycle.assertServing();
    if (request.action === "allow") { allowBridgesAfterErase(); return { stopped: 0 }; }
    return { stopped: await stopBridgesForErase() };
  });

  ipc.handle("copyBridgeThread", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as unknown as BridgeThreadCopyApp | undefined;
    return app?.copyBridgeThread?.(request.sourceThreadId, request.targetThreadId) ?? { status: "unsupported" };
  });

  ipc.handle("forkBridgeThread", (request) => {
    lifecycle.assertServing();
    // Bounded: the id crosses a process boundary into a URL-free JSON body, but only a printable, short, single-line string is forwarded.
    if (typeof request.checkpointId !== "string" || !/^[\x20-\x7e]{1,200}$/.test(request.checkpointId)) return { status: "invalid" };
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as unknown as BridgeThreadCopyApp | undefined;
    return app?.forkBridgeThread?.(request.sourceThreadId, request.targetThreadId, request.checkpointId) ?? { status: "unsupported" };
  });

  ipc.handle("readBridgeHistory", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as (BridgeThreadHistoryApp | undefined);
    if (request.snapshot !== undefined) return app?.readBridgeThreadStates?.(request.threadId, request.limit, request.snapshot) ?? { status: "unsupported" };
    return app?.readBridgeHistory?.(request.threadId, request.limit, request.checkpointNs) ?? { status: "unsupported" };
  });

  ipc.handle("readBridgeSubgraphs", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as (BridgeThreadSubgraphsApp | undefined);
    return app?.readBridgeSubgraphs?.(request.threadId, request.checkpointId, request.depth) ?? { status: "unsupported" };
  });

  ipc.handle("readBridgeSubgraphCheckpoints", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as (BridgeThreadHistoryApp | undefined);
    return app?.readBridgeSubgraphCheckpoints?.(request.threadId, request.rootCheckpointId) ?? { status: "unsupported" };
  });

  ipc.handle("readBridgePendingInterrupts", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as (BridgePendingInterruptsApp | undefined);
    return app?.readBridgePendingInterrupts?.(request.threadId) ?? { status: "unsupported" };
  });

  ipc.handle("readBridgeStore", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as (BridgeStoreApp | undefined);
    return app?.readBridgeStore?.(request.read) ?? { status: "unsupported" };
  });

  ipc.handle("seedBridgeThread", (request) => {
    lifecycle.assertServing();
    if (!loaded?.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as (BridgeThreadSeedApp | undefined);
    return app?.seedBridgeThread?.(request.threadId, request.supersteps) ?? { status: "unsupported" };
  });

  ipc.handle("bridgeStore", (request) => {
    lifecycle.assertServing();
    if (loaded === undefined) return { status: "timeout" };
    if (!loaded.description.entries.some(entry => entry.id === request.entryId && entry.kind === "bridge")) return { status: "unsupported" };
    const app = loaded.fixtures.get(request.entryId)?.app as (BridgeStoreOpApp | undefined);
    return app?.bridgeStore?.(request.request) ?? { status: "unsupported" };
  });

  ipc.handle("listMemory", (request) => {
    lifecycle.assertServing();
    const entry = loaded?.description.entries.find((entry) => entry.id === request.entryId);
    if (entry === undefined || entry.kind === "omega-agent" || entry.kind === "bridge") return MEMORY_UNAVAILABLE;
    const fixture = loaded?.fixtures.get(request.entryId);
    const mutation = Object.hasOwn(request, "mutation") ? request.mutation : undefined;
    if (mutation !== undefined) return fixture === undefined ? MEMORY_UNAVAILABLE : fixtureMemoryWriter(fixture, request.identity)?.(mutation) ?? MEMORY_UNAVAILABLE;
    const search = Object.hasOwn(request, "search") ? request.search : undefined;
    return listRuntimeMemory(fixture, request.identity, search);
  });

  ipc.onNotice("abort", abortWorkerAttempt);

  // Try this call: one model call with the entry's providers and this worker's environment (its session keys). No tool runs.
  ipc.handle("tryCall", (request) => {
    lifecycle.assertServing();
    if (loaded === undefined) throw new Error("The worker has not loaded its project yet");
    return studioTryModel(loaded.fixtures.get(request.entryId), request);
  });

  ipc.handle("store", (call) => {
    lifecycle.assertServing();
    return storeCall(call);
  });

  // Acknowledged inside the manifest handshake, before loadWorkerProject releases the first import.
  // Historical values belong only to the registry: they must never revive forgotten environment keys.
  ipc.handle("maskingHistory", ({ values, exactValues }) => {
    lifecycle.assertOpen();
    secrets.add(values, exactValues);
    return null;
  });

  // A model key given this session (or forgotten): runs read it from this environment, as from the shell's.
  ipc.handle("env", ({ values, sessionKeys }) => {
    lifecycle.assertOpen();
    // Retain each applied value, not null deletions. Register before making a new value available to code.
    secrets.add(Object.values(values).filter((value): value is string => value !== null));
    applyWorkerEnvValues(values, process.env, sessionKeys === true);
    return null;
  });

  // A steer for a run executing here: answered when the run folds it in or settles; core keeps the queue.
  ipc.handle("steer", ({ runId, message, from }) => {
    lifecycle.assertServing();
    return steerRun(runId, from === undefined ? { message } : { message, from });
  });

  ipc.handle("societyControl", (request) => {
    lifecycle.assertServing();
    return controlStudioSociety(request);
  });

  ipc.handle("shutdown", async () => {
    // Terminal first, synchronously: the broker denies further loads and every pending continuation is revoked.
    const closing: CloseTicket = close("shutdown");
    const errors: string[] = [];
    const store = loaded?.store;
    if (store?.close !== undefined) {
      try { await store.close(); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    }
    await lifecycle.drain(closing);
    await stopProtectedProjectBridges(capability, closing);
    if (observation !== undefined) await observation.finish();
    // The host waits for this reply before disconnecting. Observation mode additionally awaits END,
    // ACK, matching observation-return and duplex closure; it never treats missing proof as a clean stop.
    // Keep masking until the existing process exit cleanup, including scheduled entry callbacks.
    channel.publication.beforeShutdownAck(closing);
    return { errors };
  });

  async function storeCall(call: StudioWorkerStoreCall) {
    const store = loaded?.store;
    if (store === undefined) throw new Error("This worker's module has no `store` export");
    if (call.method === "save") return store.save(call.record!);
    if (call.method === "get") return (await store.get(call.id!)) ?? null;
    if (call.method === "list") return store.list(Object.hasOwn(call, "status") ? call.status : undefined);
    if (typeof store.saveIf !== "function") throw new Error("The module's store has no saveIf");
    const saved = await store.saveIf(call.id!, (current) => studioRecordDigest(current) === call.expected ? call.record : undefined);
    return saved ?? null;
  }

  lifecycle.publishReady();
  ipc.notify("ready", { pid: process.pid, node: process.version, inspector: inspector.url() ?? null });
}
