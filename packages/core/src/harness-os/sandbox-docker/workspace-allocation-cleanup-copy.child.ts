/** Public-provider copy actor. Only fixed signals leave the process; failures never serialize custody values. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { ownField, regExpTest } from "../../own-fields.js";
import {
  provider, options, reservation, reservedRoot, snapshot, signalFile, hasSignal, waitFor,
  type AllocationFixture, type ChildPlan
} from "./workspace-allocation.fixture.js";
import { barrier, deadline } from "./removal-preparation.fixture.js";
import { bindContainerWorkspaceRemovalTarget } from "./index.js";
import { withWorkspaceCapabilityResolutionObserver } from "./workspace-capability-observation.js";
import type { SandboxWorkspaceAllocationRequest } from "../sandbox/types.js";
import type { SandboxWorkspace } from "./types.js";
import type { SandboxWorkspaceAllocationCleanupOutcome } from "../sandbox/types.js";

function requireProof(proved: boolean): void {
  if (!proved) throw new Error("Copy cleanup regression proof failed.");
}
function hasOpenDescriptor(file: string): boolean {
  return readdirSync("/proc/self/fd").some((entry) => {
    try { return readlinkSync(path.join("/proc/self/fd", entry)) === file; }
    catch { return false; }
  });
}
function runtimeCalls(f: AllocationFixture): string {
  return existsSync(f.calls) ? readFileSync(f.calls, "utf8") : "";
}
async function fixedRefusal(operation: () => Promise<unknown>, forbidden: readonly string[]): Promise<boolean> {
  try { await deadline(operation()); return false; }
  catch (error) {
    if (!(error instanceof Error)) return false;
    const projections = [String(error), JSON.stringify(error), JSON.stringify(error, Object.getOwnPropertyNames(error)), inspect(error, { showHidden: true })];
    return ownField(error, "code") === "unsafe_destroy" &&
      ownField(error, "message") === "Workspace allocation cleanup refused." &&
      ownField(error, "stack") === "ContainerSandboxError: Workspace allocation cleanup refused." &&
      !("cause" in error) && !Object.hasOwn(error, "errors") &&
      projections.every((value) => forbidden.every((secret) => !value.includes(secret)));
  }
}
function exactAbsence(outcome: SandboxWorkspaceAllocationCleanupOutcome, key: string): boolean {
  return outcome.state === "absent" && outcome.allocationKey === key &&
    Reflect.ownKeys(outcome).length === 2 && Object.keys(outcome).sort().join(",") === "allocationKey,state";
}

async function main(): Promise<void> {
  const input: unknown = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
  const f = ownField(input, "fixture") as AllocationFixture;
  const plan = ownField(input, "plan") as ChildPlan;
  if (await runCapabilityRegression(f, plan)) return;
  const failCopy = ownField(plan, "mode") === "rollback";
  let openCuts = 0;
  const p = provider(f, { workspaceAllocationCheckpoint: async (cut) => {
    if (cut !== "after-verification-copy-open") return;
    openCuts += 1;
    signalFile(f, "copy-target-open");
    await waitFor(() => hasSignal(f, "release-copy"));
    if (failCopy) throw new Error("Copy fixture stopped at its open descriptor.");
  } });
  const payload = "copy-fixture-byte\n".repeat(8192);
  const source = await deadline(p.createAllocatedWorkspace(f.request, { files: { "one.txt": payload } }));
  // Both fulfillment and rejection are observed immediately, including teardown after a failed proof.
  const pending = p.beginIsolatedVerificationAttempt(source).then(
    (attempt) => ({ ok: true as const, attempt }),
    () => ({ ok: false as const })
  );
  await waitFor(() => hasSignal(f, "copy-target-open"));
  const rows = await deadline(p.listWorkspaceAllocations(options(f)));
  const targets = rows.filter((entry) => entry.workspaceId !== source.id);
  const target = targets[0];
  requireProof(targets.length === 1 && target !== undefined);
  if (target === undefined) throw new Error("Copy allocation is unavailable.");
  requireProof(regExpTest(/^core:[a-f0-9]{64}$/u, target.allocationKey) && target.phase === "returned" && target.owner.state === "this-instance");
  const request = { ...f.request, allocationKey: target.allocationKey };
  const targetRoot = reservedRoot(f, target.allocationKey), targetFile = path.join(targetRoot, "one.txt");
  const marker = path.join(f.baseDir, ".omega-container-workspace-ownership", `${createHash("sha256").update(target.workspaceId).digest("hex")}.json`);
  const identity = ownField(reservation(f, target.allocationKey), "identity");
  const recoveryToken = ownField(identity, "recoveryToken");
  if (typeof recoveryToken !== "string") throw new Error("Copy allocation proof is unavailable.");
  const forbidden = [f.scratch, targetRoot, target.workspaceId, recoveryToken];
  requireProof(openCuts === 1 && hasOpenDescriptor(targetFile) && lstatSync(targetFile).size === 0 && existsSync(marker));
  const before = snapshot(f.baseDir), markerBefore = readFileSync(marker, "utf8"), callsBefore = runtimeCalls(f);
  // Exercise the actual owner provider, then another local custody provider, not the live-other-process fence.
  for (const cleaner of [p, provider(f)]) {
    requireProof(await fixedRefusal(() => cleaner.cleanupWorkspaceAllocation(request), forbidden));
    requireProof(snapshot(f.baseDir) === before && readFileSync(marker, "utf8") === markerBefore && runtimeCalls(f) === callsBefore);
    requireProof(hasOpenDescriptor(targetFile) && existsSync(targetRoot) && lstatSync(targetFile).size === 0);
  }
  signalFile(f, "copy-refusal-proved");
  // Parent releases only after seeing both fixed read-only refusals. Every wait has a deadline.
  const result = await deadline(pending, 30_000);
  if (failCopy) {
    requireProof(!result.ok && !hasOpenDescriptor(targetFile) && !existsSync(targetRoot) && !existsSync(marker));
  } else {
    requireProof(result.ok);
    if (!result.ok) throw new Error("Copy did not drain.");
    requireProof(result.attempt.workspace.id === target.workspaceId && !hasOpenDescriptor(targetFile) && readFileSync(targetFile, "utf8") === payload);
  }
  requireProof(exactAbsence(await deadline(p.cleanupWorkspaceAllocation(request)), target.allocationKey));
  requireProof(!existsSync(targetRoot) && !existsSync(marker) && !hasOpenDescriptor(targetFile));
  const after = await deadline(p.listWorkspaceAllocations(options(f)));
  requireProof(after.some((entry) => entry.allocationKey === target.allocationKey && entry.phase === "settled"));
  if (result.ok) await deadline(result.attempt.dispose());
  requireProof(exactAbsence(await deadline(p.cleanupWorkspaceAllocation(f.request)), f.request.allocationKey));
  signalFile(f, "copy-cleaned");
}



type CreationKind = "workspace" | "allocated";
type CreationResult = { readonly ok: boolean; readonly workspace?: SandboxWorkspace };

function ordinaryCreation(
  p: ReturnType<typeof provider>, request: SandboxWorkspaceAllocationRequest, creation: CreationKind
): Promise<SandboxWorkspace> {
  const spec = { ownershipScope: ownField(request, "ownershipScope")!, files: { "one.txt": "fixture" } };
  return creation === "workspace" ? p.createWorkspace(spec) : p.createAllocatedWorkspace(request, spec);
}

async function runCapabilityRegression(f: AllocationFixture, plan: ChildPlan): Promise<boolean> {
  const scenario = ownField(plan, "capabilityCase");
  if (scenario === undefined) return false;
  if (scenario === "preparation-move" || scenario === "reach") {
    const cache = ownField(plan, "cache");
    if (cache !== "fresh" && cache !== "cached") throw new Error("Capability fixture has no cache state.");
    await provePreparationCapability(f, cache, scenario === "preparation-move");
    signalFile(f, "capability-proved");
    return true;
  }
  const creation = ownField(plan, "creation");
  if (creation !== "workspace" && creation !== "allocated") throw new Error("Capability fixture has no creation operation.");
  if (scenario === "overlap") {
    const order = ownField(plan, "order");
    if (order !== "cleanup-first" && order !== "creation-first") throw new Error("Capability fixture has no call order.");
    await proveColdCapabilityOverlap(f, creation, order);
  } else if (scenario === "revalidation") {
    await proveOrdinaryCapabilityRevalidation(f, creation);
  } else {
    throw new Error("Capability fixture has no scenario.");
  }
  signalFile(f, "capability-proved");
  return true;
}

async function proveColdCapabilityOverlap(
  f: AllocationFixture, creation: CreationKind, order: "cleanup-first" | "creation-first"
): Promise<void> {
  const scratch = ownField(f, "scratch")!, baseDir = path.join(scratch, "absent-parent", "absent-base");
  const scope = ownField(ownField(f, "request")!, "ownershipScope")!;
  const request = { allocationKey: "cleanup-unknown", ownershipScope: scope, approvedBaseDir: baseDir };
  const createRequest = { ...request, allocationKey: "ordinary-creation" };
  const p = provider(f, { baseDir });
  requireProof(!existsSync(baseDir) && !existsSync(path.dirname(baseDir)));
  const releaseProvisioning = barrier();
  let cleanupObservedAbsence = false, provisioningEntries = 0, existingEntries = 0;
  await withWorkspaceCapabilityResolutionObserver(async (mode) => {
    if (mode === "existing-only") { existingEntries += 1; return; }
    provisioningEntries += 1;
    // Hold the creator BEFORE its first filesystem operation. No sleep or lstat submission order
    // stands in for observation: release only after cleanup has actually returned the fixed refusal.
    if (!cleanupObservedAbsence) await deadline(releaseProvisioning.wait);
  }, async () => {
    const startCleanup = (): Promise<boolean> => fixedRefusal(() => p.cleanupWorkspaceAllocation(request), [scratch, baseDir]);
    const startCreation = (): Promise<CreationResult> => ordinaryCreation(p, createRequest, creation).then(
      (workspace) => ({ ok: true as const, workspace }), () => ({ ok: false as const })
    );
    let cleanup: Promise<boolean>, ordinary: Promise<CreationResult>;
    // Invocation order remains same-turn; the INTERNAL resolver barrier, not an intervening await,
    // orders filesystem work. Both fulfillment/rejection observers are attached immediately.
    if (order === "cleanup-first") {
      cleanup = startCleanup(); ordinary = startCreation();
    } else {
      ordinary = startCreation(); cleanup = startCleanup();
    }
    const cache = ownField(p, "deletionCapabilityPromise");
    try {
      const refused = await deadline(cleanup);
      requireProof(refused && existingEntries > 0 && provisioningEntries === 1 && cache !== undefined);
      requireProof(!existsSync(baseDir) && !existsSync(path.dirname(baseDir)) && ownField(p, "deletionCapabilityPromise") === cache);
      cleanupObservedAbsence = true;
    } finally { releaseProvisioning.release(); }
    const result = await deadline(ordinary, 30_000);
    requireProof(ownField(result, "ok") === true && ownField(p, "deletionCapabilityPromise") === cache);
    const workspace = ownField(result, "workspace");
    if (workspace === undefined) throw new Error("Ordinary creation did not complete.");
    const root = ownField(workspace, "rootDir")!, info = lstatSync(baseDir, { bigint: true });
    requireProof(info.isDirectory() && !info.isSymbolicLink() && (ownField(info, "mode")! & 0o7777n) === 0o700n);
    requireProof(path.dirname(root) === baseDir && readFileSync(path.join(root, "one.txt"), "utf8") === "fixture");
    requireProof(!existsSync(ownField(f, "calls")!));
    const rows = await deadline(p.listWorkspaceAllocations({ ownershipScope: scope, approvedBaseDir: baseDir }));
    const row = rows[0];
    requireProof(rows.length === 1 && row !== undefined && ownField(row, "workspaceId") === ownField(workspace, "id") && ownField(row, "phase") === "returned");
    if (row === undefined) throw new Error("Ordinary allocation is unavailable.");
    const key = ownField(row, "allocationKey")!;
    requireProof(key !== ownField(request, "allocationKey") && (creation === "workspace" || key === ownField(createRequest, "allocationKey")));
    const beforeCleanup = provisioningEntries;
    requireProof(exactAbsence(await deadline(p.cleanupWorkspaceAllocation({ ...request, allocationKey: key })), key));
    requireProof(!existsSync(root) && ownField(p, "deletionCapabilityPromise") === cache && provisioningEntries === beforeCleanup);
  });
}

async function proveOrdinaryCapabilityRevalidation(f: AllocationFixture, creation: CreationKind): Promise<void> {
  const scratch = ownField(f, "scratch")!, baseDir = ownField(f, "baseDir")!, request = ownField(f, "request")!;
  const p = provider(f);
  const workspace = await deadline(p.createAllocatedWorkspace(request, { files: { "one.txt": "fixture" } }));
  // A successful cleanup resolution must not turn the shared cached capability into an existing-only one.
  const unknown = { ...request, allocationKey: "cleanup-unknown" };
  requireProof(exactAbsence(await deadline(p.cleanupWorkspaceAllocation(unknown)), ownField(unknown, "allocationKey")!));
  const original = lstatSync(baseDir, { bigint: true }), retained = path.join(scratch, "retained-base");
  renameSync(baseDir, retained);
  const before = capabilityParentSnapshot(retained);
  requireProof(!existsSync(baseDir));
  const next = { ...request, allocationKey: "ordinary-after-disappearance" };
  let refused = false;
  try { await deadline(ordinaryCreation(p, next, creation)); }
  catch (error) {
    refused = error instanceof Error && ownField(error, "code") === "unsafe_destroy" &&
      ownField(error, "message") === "Container workspace deletion capability changed after validation.";
  }
  // r7b's ordinary assertion provisions a new private leaf, THEN detects the cached identity mismatch.
  requireProof(refused && existsSync(baseDir));
  const replacement = lstatSync(baseDir, { bigint: true });
  requireProof(replacement.isDirectory() && !replacement.isSymbolicLink() &&
    (ownField(replacement, "mode")! & 0o7777n) === 0o700n && readdirSync(baseDir).length === 0 &&
    (ownField(replacement, "ino") !== ownField(original, "ino") || ownField(replacement, "dev") !== ownField(original, "dev")));
  requireProof(capabilityParentSnapshot(retained) === before);
  // Nor may cleanup silently accept the new base instead of the provider's original cached identity.
  const parentBefore = capabilityParentSnapshot(scratch);
  requireProof(await fixedRefusal(() => p.cleanupWorkspaceAllocation(request), [scratch, ownField(workspace, "id")!, ownField(workspace, "recoveryToken")!]));
  requireProof(capabilityParentSnapshot(scratch) === parentBefore);
}

function capabilityParentSnapshot(directory: string): string {
  const info = lstatSync(directory, { bigint: true });
  return createHash("sha256").update(snapshot(directory))
    .update(["dev", "ino", "mode", "uid", "gid", "mtimeNs", "ctimeNs"].map((key) => String(ownField(info, key))).join(":"))
    .digest("hex");
}


/** T6 and the resolution reach control use the public cleanup operation in a real process. The
 * preparer binds Core's authority-selected target and closes its handle; it never repairs paths.
 */
async function provePreparationCapability(f: AllocationFixture, cacheState: "fresh" | "cached", moveBase: boolean): Promise<void> {
  const baseDir = ownField(f, "baseDir")!, scratch = ownField(f, "scratch")!, request = ownField(f, "request")!;
  const bound = barrier(), release = barrier();
  let preparations = 0, returnedPreparation = false, reentrantRefused = false;
  const cleaner = provider(f, { workspaceRemovalPreparation: async (target) => {
    const handle = await deadline(bindContainerWorkspaceRemovalTarget(target));
    try {
      preparations += 1;
      requireProof(ownField(target, "reason") === "cleanup-recovery" && ownField(target, "location") === "root");
      // Preserve active-lifetime protection as well as the ownership policy selected for this operation.
      reentrantRefused = await fixedRefusal(() => cleaner.cleanupWorkspaceAllocation(request), [scratch, baseDir]);
      requireProof(reentrantRefused);
      bound.release();
      await deadline(release.wait);
    } finally { await deadline(handle.close()); }
    returnedPreparation = true;
  } });
  const creator = cacheState === "cached" ? cleaner : provider(f);
  const workspace = await deadline(creator.createAllocatedWorkspace(request, { files: { "one.txt": "fixture" } }));
  const root = ownField(workspace, "rootDir")!, id = ownField(workspace, "id")!, token = ownField(workspace, "recoveryToken")!;
  const marker = path.join(baseDir, ".omega-container-workspace-ownership", `${createHash("sha256").update(id).digest("hex")}.json`);
  const beforeCache = ownField(cleaner, "deletionCapabilityPromise");
  requireProof((cacheState === "fresh") === (beforeCache === undefined));
  let provisioning = 0, existingBeforePreparation = 0, existingAfterPreparation = 0;
  // This observer is on the central resolver, not just the top-level cleanup probe: ANY accidental
  // ordinary assertion in a callback/owner check/ledger/fs revalidation records provisioning here.
  const pending = withWorkspaceCapabilityResolutionObserver((mode) => {
    if (mode === "provisioning") provisioning += 1;
    else if (returnedPreparation) existingAfterPreparation += 1;
    else existingBeforePreparation += 1;
  }, () => moveBase
    ? fixedRefusal(() => cleaner.cleanupWorkspaceAllocation(request), [scratch, root, id, token])
    : deadline(cleaner.cleanupWorkspaceAllocation(request), 30_000).then((outcome) => exactAbsence(outcome, ownField(request, "allocationKey")!))
  ).then((ok) => ok, () => false);
  let parentBefore = "";
  try {
    await deadline(bound.wait);
    requireProof(preparations === 1 && reentrantRefused && !returnedPreparation);
    if (moveBase) {
      renameSync(baseDir, path.join(scratch, "retained-base"));
      parentBefore = preparationParentSnapshot(scratch);
      requireProof(!existsSync(baseDir));
    }
  } finally { release.release(); }
  requireProof(await deadline(pending, 30_000));
  requireProof(returnedPreparation && provisioning === 0 && existingBeforePreparation > 0 && existingAfterPreparation > 0);
  requireProof(ownField(cleaner, "deletionCapabilityPromise") === beforeCache);
  if (moveBase) {
    requireProof(!existsSync(baseDir) && preparationParentSnapshot(scratch) === parentBefore);
    return;
  }
  const calls = runtimeCalls(f).split("\n").filter(Boolean);
  requireProof(!existsSync(root) && !existsSync(marker) && calls.includes("ps") &&
    calls.every((call) => call === "ps" || call === "--version" || call === "version")); // It lists, and asks which runtime this is.
  // The ordinary cache is still empty after a FULL successful fresh-provider cleanup, not merely an
  // unknown-key probe. A later ordinary operation must independently provision, as a positive control.
  if (cacheState === "fresh") {
    renameSync(baseDir, path.join(scratch, "retained-base"));
    const retainedBefore = preparationParentSnapshot(path.join(scratch, "retained-base"));
    let ordinaryResolutions = 0;
    const next = await withWorkspaceCapabilityResolutionObserver((mode) => {
      if (mode === "provisioning") ordinaryResolutions += 1;
    }, () => deadline(cleaner.createAllocatedWorkspace({ ...request, allocationKey: "ordinary-after-cleanup" })));
    requireProof(ordinaryResolutions > 0 && ownField(cleaner, "deletionCapabilityPromise") !== undefined && existsSync(ownField(next, "rootDir")!));
    requireProof(preparationParentSnapshot(path.join(scratch, "retained-base")) === retainedBefore);
  }
}

/** Include each retained inode's ownership, permissions, bytes and mutation times (never read-induced atime). */
function preparationParentSnapshot(directory: string): string {
  const hash = createHash("sha256");
  const visit = (entry: string): void => {
    const info = lstatSync(entry, { bigint: true });
    hash.update(path.relative(directory, entry)).update(
      ["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"].map((key) => String(ownField(info, key))).join(":"));
    if (info.isSymbolicLink()) { hash.update(readlinkSync(entry)); return; }
    if (info.isFile()) { hash.update(readFileSync(entry)); return; }
    if (info.isDirectory()) for (const name of readdirSync(entry).sort()) visit(path.join(entry, name));
  };
  visit(directory);
  return hash.digest("hex");
}

void main().catch(() => { process.exitCode = 2; });
