import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { ContainerSandboxError, type ContainerWorkspaceAllocationCut } from "./types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownField, regExpTest } from "../../own-fields.js";
import {
  supportsWorkspaceAllocationCleanup, supportsWorkspaceAllocationRecovery,
  type SandboxProvider, type SandboxWorkspaceAllocationCleanupOutcome, type SandboxWorkspaceAllocationRequest
} from "../sandbox/types.js";
import { bindContainerWorkspaceRemovalTarget } from "./workspace-fs.js";
import {
  fixture, provider, options, launch, stopChild, cleanFixture, reservation, reservedRoot, ledgerPaths,
  snapshot, waitFor, hasSignal, readHandle, type AllocationFixture, type RunningChild, type ChildPlan
} from "./workspace-allocation.fixture.js";
import {
  fixture as runtimeFixture, addContainer, runtimeEvents, runtimeEmpty, barrier, deadline, success,
  type PreparationFixture
} from "./removal-preparation.fixture.js";

const fixtures: AllocationFixture[] = [], children: RunningChild[] = [];
function fresh(): AllocationFixture { const f = fixture(); fixtures.push(f); return f; }
function stateful(): { allocation: AllocationFixture; runtime: PreparationFixture } {
  const runtime = runtimeFixture();
  const allocation: AllocationFixture = {
    scratch: runtime.scratch, baseDir: runtime.baseDir, runtime: runtime.runtime, calls: runtime.calls,
    request: { allocationKey: "allocation-under-test", ownershipScope: "test-scope", approvedBaseDir: runtime.baseDir }
  };
  fixtures.push(allocation);
  return { allocation, runtime };
}
function child(f: AllocationFixture, plan: ChildPlan, label: string, cleanup = false): RunningChild {
  const c = cleanup
    ? launch(f, plan, label, new URL("./workspace-allocation-cleanup.child.ts", import.meta.url))
    : launch(f, plan, label);
  children.push(c);
  return c;
}
afterEach(async () => {
  for (const c of children.splice(0)) await stopChild(c);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});
async function killed(f: AllocationFixture, plan: ChildPlan, label: string, cleanup = false): Promise<void> {
  expect((await child(f, plan, label, cleanup).done).signal === "SIGKILL", "the public-provider actor reached a real SIGKILL cut").toBe(true);
}
function identityString(f: AllocationFixture, field: string): string {
  const value = ownField(ownField(reservation(f), "identity"), field);
  if (typeof value !== "string") throw new Error("Fixture allocation identity is unavailable.");
  return value;
}
function markerPath(f: AllocationFixture): string {
  return path.join(f.baseDir, ".omega-container-workspace-ownership", `${createHash("sha256").update(identityString(f, "workspaceId")).digest("hex")}.json`);
}
function custodyValues(f: AllocationFixture): readonly string[] {
  const values = [f.scratch, f.baseDir, reservedRoot(f), identityString(f, "workspaceId"), identityString(f, "recoveryToken")];
  if (existsSync(markerPath(f))) {
    const marker: unknown = JSON.parse(readFileSync(markerPath(f), "utf8"));
    const token = ownField(marker, "recoveryToken"), handoff = ownField(marker, "handoff");
    if (typeof token === "string") values.push(token);
    if (handoff !== undefined) for (const field of ["sourceRecoveryToken", "targetRecoveryToken"]) {
      const value = ownField(handoff, field);
      if (typeof value === "string") values.push(value);
    }
  }
  return values;
}
function containsNoCustody(value: string, forbidden: readonly string[]): boolean {
  return forbidden.every((secret) => !value.includes(secret));
}
function exactOutcome(outcome: SandboxWorkspaceAllocationCleanupOutcome, key: string, forbidden: readonly string[]): boolean {
  return outcome.state === "absent" && outcome.allocationKey === key &&
    Reflect.ownKeys(outcome).length === 2 && Object.keys(outcome).sort().join(",") === "allocationKey,state" &&
    containsNoCustody(JSON.stringify(outcome), forbidden);
}
async function fixedRefusal(operation: () => Promise<unknown>, forbidden: readonly string[]): Promise<boolean> {
  // A hang guard, not a latency assertion: full-suite filesystem contention can delay a correct refusal.
  try { await deadline(operation(), 45_000); return false; }
  catch (error) {
    if (!(error instanceof Error)) return false;
    if (error.message === "Preparation regression deadline exceeded.") throw new Error("Cleanup operation exceeded the hang guard.");
    // Include non-enumerable stack/message, not only JSON's default enumerable projection.
    const allFields = JSON.stringify(error, Object.getOwnPropertyNames(error));
    return ownField(error, "code") === "unsafe_destroy" &&
      ownField(error, "message") === "Workspace allocation cleanup refused." &&
      ownField(error, "stack") === "ContainerSandboxError: Workspace allocation cleanup refused." &&
      !("cause" in error) && !Object.hasOwn(error, "errors") &&
      containsNoCustody(JSON.stringify(error), forbidden) && containsNoCustody(allFields, forbidden) &&
      containsNoCustody(String(error), forbidden) && containsNoCustody(inspect(error, { showHidden: true }), forbidden);
  }
}
function hasTerminal(f: AllocationFixture): boolean {
  const { digest, shard } = ledgerPaths(f);
  return readdirSync(shard).some((name) => {
    if (name === `${digest}.final`) return true;
    if (!name.startsWith(`${digest}.`) || !regExpTest(/^[1-9][0-9]*$/u, name.slice(65))) return false;
    const value: unknown = JSON.parse(readFileSync(path.join(shard, name), "utf8"));
    return ownField(value, "kind") === "settled";
  });
}
function psCalls(f: AllocationFixture): number {
  return existsSync(f.calls) ? readFileSync(f.calls, "utf8").split("\n").filter((value) => value === "ps").length : 0;
}

describe("cleanup refusal hang guard", () => {
  it("a refusal that arrives after the old 15 s guard is still recognized as the fixed refusal", async () => {
    vi.useFakeTimers();
    try {
      const error = new ContainerSandboxError("unsafe_destroy", "Workspace allocation cleanup refused.");
      Object.defineProperty(error, "stack", { value: "ContainerSandboxError: Workspace allocation cleanup refused.", configurable: true });
      const recognized = expect(fixedRefusal(() => new Promise<never>((_, reject) => {
        setTimeout(() => reject(error), 16_000);
      }), [])).resolves.toBe(true);
      // Handle a regression immediately while the fake clock advances, then report it below.
      void recognized.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(16_000);
      await recognized;
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });

  it("an operation that never settles fails loudly with the hang-guard error, not as 'not refused'", async () => {
    vi.useFakeTimers();
    try {
      const rejected = expect(fixedRefusal(() => new Promise<never>(() => {}), []))
        .rejects.toThrow("Cleanup operation exceeded the hang guard.");
      void rejected.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(45_000);
      await rejected;
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });
});

// Real filesystem and child-process coverage with the existing simulated runtime CLIs, not daemon qualification.
describe.skipIf(process.platform === "win32")("privileged allocation cleanup without handle disclosure", () => {
  it.each([
    "after-reserve", "after-mkdir", "after-created", "after-initial-marker-link",
    "after-ownership-marker", "after-registered", "after-seed:0", "after-returned"
  ] as const)("cleans created-but-unreturned debt at %s through the public capability", async (cut) => {
    const f = fresh();
    await killed(f, { mode: "create", cut }, "creator");
    const forbidden = custodyValues(f);
    expect(!existsSync(path.join(f.scratch, "handle.json")), "no caller received the creation handle").toBe(true);
    let preparations = 0, bound = true;
    const p = provider(f, { workspaceRemovalPreparation: async (target) => {
      preparations += 1;
      bound = bound && target.reason === "cleanup-recovery" && target.location === "root";
      const binding = await bindContainerWorkspaceRemovalTarget(target);
      await binding.close();
    } });
    expect(supportsWorkspaceAllocationCleanup(p) && supportsWorkspaceAllocationRecovery(p), "cleanup is additive to the existing allocator").toBe(true);
    const outcome = await success(() => p.cleanupWorkspaceAllocation(f.request));
    expect(exactOutcome(outcome, f.request.allocationKey, forbidden), "success has exactly state and key and discloses no custody material").toBe(true);
    expect(!existsSync(reservedRoot(f)) && !existsSync(markerPath(f)), "cleanup removed the exact root and marker").toBe(true);
    const wasMarked = !["after-reserve", "after-mkdir", "after-created"].includes(cut);
    expect(bound && preparations === (wasMarked ? 1 : 0), "only proved registered roots use the existing authority-bound preparation").toBe(true);
    expect((await success(() => p.reconcileWorkspaceAllocation(f.request))).state === "absent", "ordinary reconciliation sees terminal absence").toBe(true);
    expect(exactOutcome(await success(() => p.cleanupWorkspaceAllocation(f.request)), f.request.allocationKey, forbidden), "cleanup replay stays data-free").toBe(true);
  }, 60_000);

  it("returns unknown absence without a write and refuses a wrong scope or approved base without disclosure", async () => {
    const f = fresh(), p = provider(f), empty = snapshot(f.baseDir);
    const unknown = await success(() => p.cleanupWorkspaceAllocation(f.request));
    expect(exactOutcome(unknown, f.request.allocationKey, [f.baseDir]) && snapshot(f.baseDir) === empty, "an unreserved key has no effects or data return").toBe(true);
    await killed(f, { mode: "create", cut: "after-returned" }, "creator");
    const before = snapshot(f.baseDir), forbidden = custodyValues(f);
    for (const request of [
      { ...f.request, ownershipScope: "wrong-scope" },
      { ...f.request, approvedBaseDir: f.scratch }
    ]) {
      expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(request), forbidden), "an identity mismatch has only the fixed coded refusal").toBe(true);
      expect(snapshot(f.baseDir) === before, "an identity mismatch leaves ledger, root and marker unchanged").toBe(true);
    }
  }, 240_000);

  it("refuses a returned allocation's live runtime before ownership or filesystem mutation", async () => {
    const { allocation: f, runtime } = stateful();
    const creator = child(f, { mode: "live" }, "creator");
    await waitFor(() => hasSignal(f, "handle-ready"));
    const workspace = readHandle(f);
    await stopChild(creator);
    addContainer(runtime, workspace);
    const before = snapshot(f.baseDir), runtimeBefore = readFileSync(runtime.state, "utf8"), forbidden = custodyValues(f);
    let preparations = 0;
    const p = provider(f, { workspaceRemovalPreparation: async () => { preparations += 1; } });
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), forbidden), "a labelled runtime causes a non-data refusal").toBe(true);
    expect(snapshot(f.baseDir) === before && readFileSync(runtime.state, "utf8") === runtimeBefore,
      "runtime refusal leaves the exact ledger, root, marker and runtime state unchanged").toBe(true);
    expect(preparations === 0 && !runtimeEmpty(runtime) && runtimeEvents(runtime).every((event) => !event.startsWith("rm:")),
      "cleanup neither stops the live runtime nor prepares removal").toBe(true);
  }, 240_000);

  it("another provider cannot clean while the original provider admits a host operation", async () => {
    const f = fresh(), creator = provider(f), other = provider(f);
    const workspace = await success(() => creator.createAllocatedWorkspace(f.request, { files: { "held.txt": "fixture" } }));
    const gate = barrier();
    let entered = false;
    const held = success(() => creator.withHostWorkspaceOperation(workspace, async () => {
      entered = readFileSync(path.join(workspace.rootDir, "held.txt"), "utf8") === "fixture";
      await deadline(gate.wait);
    }));
    // Attach a handler immediately; teardown still awaits the bounded original promise.
    void held.catch(() => undefined);
    try {
      await waitFor(() => entered);
      const before = snapshot(f.baseDir), forbidden = custodyValues(f), calls = psCalls(f);
      expect(await fixedRefusal(() => other.cleanupWorkspaceAllocation(f.request), forbidden), "local active work cannot be mistaken for a dead process owner").toBe(true);
      expect(snapshot(f.baseDir) === before && psCalls(f) === calls, "local admission refusal precedes runtime queries and ledger effects").toBe(true);
    } finally { gate.release(); await held; }
    expect(exactOutcome(await success(() => other.cleanupWorkspaceAllocation(f.request)), f.request.allocationKey, custodyValues(f)),
      "cleanup can retry after the independently held local operation exits").toBe(true);
  }, 240_000);

  it("refuses a live owner process before any runtime query or mutation", async () => {
    const f = fresh(), creator = child(f, { mode: "create", cut: "after-returned", pause: true }, "creator");
    await waitFor(() => hasSignal(f, "cut-creator"));
    const before = snapshot(f.baseDir), calls = psCalls(f), forbidden = custodyValues(f);
    expect(await fixedRefusal(() => provider(f).cleanupWorkspaceAllocation(f.request), forbidden), "the comparable-process owner fence is a fixed refusal").toBe(true);
    expect(snapshot(f.baseDir) === before && psCalls(f) === calls, "live-owner refusal changes no ledger or resource").toBe(true);
    await stopChild(creator);
  }, 240_000);

  it.each(["before-allocation-absence-sync", "after-allocation-absence-sync"] as const)("missing-root proof crash at %s retains recoverable debt", async (cut) => {
    const f = fresh();
    await killed(f, { mode: "compact", cut: "after-root-removed" }, "remover");
    const forbidden = custodyValues(f), marker = readFileSync(markerPath(f), "utf8");
    expect(!existsSync(reservedRoot(f)) && existsSync(markerPath(f)), "the original removal stopped before marker cleanup").toBe(true);
    await killed(f, { mode: "reconcile", cut }, "cleanup", true);
    const rows = await success(() => provider(f).listWorkspaceAllocations(options(f)));
    expect(rows[0]?.phase === "returned" && rows[0]?.owner.state === "gone" && !hasTerminal(f) && readFileSync(markerPath(f), "utf8") === marker,
      "a crash between proofs does not settle, compact or remove the remaining marker").toBe(true);
    let prepared = 0, owned = false, syncedWhileMarked = false;
    const calls = psCalls(f);
    const p = provider(f, { workspaceRemovalPreparation: async () => { prepared += 1; }, workspaceAllocationCheckpoint: (seen) => {
      if (seen === "after-owner-append") owned = true;
      if (seen === "after-allocation-absence-sync" && existsSync(markerPath(f))) syncedWhileMarked = owned && psCalls(f) > calls;
    } });
    const outcome = await success(() => p.cleanupWorkspaceAllocation(f.request));
    expect(exactOutcome(outcome, f.request.allocationKey, forbidden) && syncedWhileMarked && prepared === 0,
      "current ownership, positive runtime absence and durable all-target absence precede marker unlink").toBe(true);
    expect(!existsSync(markerPath(f)) && hasTerminal(f) && (await success(() => p.reconcileWorkspaceAllocation(f.request))).state === "absent",
      "only a complete proof sequence retires missing-root debt").toBe(true);
  }, 60_000);

  it.each(["after-root-removed", "after-marker-removed"] as const)("cleanup of a prepared handoff survives %s without forgetting its target epoch", async (cut) => {
    const f = fresh();
    await killed(f, { mode: "compact", cut }, "cleanup", true);
    const forbidden = custodyValues(f), beforeCalls = psCalls(f);
    expect(!existsSync(reservedRoot(f)) && !hasTerminal(f), "physical removal is not itself a terminal allocation fact").toBe(true);
    const outcome = await success(() => provider(f).cleanupWorkspaceAllocation(f.request));
    expect(exactOutcome(outcome, f.request.allocationKey, forbidden) && psCalls(f) >= beforeCalls + 2,
      "restart proves both retained runtime epochs even when the handoff marker was unlinked").toBe(true);
    expect(!existsSync(markerPath(f)) && (await success(() => provider(f).reconcileWorkspaceAllocation(f.request))).state === "absent",
      "prepared-handoff debt settles only after the complete restart proof").toBe(true);
  }, 60_000);

  it.each(["missing", "error", "remaining", "malformed"] as const)("missing-root runtime %s refuses before takeover and preserves exact debt", async (kind) => {
    const f = fresh();
    await killed(f, { mode: "compact", cut: "after-root-removed" }, "remover");
    const forbidden = custodyValues(f), before = snapshot(f.baseDir);
    if (kind !== "missing") writeFileSync(f.runtime, kind === "error" ? "#!/bin/sh\nexit 42\n" :
      `#!/bin/sh\nprintf '%s\\n' '${kind === "remaining" ? "a".repeat(64) : "malformed-id"}'\nexit 0\n`, { mode: 0o700 });
    const p = provider(f, kind === "missing" ? { binaryPath: path.join(f.scratch, "unavailable-runtime") } : {});
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), forbidden), "runtime uncertainty has no diagnostic disclosure").toBe(true);
    expect(snapshot(f.baseDir) === before && !hasTerminal(f), "root ENOENT cannot settle or advance a ledger when runtime absence is unproved").toBe(true);
  }, 240_000);

  it("checks every retained epoch and refuses an exact retained target", async () => {
    const { allocation: f, runtime } = stateful(), creator = provider(f);
    const original = await success(() => creator.createAllocatedWorkspace(f.request));
    const adopter = provider(f), adopted = await success(() => adopter.prepareWorkspaceAdoption(original, options(f)));
    await success(() => adopter.commitWorkspaceAdoption(adopted, options(f)));
    addContainer(runtime, original); // The runtime debt belongs to the retained ORIGINAL epoch, not the current marker.
    rmdirSync(original.rootDir);
    const forbidden = custodyValues(f), before = snapshot(f.baseDir);
    expect(await fixedRefusal(() => provider(f).cleanupWorkspaceAllocation(f.request), forbidden), "an earlier runtime epoch cannot be omitted from the absence proof").toBe(true);
    expect(snapshot(f.baseDir) === before && !hasTerminal(f), "retained runtime debt leaves the ledger and marker untouched").toBe(true);

    // Negative filesystem control: an exact retained target must also refuse before any owner append.
    const other = fresh();
    await killed(other, { mode: "compact", cut: "after-root-removed" }, "remover");
    const suffix = createHash("sha256").update(identityString(other, "providerId")).digest("hex").slice(0, 32);
    const parent = path.join(other.baseDir, `.omega-csbx-trash-${suffix}`);
    if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
    const target = path.join(parent, `${identityString(other, "workspaceId")}-${identityString(other, "recoveryToken")}`);
    mkdirSync(target, { mode: 0o700 });
    // The file system may give it the inode number of the root removed above, and it would then be that root, half removed.
    // Keep a folder with that number elsewhere, so that the one here has another.
    if (String(lstatSync(target, { bigint: true }).ino) === ownField(JSON.parse(readFileSync(markerPath(other), "utf8")), "inode")) {
      renameSync(target, path.join(other.scratch, "same-inode"));
      mkdirSync(target, { mode: 0o700 });
    }
    const targetBefore = snapshot(other.baseDir);
    expect(await fixedRefusal(() => provider(other).cleanupWorkspaceAllocation(other.request), custodyValues(other)), "retained target presence is never treated as absence").toBe(true);
    expect(snapshot(other.baseDir) === targetBefore && !hasTerminal(other), "a retained target refuses without changing the original ledger or debt").toBe(true);
  }, 240_000);

  it("translates hostile request and preparation errors, preserving phase and retryable custody", async () => {
    const f = fresh(), creator = provider(f);
    const workspace = await success(() => creator.createAllocatedWorkspace(f.request));
    const forbidden = custodyValues(f), ledgerBefore = snapshot(ledgerPaths(f).shard), rootBefore = snapshot(reservedRoot(f));
    const hostile: SandboxWorkspaceAllocationRequest = {
      get allocationKey(): string { throw new Error(forbidden.join(" ")); },
      ownershipScope: f.request.ownershipScope, approvedBaseDir: f.baseDir
    };
    expect(await fixedRefusal(() => creator.cleanupWorkspaceAllocation(hostile), forbidden), "caller getter errors are not exported as causes").toBe(true);
    const p = provider(f, { workspaceRemovalPreparation: async () => { throw new Error(forbidden.join(" ")); } });
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), forbidden), "preparation errors lose their message, cause and path-bearing stack").toBe(true);
    expect(snapshot(ledgerPaths(f).shard) === ledgerBefore && snapshot(reservedRoot(f)) === rootBefore && existsSync(markerPath(f)) && !hasTerminal(f),
      "same-owner preparation refusal keeps the original ledger phase, root and marker").toBe(true);
    // Local admission was restored across ALL providers, so a different cleanup instance can retry.
    const outcome = await success(() => provider(f).cleanupWorkspaceAllocation(f.request));
    expect(exactOutcome(outcome, f.request.allocationKey, forbidden), "retry completes without issuing a recovered handle").toBe(true);
    await success(() => creator.destroyWorkspace(workspace));
  }, 240_000);

  it("a late proof failure retains the immutable takeover fence without settlement or compaction", async () => {
    const f = fresh();
    await killed(f, { mode: "compact", cut: "after-root-removed" }, "remover");
    const forbidden = custodyValues(f), marker = readFileSync(markerPath(f), "utf8");
    const before = await success(() => provider(f).listWorkspaceAllocations(options(f)));
    const p = provider(f, { workspaceAllocationCheckpoint: (cut) => {
      if (cut === "before-allocation-absence-sync") throw new Error(forbidden.join(" "));
    } });
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), forbidden), "post-takeover failures still have only the fixed error").toBe(true);
    const after = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(after[0]?.phase === before[0]?.phase && after[0]?.owner.gen === (before[0]?.owner.gen ?? -1) + 1 &&
      readFileSync(markerPath(f), "utf8") === marker && !hasTerminal(f),
      "append-only ownership is retained, with the original unsettled phase and resource debt").toBe(true);
    expect(exactOutcome(await success(() => provider(f).cleanupWorkspaceAllocation(f.request)), f.request.allocationKey, forbidden),
      "retained fencing does not prevent a subsequent proof-complete retry").toBe(true);
  }, 240_000);

  it("Object.prototype cannot advertise the cleanup capability", () => {
    const p = provider(fresh());
    const unsupported = async (): Promise<never> => { throw new Error("Unsupported fixture operation."); };
    const candidate: SandboxProvider = {
      kind: "unrelated", createWorkspace: unsupported, exec: unsupported, collectArtifacts: unsupported, destroyWorkspace: unsupported
    };
    const names = ["supportsWorkspaceAllocationCleanup", "cleanupWorkspaceAllocation"] as const;
    const previous = names.map((name) => Object.getOwnPropertyDescriptor(Object.prototype, name));
    let fabricated = true, real = false;
    try {
      Object.defineProperty(Object.prototype, names[0], { configurable: true, value: true });
      Object.defineProperty(Object.prototype, names[1], { configurable: true, value: unsupported });
      const flagOnly = { ...candidate, supportsWorkspaceAllocationCleanup: true };
      const methodOnly = { ...candidate, cleanupWorkspaceAllocation: unsupported };
      fabricated = supportsWorkspaceAllocationCleanup(candidate) ||
        supportsWorkspaceAllocationCleanup(flagOnly) || supportsWorkspaceAllocationCleanup(methodOnly);
      real = supportsWorkspaceAllocationCleanup(p);
    } finally {
      names.forEach((name, index) => {
        const descriptor = previous[index];
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, name);
        else Object.defineProperty(Object.prototype, name, descriptor);
      });
    }
    expect(!fabricated && real, "only the provider's own capability and method count").toBe(true);
  });
});

// These are interruption seams in the real public-provider path, not synthetic ledger states.
interface CleanupFailureCase {
  readonly seed: "returned" | "initial" | "unregistered" | "prepared";
  readonly cut: ContainerWorkspaceAllocationCut;
  readonly occurrence?: number;
}
const cleanupFailureCases: readonly CleanupFailureCase[] = [
  { seed: "returned", cut: "after-owner-append" },
  { seed: "returned", cut: "before-cleanup-owner-sync" },
  { seed: "returned", cut: "after-cleanup-owner-sync" },
  { seed: "initial", cut: "after-initial-marker-alias-unlink" },
  { seed: "initial", cut: "after-cleanup-registration" },
  { seed: "unregistered", cut: "after-unregistered-rmdir" },
  { seed: "prepared", cut: "after-cleanup-epoch-recorded" },
  { seed: "returned", cut: "before-cleanup-preparation" },
  { seed: "returned", cut: "after-cleanup-preparation" },
  { seed: "prepared", cut: "after-cleanup-detach" },
  { seed: "prepared", cut: "before-cleanup-recursive-removal" },
  { seed: "returned", cut: "after-root-removed" },
  { seed: "returned", cut: "before-allocation-absence-sync" },
  { seed: "returned", cut: "after-allocation-absence-sync" },
  { seed: "prepared", cut: "after-cleanup-marker-unlink" },
  { seed: "prepared", cut: "after-marker-removed" },
  { seed: "returned", cut: "before-allocation-absence-sync", occurrence: 2 },
  { seed: "returned", cut: "after-allocation-absence-sync", occurrence: 2 },
  { seed: "returned", cut: "before-cleanup-marker-absence-sync" },
  { seed: "returned", cut: "after-cleanup-marker-absence-sync" },
  { seed: "returned", cut: "before-cleanup-settlement" },
  ...(process.platform === "linux" ? [{ seed: "returned", cut: "after-cleanup-entry-removed" } as const] : []),
  // The first event publishes the takeover; the second persists registration, a retained epoch,
  // or terminal absence, respectively. Cover torn temporaries and linked-but-unacknowledged facts.
  ...(["initial", "prepared", "returned"] as const).flatMap((seed) =>
    (["after-event-partial-write", "after-event-write", "after-event-fsync", "after-event-link", "after-event-directory-sync"] as const)
      .map((cut) => ({ seed, cut, occurrence: 2 })))
];

async function seedCleanupDebt(f: AllocationFixture, seed: CleanupFailureCase["seed"]): Promise<void> {
  if (seed === "prepared") {
    const actor = child(f, { mode: "live" }, "seed-handoff", true);
    await waitFor(() => hasSignal(f, "handoff-ready"));
    await stopChild(actor);
    return;
  }
  const cut = seed === "initial" ? "after-initial-marker-link" : seed === "unregistered" ? "after-created" : "after-returned";
  await killed(f, { mode: "create", cut }, "seed-creator");
}
/** Retained only in the test process for boolean comparisons; never fed to an assertion diff or diagnostic. */
function originalHistory(f: AllocationFixture): readonly (readonly [string, string])[] {
  const { digest, shard } = ledgerPaths(f);
  return readdirSync(shard).filter((name) => name.startsWith(`${digest}.`) && regExpTest(/^[1-9][0-9]*$/u, name.slice(65)))
    .map((name) => [path.join(shard, name), readFileSync(path.join(shard, name), "utf8")] as const);
}
function keepsOriginalHistory(history: readonly (readonly [string, string])[]): boolean {
  return history.every(([file, bytes]) => existsSync(file) && readFileSync(file, "utf8") === bytes);
}
function originalEpochIdentities(f: AllocationFixture): ReadonlySet<string> {
  const epochs = new Set([`${identityString(f, "providerId")}\0${identityString(f, "recoveryToken")}`]);
  const retain = (value: unknown, providerField: string, tokenField: string): void => {
    const providerId = ownField(value, providerField), token = ownField(value, tokenField);
    if (typeof providerId !== "string" || typeof token !== "string") throw new Error("Fixture epoch identity is unavailable.");
    epochs.add(`${providerId}\0${token}`);
  };
  if (existsSync(markerPath(f))) {
    const marker: unknown = JSON.parse(readFileSync(markerPath(f), "utf8"));
    retain(marker, "runtimeProviderId", "recoveryToken");
    const handoff = ownField(marker, "handoff");
    if (handoff !== undefined) {
      retain(handoff, "sourceProviderId", "sourceRecoveryToken");
      retain(handoff, "targetProviderId", "targetRecoveryToken");
    }
  }
  return epochs;
}
function retainsOnlyOriginalEpochs(f: AllocationFixture, epochs: ReadonlySet<string>): boolean {
  return originalHistory(f).every(([, bytes]) => {
    const event: unknown = JSON.parse(bytes);
    if (ownField(event, "kind") !== "adoption-committed") return true;
    const providerId = ownField(event, "providerId"), token = ownField(event, "recoveryToken");
    return typeof providerId === "string" && typeof token === "string" && epochs.has(`${providerId}\0${token}`);
  });
}
function terminalMatchesPhysicalAbsence(f: AllocationFixture): boolean {
  return !hasTerminal(f) || (!existsSync(reservedRoot(f)) && !existsSync(markerPath(f)));
}
function exactTrashPath(f: AllocationFixture): string {
  const marker: unknown = JSON.parse(readFileSync(markerPath(f), "utf8"));
  const providerId = ownField(marker, "runtimeProviderId"), token = ownField(marker, "recoveryToken");
  if (typeof providerId !== "string" || typeof token !== "string") throw new Error("Fixture target identity is unavailable.");
  const suffix = createHash("sha256").update(providerId).digest("hex").slice(0, 32);
  return path.join(f.baseDir, `.omega-csbx-trash-${suffix}`, `${identityString(f, "workspaceId")}-${token}`);
}

// Filesystem effects and SIGKILLs are real; runtime absence remains the explicitly simulated fixture CLI.
describe.skipIf(process.platform === "win32")("cleanup-only resumption of the original debt", () => {
  it.each(cleanupFailureCases)("resumes $seed after a late $cut failure without reconcile or a new identity", async (testCase) => {
    const f = fresh();
    await seedCleanupDebt(f, testCase.seed);
    const history = originalHistory(f), identity = JSON.stringify(reservation(f)), forbidden = custodyValues(f);
    const epochs = originalEpochIdentities(f);
    const originalMarker = existsSync(markerPath(f)) ? readFileSync(markerPath(f), "utf8") : undefined;
    let armed = true, seen = 0, interrupted = false, reconciliations = 0;
    const p = provider(f, {
      workspaceRemovalPreparation: async (target) => {
        const binding = await bindContainerWorkspaceRemovalTarget(target);
        await binding.close();
      },
      workspaceAllocationCheckpoint: (cut) => {
        if (!armed || cut !== testCase.cut || ++seen !== (ownField(testCase, "occurrence") ?? 1)) return;
        armed = false; interrupted = true;
        // The full cause chain must be discarded, not merely have its top-level message replaced.
        throw new Error(forbidden.join(" "), { cause: new Error(forbidden.join(" ")) });
      }
    });
    p.reconcileWorkspaceAllocation = async () => { reconciliations += 1; throw new Error("Cleanup must not reconcile a handle."); };
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), forbidden) && interrupted,
      "the chosen late stage refused without retaining raw cause, context, JSON, stack or inspection data").toBe(true);
    expect(keepsOriginalHistory(history) && retainsOnlyOriginalEpochs(f, epochs) && JSON.stringify(reservation(f)) === identity && terminalMatchesPhysicalAbsence(f),
      "partial progress preserves original identities and append-only history without false settlement or compaction").toBe(true);
    expect(originalMarker === undefined || !existsSync(markerPath(f)) || readFileSync(markerPath(f), "utf8") === originalMarker,
      "cleanup never rewrites a retained marker or renews a handoff epoch").toBe(true);
    const outcome = await success(() => p.cleanupWorkspaceAllocation(f.request));
    const rows = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(exactOutcome(outcome, f.request.allocationKey, forbidden) && reconciliations === 0,
      "reinvoking cleanup itself completes without exposing or reconciling a recovery handle").toBe(true);
    expect(keepsOriginalHistory(history) && retainsOnlyOriginalEpochs(f, epochs) && JSON.stringify(reservation(f)) === identity && rows.length === 1 &&
      rows[0]?.workspaceId === identityString(f, "workspaceId") && rows[0]?.createdAt === identityString(f, "createdAt") &&
      rows[0]?.phase === "settled" && !existsSync(reservedRoot(f)) && !existsSync(markerPath(f)),
      "retry settles only the original reservation, root and marker with no new identity or lifetime").toBe(true);
  }, 240_000);

  it.each(cleanupFailureCases)("restarts $seed cleanup after SIGKILL at $cut using cleanup alone", async (testCase) => {
    const f = fresh();
    await seedCleanupDebt(f, testCase.seed);
    const history = originalHistory(f), identity = JSON.stringify(reservation(f)), forbidden = custodyValues(f);
    const epochs = originalEpochIdentities(f);
    const occurrence = ownField(testCase, "occurrence");
    await killed(f, { mode: "reconcile", cut: testCase.cut, ...(occurrence === undefined ? {} : { occurrence }) }, "cleanup-crash", true);
    expect(keepsOriginalHistory(history) && retainsOnlyOriginalEpochs(f, epochs) && JSON.stringify(reservation(f)) === identity && terminalMatchesPhysicalAbsence(f),
      "a real process crash preserves original debt and never substitutes a terminal guess").toBe(true);
    let reconciliations = 0;
    const p = provider(f);
    p.reconcileWorkspaceAllocation = async () => { reconciliations += 1; throw new Error("Cleanup must not reconcile a handle."); };
    const outcome = await success(() => p.cleanupWorkspaceAllocation(f.request));
    expect(exactOutcome(outcome, f.request.allocationKey, forbidden) && reconciliations === 0 && keepsOriginalHistory(history) &&
      JSON.stringify(reservation(f)) === identity && retainsOnlyOriginalEpochs(f, epochs) && !existsSync(reservedRoot(f)) && !existsSync(markerPath(f)) && hasTerminal(f),
      "restart resumes the same exact cleanup through the public cleanup capability without a new identity").toBe(true);
  }, 60_000);

  it("keeps detached debt read-only when a resumed runtime proof fails, then completes without reconcile", async () => {
    const f = fresh();
    await seedCleanupDebt(f, "prepared");
    const forbidden = custodyValues(f), identity = JSON.stringify(reservation(f)), history = originalHistory(f);
    const trash = exactTrashPath(f);
    await killed(f, { mode: "reconcile", cut: "after-cleanup-detach" }, "cleanup-crash", true);
    expect(!existsSync(reservedRoot(f)) && existsSync(trash) && existsSync(markerPath(f)) && !hasTerminal(f),
      "the crash left the original inode detached with marker and unsettled debt retained").toBe(true);
    const runtime = readFileSync(f.runtime, "utf8"), before = snapshot(f.baseDir);
    writeFileSync(f.runtime, "#!/bin/sh\nexit 42\n", { mode: 0o700 });
    const p = provider(f);
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), forbidden) && snapshot(f.baseDir) === before,
      "a resumed proof failure changes no owner fact, original target, marker or debt").toBe(true);
    writeFileSync(f.runtime, runtime, { mode: 0o700 });
    const outcome = await success(() => p.cleanupWorkspaceAllocation(f.request));
    expect(exactOutcome(outcome, f.request.allocationKey, forbidden) && !existsSync(trash) && !existsSync(markerPath(f)) &&
      keepsOriginalHistory(history) && JSON.stringify(reservation(f)) === identity,
      "restoring proof availability lets cleanup remove only the original detached target").toBe(true);
  }, 240_000);

  it("retires original local handles when the terminal append succeeded but its acknowledgement failed", async () => {
    const f = fresh(), creator = provider(f);
    const workspace = await success(() => creator.createAllocatedWorkspace(f.request));
    const forbidden = custodyValues(f), history = originalHistory(f);
    let armed = true, interrupted = false;
    const cleaner = provider(f, { workspaceAllocationCheckpoint: (cut) => {
      if (armed && cut === "after-event-directory-sync") {
        armed = false; interrupted = true;
        throw new Error(forbidden.join(" "));
      }
    } });
    expect(await fixedRefusal(() => cleaner.cleanupWorkspaceAllocation(f.request), forbidden) && interrupted && hasTerminal(f),
      "an acknowledged physical removal can still report a sanitized late terminal callback failure").toBe(true);
    expect(exactOutcome(await success(() => cleaner.cleanupWorkspaceAllocation(f.request)), f.request.allocationKey, forbidden) && keepsOriginalHistory(history),
      "terminal reentry proves original absence without creating a new local handle").toBe(true);
    await success(() => creator.destroyWorkspace(workspace));
  }, 240_000);
});
