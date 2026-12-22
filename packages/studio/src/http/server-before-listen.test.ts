import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { WorkflowRunStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioDevStore } from "../store/dev-store.js";
import type { StudioProject } from "../project/types.js";
import type { StudioDevControl } from "../worker/dev-control.js";
import { StudioOriginPolicy } from "../auth/origins.js";

const m = vi.hoisted(() => ({
  create: vi.fn(), openStore: vi.fn(), openControls: vi.fn(), controlsClose: vi.fn(), controlsStopBackground: vi.fn(async () => undefined), storeClose: vi.fn(),
  retentionStop: vi.fn(), stopKeys: vi.fn(), stopProject: vi.fn(), stopSecrets: vi.fn(), stopRuns: vi.fn(),
  unregister: vi.fn(), stopToken: vi.fn(), registerToken: vi.fn(), abort: vi.fn(), drain: vi.fn(),
  sweep: vi.fn(), flush: vi.fn(), recover: vi.fn(async (): Promise<string[]> => []), events: [] as string[], first: { applied: false }, policies: [] as StudioOriginPolicy[]
}));
vi.mock("node:http", () => ({ createServer: m.create }));
vi.mock("@omega/core", async (original) => ({
  ...await original<typeof import("@omega/core")>(), registerKnownSecretValuesSource: m.registerToken
}));
vi.mock("../auth/request-gate.js", async (original) => {
  const actual = await original<typeof import("../auth/request-gate.js")>();
  return { ...actual, StudioRequestGate: class extends actual.StudioRequestGate {
    constructor(options: ConstructorParameters<typeof actual.StudioRequestGate>[0]) {
      super(options); m.policies.push(options.origins);
    }
  } };
});
vi.mock("../active-runs.js", () => ({ StudioRunRegistry: class { abort = m.abort; drain = m.drain; } }));
vi.mock("../calls/local-trace.js", () => ({ StudioLocalTrace: { forStore: () => ({ sweep: m.sweep, flush: m.flush }) } }));
vi.mock("../prices/price-book.js", () => ({ StudioPriceBook: { forStore: () => ({}) } }));
vi.mock("../keys/session-keys.js", () => ({ StudioSessionKeys: class { onSecretValues() { return m.stopKeys; } } }));
vi.mock("../interrupts/controls.js", () => ({ openStudioControls: m.openControls }));
vi.mock("../runs/interrupted-recovery.js", () => ({ registerLiveStudioServer: () => m.unregister, recoverInterruptedRuns: () => m.recover() }));
vi.mock("../runs/schedule.js", () => ({ cancelOrphanedQueuedRuns: () => undefined, adoptOrphanedQueuedRuns: () => [], configureStudioScheduler: () => undefined,
  assertOrphanSweepInterval: () => undefined, scheduleOrphanedQueueSweep: () => async () => undefined }));
vi.mock("../store/dev-store.js", () => ({ StudioDevStore: { open: m.openStore } }));
vi.mock("../store/retention.js", () => ({ assertStudioRetentionInterval: () => undefined, scheduleStudioRetention: () => ({ first: m.first, stop: m.retentionStop }) }));
vi.mock("../routes/index.js", () => ({ STUDIO_ROUTES: [] }));
vi.mock("../receipts/write-receipts.js", () => ({ withStudioWriteReceipts: (routes: unknown) => routes }));
vi.mock("../deployment-stop-effects.js", () => ({ bindStudioDeploymentStop: () => undefined, closeStudioStopReconciler: async () => undefined }));
import { startStudioServer, type StudioServerOptions } from "./server.js";

const project: StudioProject = { name: "synthetic", root: "/synthetic-project", source: "manifest", entries: [], secretValues: [] };
const token = "a".repeat(43); // Synthetic fixture only; never a project key.
let transport: ReturnType<typeof fakeServer>;
let store: StudioDevStore;
// The deployment-stop controller the mocked controls carry (emergency stop S1a); closing it is part of shutdown.
const stopStub = { fenceWrites: async () => undefined, close: async () => undefined, withAdmission: <T>(run: () => Promise<T>) => run() };
function fakeServer() {
  const server = new EventEmitter();
  return Object.assign(server, {
    listen: vi.fn((_port: number, _host: string) => { m.events.push("listen"); server.emit("listening"); return server; }),
    address: vi.fn(() => ({ address: "127.0.0.1", family: "IPv4", port: 43123 })),
    close: vi.fn((callback: () => void) => { callback(); }), closeAllConnections: vi.fn(), closeIdleConnections: vi.fn()
  });
}
function options(): StudioServerOptions {
  return { project, devStore: store, host: "127.0.0.1", port: 43123, token, contentLane: "off" };
}
beforeEach(() => {
  vi.resetAllMocks(); m.recover.mockResolvedValue([]); m.events.length = 0; m.policies.length = 0;
  transport = fakeServer(); m.create.mockReturnValue(transport);
  store = { location: ":memory:", runs: {}, index: { get: () => undefined }, runStore: { index: { get: async () => undefined }, events: {} }, close: m.storeClose } as unknown as StudioDevStore;
  m.openStore.mockResolvedValue(store); m.openControls.mockResolvedValue({ close: m.controlsClose, stopBackgroundWork: m.controlsStopBackground, deploymentStop: stopStub });
  m.registerToken.mockReturnValue(m.stopToken); m.drain.mockResolvedValue(undefined); m.flush.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("Studio synchronous before-listen boundary", () => {
  it("server-before-listen-only-two-source-insertions", () => {
    const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    const field = "  readonly beforeListen?: () => void;\n", call = "options.beforeListen?.(); ";
    expect(source.split(field)).toHaveLength(2); expect(source.split(call)).toHaveLength(2);
    const absentBytes = source.replace(field, "").replace(call, "");
    // Exact server.ts blob digest (re-pinned for the reserved serve idempotency-key prefix admission): the deploy integrations (560ba9e3, 5563e697), the webhook revision message (4c7b95fb),
    // run memory (the memory chain), the optional caller-owned origin policy input (dev --tunnel) and the deployment stop
    // admission lease (emergency stop S1a), the managed revision runtime's pendingRunCount (row 41 slice 5), and the live
    // served-stream secret source (row 28). Computed by removing exactly the field line and the call above from server.ts
    // and hashing the rest; omitting row 28's `secrets` state field reproduces the previous c438bdb5 pin. Row 41 R09 adds the
    // independent periodic orphan queued-run sweep (orphanSweepIntervalMs, stopSweep on close); the previous pin was 73feb34e.
    // Plus the deletion-outbox preflight (after the serve key admission) that exempts only deletion, verify and the
    // emergency stop; every other write, run controls included, is refused before any effect during an audit outage.
    // The previous pin was 4f5cbf89.
    // Re-pinned for the A7 slice a0 run store seam (awaited recovery and runStore reads); the previous pin was 9efb10ab.
    // Re-pinned for A7 slice a0.1: a startup recovery that rejects closes what startup opened; the previous pin was e4a26ae1.
    // Re-pinned for the A7 serving replica lease (startReplicaLease, replicaLeaseMs, the incarnation on executions); the previous pin was 32f1c990.
    // Re-pinned for the replica lease that survives a transient renew failure (the live incarnation on executions, onReplicaLeaseLost) and a close that releases it in a finally; the previous pin was 8922d6d2.
    // Re-pinned for omega dev's cron and keyed store mounts (StudioServerOptions.beforeRoutes); the previous pin was d34f0253.
    // Re-pinned for the in-memory waitingRunCount and trackedRunCount handle getters that `GET /health` reads with no
    // run-store read; the previous pin was aebad538.
    // Re-pinned (from a9c30bfc) for comment-only wording in server.ts; a9c30bfc covered revision overlap on by default and the
    // deployment data-erase route.
    // Plus the handle's threadCommandRuns (the runs a thread run command could resume, for a front's authorization), and the optional
    // configurableHeaders input (langgraph.json http.configurable_headers) carried into the server state.
    // Re-pinned (from 7011411e) for the run store URL orphan sweep: on a run store URL the sweep reads and cancels the
    // queued rows in Postgres.
    // Re-pinned for the run store URL's shared mask set (a URL server starts its run masking before it listens, and every answer
    // waits for a fresh mask reload, and a route on a run, interrupt or thread read checks its mask scope); the previous pin was 4af21caa.
    // Plus the optional `trustedRunBodyBytes` option (omega serve's larger run-create limit for its own channel clients): its field, its own-field
    // validation and its state field. The previous pin was 1a7e17a6.
    // Plus the launchEnvironment state field (the environment the data erase hands the bridge erase), read from the one launch snapshot
    // accessor (boundary/host-launch-environment.ts, captureHostLaunchEnvironment), and the session key give that admits AGENTCC_API_KEY;
    // and the share links gate (a switched-off share route answers 404 share_disabled); the previous pin was 4b233db9.
    // Also the served daemon's answer byte limit (outputTruncationBytes) from this line.
    // Plus the optional `serveTokenSource` option (the token file or variable omega serve reads, which the served page names on its key card):
    // its field, its own-field validation and its state field; the previous pin was 22f3566e.
    // Plus the optional `projectMemory` option (omega serve --memory-store): its field and its own-field state copy. The previous pin was bed1c9e9.
    // Plus the orphan sweep join on shutdown, and the shared stop reconcile join beside it.
    // Plus a shared close promise published before teardown callbacks.
    // Plus the replica lease release budget on shutdown.
    // Plus the control write fence and timer join at shutdown entry.
    // Plus the shutdown join for a failed listen or missing TCP address.
    // Plus the optional `privateAskPrincipal` option (ask handle principals from the serve front only) and the asked run store and ask handle fields of each entry's execution context.
    // Plus the optional `scriptApprovals` option (chat script approvals, crossUserApprove default off): its field and its own-field state copy. The previous pin was 2b1ddb65.
    // Plus the optional telemetry option (OSS product analytics): its field, the controller built before the server state, the
    // handleRequest telemetry parameter and its route dispatch, the server started and stopped hooks, and the routes import.
    // Plus bounded HTTP headersTimeout/requestTimeout/connectionsCheckingInterval defaults (and optional headersTimeoutMs/requestTimeoutMs) on createServer. The previous pin was 28ead551.
    // Re-pinned for comment-only wording in server.ts (an internal reference dropped from the projectMemory doc comment); the previous pin was ef59ddef.
    // Plus the optional `societyApprovers` option (who may control a society; omitted: `local` under omega dev, none otherwise): its field and its state field. The previous pin was 371dbf68.
    expect(createHash("sha256").update(absentBytes).digest("hex")).toBe("028eeccf2ab8a6c4f9714807dc8c1fb0c0f76f45b14099eff73e2c8c6b73775b");
  });

  it("server-before-listen-absent-preserves-listen-and-handle", async () => {
    const base = options(); expect(Object.hasOwn(base, "beforeListen")).toBe(false);
    const absent = await startStudioServer(base);
    expect(transport.listen.mock.calls).toEqual([[43123, "127.0.0.1"]]);
    expect(absent.server).toBe(transport as unknown as Server); expect(absent.project).toBe(project);
    expect(absent).toMatchObject({ host: "127.0.0.1", port: 43123, url: "http://127.0.0.1:43123", token,
      pageUrl: `http://127.0.0.1:43123/#t=${token}`, recoveredRunIds: [], retention: m.first });
    const snapshot = { ...absent, server: undefined, close: undefined, threadCommandRuns: undefined };
    const keys = Reflect.ownKeys(absent); const close = absent.close(); expect(absent.close()).toBe(close); await close;
    expect(m.controlsClose).toHaveBeenCalledOnce(); expect(m.storeClose).not.toHaveBeenCalled();
    // Same exact transport object and listen tuple for an inert opt-in guard; no wrapper handle.
    transport.listen.mockClear(); m.events.length = 0;
    const guard = vi.fn(() => { m.events.push("guard"); });
    const guardedOptions = { ...base, beforeListen: guard };
    const guarded = await startStudioServer(guardedOptions);
    expect(guard).toHaveBeenCalledOnce(); expect(m.events).toEqual(["guard", "listen"]);
    expect(transport.listen.mock.calls).toEqual([[43123, "127.0.0.1"]]);
    expect(guarded.server).toBe(absent.server); expect(Reflect.ownKeys(guarded)).toEqual(keys);
    expect({ ...guarded, server: undefined, close: undefined, threadCommandRuns: undefined }).toStrictEqual(snapshot);
    await guarded.close();
  });

  it("uses the caller-owned policy in the request gate without extending the server handle", async () => {
    const publicUrl = "https://wire-test.trycloudflare.com";
    const policy = new StudioOriginPolicy(["https://existing.example"], ["https://frame.example"]);
    const server = await startStudioServer({ ...options(), originPolicy: policy });
    expect(m.policies).toHaveLength(1);
    expect(m.policies[0]).toBe(policy);
    expect(policy.allows(publicUrl)).toBeUndefined();
    policy.allowRuntime(publicUrl);
    expect(m.policies[0]!.allows(publicUrl)).toBe(publicUrl);
    expect(m.policies[0]!.allows("https://existing.example")).toBe("https://existing.example");
    expect(m.policies[0]!.allows("https://other.trycloudflare.com")).toBeUndefined();
    expect(m.policies[0]!.embeds(publicUrl)).toBeUndefined();
    expect(server.embedOrigins).toEqual(["https://frame.example"]);
    expect(Object.hasOwn(server, "allowRuntimeOrigin")).toBe(false);
    expect(Object.hasOwn(Object.getOwnPropertyDescriptor(server, "allowedOrigins")!, "value")).toBe(true);
    await server.close();
  });

  it("ignores an inherited policy and preserves configured origins when the policy option is absent", async () => {
    const inherited = new StudioOriginPolicy(["https://unrequested.example"]);
    const input = Object.assign(Object.create({ originPolicy: inherited }), options(), { allowOrigins: ["https://configured.example"] }) as StudioServerOptions;
    const server = await startStudioServer(input);
    expect(m.policies[0]).not.toBe(inherited);
    expect(m.policies[0]!.allows("https://unrequested.example")).toBeUndefined();
    expect(m.policies[0]!.allows("https://configured.example")).toBe("https://configured.example");
    await server.close();
  });

  it("a close whose trace flush rejects still releases the replica lease", async () => {
    const leases = { register: vi.fn(async (_identity: unknown, _milliseconds: number) => 1), renew: vi.fn(async () => 2), isLive: vi.fn(async () => true),
      expire: vi.fn(async (_identity: unknown, _sequence: number) => 2) };
    const leased = { ...store, runStore: { index: { get: async () => undefined, leases }, events: {} } } as unknown as StudioDevStore;
    const server = await startStudioServer({ ...options(), devStore: leased });
    expect(leases.register).toHaveBeenCalledOnce();
    const failure = new Error("TRACE_FLUSH_REFUSED");
    m.flush.mockRejectedValueOnce(failure);
    await expect(server.close()).rejects.toBe(failure);
    expect(m.unregister).toHaveBeenCalledOnce();
    expect(leases.expire).toHaveBeenCalledOnce();
    expect(leases.expire.mock.calls[0]![0]).toBe(leases.register.mock.calls[0]![0]);
  });

  it("A7-a0.1 a startup recovery that rejects closes what startup opened and never listens", async () => {
    for (const owned of [false, true]) {
      vi.clearAllMocks();
      const failure = new Error("RECOVERY_REFUSED");
      m.recover.mockRejectedValueOnce(failure);
      const input = { project, host: "127.0.0.1", port: 43123, token, ...(owned ? { store: {} as WorkflowRunStore } : { devStore: store }) };
      await expect(startStudioServer(input)).rejects.toBe(failure);
      expect(transport.listen).not.toHaveBeenCalled();
      expect(m.unregister).toHaveBeenCalledTimes(1);
      expect(m.controlsClose).toHaveBeenCalledTimes(1);
      expect(m.storeClose).toHaveBeenCalledTimes(owned ? 1 : 0);
    }
  });

  it("server-before-listen-suspended-controls-failure-never-listens", async () => {
    for (const owned of [false, true]) {
      vi.clearAllMocks();
      let release!: () => void, entered!: () => void;
      const enteredControls = new Promise<void>((resolve) => { entered = resolve; });
      m.openControls.mockImplementationOnce(() => { entered(); return new Promise((resolve) => { release = () => resolve({ close: m.controlsClose, stopBackgroundWork: m.controlsStopBackground, deploymentStop: stopStub }); }); });
      const dev = { project, onProject: () => m.stopProject, onSecretValues: () => m.stopSecrets, onRunStarted: () => m.stopRuns } as unknown as StudioDevControl;
      const refusal = Object.assign(new Error("OBS_TRANSPORT_REFUSED"), { code: "OBS_TRANSPORT_REFUSED" });
      let failed = false;
      const beforeListen = vi.fn(() => { if (failed) throw refusal; });
      const input = { dev, host: "127.0.0.1", port: 43123, token, beforeListen,
        ...(owned ? { store: {} as WorkflowRunStore } : { devStore: store }) };
      const startup = startStudioServer(input), result = startup.catch((error: unknown) => error);
      await enteredControls; expect(transport.listen).not.toHaveBeenCalled();
      failed = true; release();
      expect(await result).toBe(refusal); expect(beforeListen).toHaveBeenCalledOnce();
      expect(transport.listen).not.toHaveBeenCalled(); expect(transport.address).not.toHaveBeenCalled();
      for (const close of [m.retentionStop, m.stopProject, m.stopSecrets, m.stopRuns, m.stopKeys, m.unregister, m.controlsClose, m.stopToken]) expect(close).toHaveBeenCalledOnce();
      expect(m.storeClose).toHaveBeenCalledTimes(owned ? 1 : 0);
    }
  });
});
