// Society members run at the same time in one workdir, each in a local sandbox of its own, so the
// harness opts each member's sandbox into a private temp directory (`tempDirectory: "private"`).
// A single-agent task keeps core's default, a private temp directory of its own since lead ruling 295
// (before it, the host's temp variables). A sandbox the harness builds records `tempDirectory: "private"`
// in its sandbox identity when its temp directory is private, so a single agent's identity says private or
// shared (lead ruling 19:4x); a sandbox from `sandboxFor` stays the host's and records no choice. The
// commands are real (the harness `shell` tool in a real LocalSandbox); only core's society engine is
// replaced, by one that runs two members at once, and the model is scripted.
//
// Every scratch directory here, the host's TMPDIR that the members' private directories are made in
// included, is under one root of this file's own in the repository's .omega/tmp (git ignores it), not
// in the OS temp directory, so these tests create nothing in the developer's temp directory.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, OmegaExecutionCompositionAttestation } from "@omega/core";

/** Roots whose harness-built sandbox gets `tempDirectory: "shared"`, as core's default built it before ruling 295. */
const sharedSandboxRoots = vi.hoisted(() => new Set<string>());

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    createSandbox: vi.fn((policy?: Parameters<typeof actual.createSandbox>[0]) =>
      policy?.mode === "local" && sharedSandboxRoots.has(policy.root ?? "")
        ? new actual.LocalSandbox({ ...policy, tempDirectory: "shared" })
        : actual.createSandbox(policy)),
    // Two members of one wave, started together, as core's engine dispatches independent subtasks.
    runSociety: vi.fn(async (_goal: string, _candidates: unknown, _policy: unknown, options: {
      readonly workerExecutor: (input: Record<string, unknown>) => Promise<string>;
    }) => {
      const outputs = await Promise.all(["subtask-1", "subtask-2"].map((subtaskId, index) => options.workerExecutor({
        subtaskId,
        objective: `Record your temp directory (${subtaskId}).`,
        assignee: `harness:member-${index + 1}`,
        societyId: "harness-society-temp",
        meshInbox: "",
        context: { dependencyContext: "" }
      })));
      return { mergedArtifact: outputs.join("\n"), trace: { events: [] } };
    })
  };
});

// Imported after the mock, so the harness's society route reaches the two-member engine above.
const { createHarnessAgent } = await import("./create-harness-agent.js");
const { leanProfile } = await import("./profiles.js");
const { LocalSandbox, SANDBOX_TEMP_DIRECTORY_PREFIX } = await import("@omega/core");

/**
 * `composition.sandbox.identityHash` pins (the lean profile, the harness's own local sandbox, no isolated verifier):
 * - a flat-society member's, `{ mode, hostSuppliedSandboxFactory, isolatedVerifierAttemptAvailable,
 *   tempDirectory: "private" }`, as recorded since members got a private temp directory, kept as it is;
 * - a default single-agent attempt's since lead ruling 19:4x: the same fields, since its sandbox has core's
 *   private default, so it equals a member's (the society is told apart by its society declaration);
 * - a single-agent attempt's whose temp directory is shared, as every attempt's was before `tempDirectory`
 *   existed: archived attestations carry it, and a shared sandbox the harness builds still records it;
 * - an attempt whose sandbox the host supplies through `sandboxFor` (a local sandbox, as in the last test).
 *
 * Only `sandbox.identityHash` is pinned; other composition fields hash executable source (the runtime class,
 * the tools' `execute`, the provider, the sandbox factory) and so move with unrelated edits.
 */
const FLAT_SOCIETY_MEMBER_SANDBOX_IDENTITY_HASH = "0080226bf616e307d5fcae2537198b0abf2ac0e96ed66d39f03795809224d447";
const DEFAULT_SINGLE_AGENT_SANDBOX_IDENTITY_HASH = "0080226bf616e307d5fcae2537198b0abf2ac0e96ed66d39f03795809224d447";
const SHARED_SINGLE_AGENT_SANDBOX_IDENTITY_HASH = "feb62df2e48531bce5e28e3d465c153c4f24fed94f42b8f2b910a9e3d2731779";
const HOST_SUPPLIED_SANDBOX_IDENTITY_HASH = "aae7b7fdebe36381d12feff7b559203a29148e6da955b8530d0f1692eb63f413";

/** Each conversation: one `shell` call that appends the command's TMPDIR to tmpdirs.txt, then "Done.". */
const recordTmpdir: ModelProvider = {
  id: "scripted-tmpdir",
  supports: ["text"],
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.messages.some((message) => message.role === "tool")) return { content: "Done." };
    return {
      content: "Recording the temp directory.",
      toolCalls: [{ id: "tmpdir", name: "shell", arguments: { command: 'printf "%s\\n" "$TMPDIR" >> tmpdirs.txt' } }]
    };
  }
};

const SCRATCH_BASE = fileURLToPath(new URL("../../../../.omega/tmp/", import.meta.url));
let fileRoot = "";
const cleanup: string[] = [];
const saved = new Map<string, string | undefined>();
beforeAll(() => {
  mkdirSync(SCRATCH_BASE, { recursive: true });
  fileRoot = mkdtempSync(join(SCRATCH_BASE, "harness-temp-"));
});
afterAll(() => {
  if (fileRoot !== "") rmSync(fileRoot, { recursive: true, force: true });
});
afterEach(() => {
  sharedSandboxRoots.clear();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch(label: string): string {
  const directory = mkdtempSync(join(fileRoot, `${label}-`));
  cleanup.push(directory);
  return directory;
}

function setHostEnv(name: string, value: string): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  process.env[name] = value;
}

/** The host's TMPDIR, and on Linux an XDG_RUNTIME_DIR, so the runtime-directory rule does not apply. */
function hostTemp(): string {
  const host = scratch("host");
  setHostEnv("TMPDIR", host);
  if (process.platform === "linux" && !process.env.XDG_RUNTIME_DIR) setHostEnv("XDG_RUNTIME_DIR", scratch("runtime"));
  return host;
}

function recorded(workdir: string): string[] {
  return readFileSync(join(workdir, "tmpdirs.txt"), "utf8").trim().split("\n");
}

/** Each conversation: one `shell` call that appends the command's TMPDIR and working directory to places.txt. */
const recordPlace: ModelProvider = {
  id: "scripted-place",
  supports: ["text"],
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.messages.some((message) => message.role === "tool")) return { content: "Done." };
    return {
      content: "Recording where the command ran.",
      toolCalls: [{ id: "place", name: "shell", arguments: { command: 'printf "%s|%s\\n" "$TMPDIR" "$(pwd -P)" >> places.txt' } }]
    };
  }
};

/** Each command's `[TMPDIR, working directory]`, as recorded in places.txt. */
function places(workdir: string): Array<readonly [string, string]> {
  return readFileSync(join(workdir, "places.txt"), "utf8").trim().split("\n").map((line) => {
    const [tmp, cwd] = line.split("|");
    return [tmp!, cwd!] as const;
  });
}

/** An attestation's sandbox identity hash. Only a canonical attestation carries a composition. */
function sandboxIdentityHash(attestation: OmegaExecutionCompositionAttestation | undefined): string | undefined {
  return attestation?.canonicality === "canonical" ? attestation.composition.sandbox.identityHash : undefined;
}

describe("createHarnessAgent temp directories", () => {
  it.skipIf(process.platform === "win32")("gives each society member's sandbox its own temp directory, deleted when the member ends", async () => {
    const host = hostTemp();
    const workdir = scratch("society");
    const handle = createHarnessAgent({ profile: { ...leanProfile(), society: {} }, provider: recordTmpdir, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "society-temp", goal: "Record temp directories.", workdir });
    expect(result.status, result.error).toBe("completed");

    const directories = recorded(workdir);
    expect(directories).toHaveLength(2);
    expect(new Set(directories).size).toBe(2);
    for (const directory of directories) {
      expect(basename(directory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
      expect(join(directory, "..")).toBe(host);
      expect(existsSync(directory)).toBe(false);
    }

    // A member's private temp directory is part of its composition identity, recorded as it was before lead
    // ruling 19:4x, so a member does not compare as an attempt whose temp directory is shared. The society
    // result carries the member attestations because the bench does not persist transcriptRef.
    const members = result.societyMemberExecutionCompositionAttestations ?? [];
    expect(members).toHaveLength(2);
    expect(members.map(sandboxIdentityHash)).toEqual([FLAT_SOCIETY_MEMBER_SANDBOX_IDENTITY_HASH, FLAT_SOCIETY_MEMBER_SANDBOX_IDENTITY_HASH]);
    expect(FLAT_SOCIETY_MEMBER_SANDBOX_IDENTITY_HASH).not.toBe(SHARED_SINGLE_AGENT_SANDBOX_IDENTITY_HASH);
  }, 60_000);

  it.skipIf(process.platform === "win32")("gives a single-agent task core's default temp directory and records it in its sandbox identity", async () => {
    const host = hostTemp();
    const workdir = scratch("single");
    const handle = createHarnessAgent({ profile: leanProfile(), provider: recordTmpdir, sandboxKind: "local" });
    const result = await handle.runTask({ taskId: "single-temp", goal: "Record the temp directory.", workdir });
    expect(result.status, result.error).toBe("completed");
    // Core's default since lead ruling 295 is a private directory under the host's TMPDIR (it was the host's TMPDIR).
    const [directory, ...rest] = recorded(workdir);
    expect(rest).toEqual([]);
    expect(basename(directory!).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(join(directory!, "..")).toBe(host);
    // The identity says private (lead ruling 19:4x): it is no longer the archived hash of a shared temp directory.
    expect(sandboxIdentityHash(result.executionCompositionAttestation)).toBe(DEFAULT_SINGLE_AGENT_SANDBOX_IDENTITY_HASH);
  }, 60_000);

  it.skipIf(process.platform === "win32")("gives a private and a shared single-agent sandbox different sandbox identities", async () => {
    const host = hostTemp();
    const privateWorkdir = scratch("single-private");
    const privateRun = await createHarnessAgent({ profile: leanProfile(), provider: recordTmpdir, sandboxKind: "local" })
      .runTask({ taskId: "single-private", goal: "Record the temp directory.", workdir: privateWorkdir });
    expect(privateRun.status, privateRun.error).toBe("completed");
    // The harness's own sandbox for this workdir is built with `tempDirectory: "shared"`, the host's temp variables.
    const sharedWorkdir = scratch("single-shared");
    sharedSandboxRoots.add(sharedWorkdir);
    const sharedRun = await createHarnessAgent({ profile: leanProfile(), provider: recordTmpdir, sandboxKind: "local" })
      .runTask({ taskId: "single-shared", goal: "Record the temp directory.", workdir: sharedWorkdir });
    expect(sharedRun.status, sharedRun.error).toBe("completed");
    expect(recorded(sharedWorkdir)).toEqual([host]);
    expect(join(recorded(privateWorkdir)[0]!, "..")).toBe(host);

    const privateHash = sandboxIdentityHash(privateRun.executionCompositionAttestation);
    const sharedHash = sandboxIdentityHash(sharedRun.executionCompositionAttestation);
    expect(privateHash).toBe(DEFAULT_SINGLE_AGENT_SANDBOX_IDENTITY_HASH);
    expect(sharedHash).toBe(SHARED_SINGLE_AGENT_SANDBOX_IDENTITY_HASH);
    expect(privateHash).not.toBe(sharedHash);
  }, 60_000);

  // Lead ruling 369 Q-1: a private single agent and a flat-society member may share sandbox identity 0080226b only if
  // nothing keys shared state on it. Every consumer of the identity hash is listed in the lane report; the identity is
  // an attestation fact only, folded into the composition fingerprint with the society declaration. This runs a single
  // agent, then a flat society, with the same harness options otherwise: each command must run in its own task's
  // workdir with a temp directory of its own sandbox (no sandbox, workspace or temp directory looked up by identity),
  // and the compositions must differ, so nothing keyed on a composition can take one for the other.
  it.skipIf(process.platform === "win32")("gives a private single agent and a flat-society member the same sandbox identity, never the same workspace, temp directory or composition", async () => {
    hostTemp();
    const singleWorkdir = scratch("q1-single");
    const single = await createHarnessAgent({ profile: leanProfile(), provider: recordPlace, sandboxKind: "local" })
      .runTask({ taskId: "q1-single", goal: "Record where the command ran.", workdir: singleWorkdir });
    expect(single.status, single.error).toBe("completed");
    const societyWorkdir = scratch("q1-society");
    const society = await createHarnessAgent({ profile: { ...leanProfile(), society: {} }, provider: recordPlace, sandboxKind: "local" })
      .runTask({ taskId: "q1-society", goal: "Record where the commands ran.", workdir: societyWorkdir });
    expect(society.status, society.error).toBe("completed");

    const singleAttestation = single.executionCompositionAttestation;
    const members = society.societyMemberExecutionCompositionAttestations ?? [];
    expect(members).toHaveLength(2);
    const singleHash = sandboxIdentityHash(singleAttestation);
    expect(singleHash).toBe(DEFAULT_SINGLE_AGENT_SANDBOX_IDENTITY_HASH);
    expect(members.map(sandboxIdentityHash)).toEqual([singleHash, singleHash]);

    // Never the same workspace or temp directory: each command ran in its own task's workdir, in a private
    // directory of its own sandbox, and each directory went when its run ended.
    const singlePlaces = places(singleWorkdir);
    const memberPlaces = places(societyWorkdir);
    expect(singlePlaces).toHaveLength(1);
    expect(memberPlaces).toHaveLength(2);
    expect(singlePlaces[0]![1]).toBe(realpathSync(singleWorkdir));
    expect(memberPlaces.map(([, cwd]) => cwd)).toEqual([realpathSync(societyWorkdir), realpathSync(societyWorkdir)]);
    expect(realpathSync(singleWorkdir)).not.toBe(realpathSync(societyWorkdir));
    const temps = [...singlePlaces, ...memberPlaces].map(([tmp]) => tmp);
    expect(new Set(temps).size).toBe(3);
    for (const directory of temps) {
      expect(basename(directory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
      expect(existsSync(directory)).toBe(false);
    }

    // Never the same composition: the society declaration tells them apart, and the fingerprint hashes it.
    const composition = (attestation: OmegaExecutionCompositionAttestation | undefined) =>
      attestation?.canonicality === "canonical" ? attestation : undefined;
    const singleCanonical = composition(singleAttestation);
    expect(singleCanonical).toBeDefined();
    for (const member of members) {
      const memberCanonical = composition(member);
      expect(memberCanonical).toBeDefined();
      expect(memberCanonical!.composition.society.declarationHash).not.toBe(singleCanonical!.composition.society.declarationHash);
      expect(memberCanonical!.compositionFingerprint).not.toBe(singleCanonical!.compositionFingerprint);
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")("records no temp-directory choice for society members whose sandbox the host supplies", async () => {
    const host = hostTemp();
    // The host's sandbox, built as the harness builds its default one; with "shared" it keeps the host's temp variables.
    const sandboxFor = (_task: unknown, root: string) => new LocalSandbox({ mode: "local", root, inheritEnv: true, tempDirectory: "shared" });
    const workdir = scratch("society-host-sandbox");
    const society = await createHarnessAgent({ profile: { ...leanProfile(), society: {} }, provider: recordTmpdir, sandboxFor })
      .runTask({ taskId: "society-host-sandbox", goal: "Record temp directories.", workdir });
    expect(society.status, society.error).toBe("completed");
    expect(recorded(workdir)).toEqual([host, host]);

    const single = await createHarnessAgent({ profile: leanProfile(), provider: recordTmpdir, sandboxFor })
      .runTask({ taskId: "single-host-sandbox", goal: "Record the temp directory.", workdir: scratch("single-host-sandbox") });
    const singleHash = sandboxIdentityHash(single.executionCompositionAttestation);
    expect(singleHash).toBe(HOST_SUPPLIED_SANDBOX_IDENTITY_HASH);
    expect((society.societyMemberExecutionCompositionAttestations ?? []).map(sandboxIdentityHash)).toEqual([singleHash, singleHash]);
  }, 60_000);
});
