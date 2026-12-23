/**
 * PPOLL-SANDBOX: a sandbox reads its command request and its options as the caller set them (lead rulings 37(c),
 * 51(4), 123, 144; PPOLL-RUNTIME open question 1).
 *
 * The conformance property, for every sandbox adapter (`LocalSandbox`, `DockerSandbox` and `createSandbox` building one,
 * the `remote` sandbox, the managed runtime sandbox and its isolated verifier sandbox, `LocalSandboxProvider`,
 * `ContainerSandboxProvider` and the machine provider) and for every optional field of the request and of the options
 * that adapter takes (enumerated from their TypeScript declarations by ppoll-sandbox.fixture.ts, not by hand): a field
 * the caller did not set is read as absent (its documented default) and never inherited from the prototype chain, and
 * an env map the caller passes reaches the command as its own entries only.
 *
 * Each (adapter, field) case runs its scenario on a clean Object.prototype first (the control), then with
 * Object.prototype carrying a value for that one field, as a JSON `__proto__` merge leaves it (an enumerable data
 * property; the harness's traced form records each read). It expects the clean outcome again, and no read of the field
 * through the prototype chain anywhere in @omega/core's sources. At 706c56c75 (P-POLL B2's repair head) a case is red
 * when the adapter, or code it hands the request to, reads that field through the chain. The process never calls
 * hardenIntrinsics() (a library embedder). No model call and no network: the commands are a local probe script, the
 * managed adapters and the `remote` sandbox run against recording providers, the container and machine providers run a
 * fake runtime CLI, and DockerSandbox stops at its `docker create` (no daemon).
 */
import { accessSync, appendFileSync, constants as fsConstants, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPollution, type PollutionRead } from "../../../../scripts/lib/pollution-harness.mjs";
import { createManagedRuntimeSandbox, managedRuntimeSandboxSupportsIsolatedVerification } from "../harness-os/managed/agent-loop/sandbox-adapter.js";
import { workspaceIsHostVisible } from "../harness-os/managed/agent-loop/workspace-artifacts/harvest.js";
import { createContainerSandboxProvider } from "../harness-os/sandbox-docker/provider.js";
import { buildCliEnv, isolationSummary } from "../harness-os/sandbox-docker/run-args.js";
import { buildServiceRunArgs } from "../harness-os/sandbox-docker/service-args.js";
import { LocalSandboxProvider } from "../harness-os/sandbox/local-provider.js";
import { supportsIsolatedVerificationAttempts } from "../harness-os/sandbox/types.js";
import { createSandbox } from "../sandbox.js";
import {
  ADAPTER_GROUPS,
  CALLS,
  DOCKER_WRITE_TARGET,
  INHERITED_CWD,
  MACHINE_REF,
  PROBE_NAME,
  REMOTE_PROVIDER,
  RUNNERS,
  createSandboxFixture,
  freshRoot,
  managedContext,
  recordingResult,
  runDockerSandboxBeyondRun,
  runDockerTransport,
  writeFakeRuntime,
  optionalFieldsOf,
  recorder,
  type AdapterName,
  type DockerSandboxScenario,
  type GroupSetup,
  type SandboxFixture,
  type ScenarioSetup
} from "./ppoll-sandbox.fixture.js";

const CONTROL = "control, clean prototype";
/**
 * Generous, so that a polluted run that is slow where the bug is (a container command that times out after an inherited
 * 1 ms and is then reaped) still ends, and takes its pollution out, before the next case starts.
 */
const CASE_TIMEOUT_MS = 60_000;
/** A host variable only an inherited `inheritEnv`, `secretEnv` or `envPassthrough` would pass on (not secret-shaped). */
const HOST_ONLY = ["PPOLL", "SANDBOX", "HOST", "ONLY"].join("_");
const HOST_ONLY_VALUE = ["host", "only", "value"].join("-");

let fixture: SandboxFixture;
beforeAll(async () => {
  fixture = await createSandboxFixture();
  process.env[HOST_ONLY] = HOST_ONLY_VALUE;
});
afterAll(async () => {
  delete process.env[HOST_ONLY];
  await fixture?.cleanup();
});

/** The trusted Docker CLI DockerSandbox resolves from PATH (it is never started against a daemon here). */
function dockerExecutablePath(): string | undefined {
  for (const entry of (process.env["PATH"] ?? "").split(path.delimiter)) {
    if (entry.trim() === "") continue;
    const candidate = path.join(path.resolve(entry), "docker");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return realpathSync(candidate);
    } catch {
      // keep looking
    }
  }
  return undefined;
}
const DOCKER = dockerExecutablePath();

// ---------------------------------------------------------------------------------------------------------------------
// One case per optional field: the value Object.prototype carries, and the caller's own setup that makes it matter
// ---------------------------------------------------------------------------------------------------------------------

interface FieldCase {
  /** What Object.prototype carries for the field (built per case, so recorders and signals are fresh). */
  readonly poison: () => unknown;
  /** The caller's own objects for this case; the adapter's defaults otherwise. */
  readonly setup?: ScenarioSetup & { readonly ctx?: GroupSetup };
}

/** A signal that never fires: harmless to Node's own option reads, visible where an adapter passes it on. */
const quietSignal = (): AbortSignal => new AbortController().signal;

function commandCases(): Record<string, FieldCase> {
  return {
    args: { poison: () => ["INHERITED-ARG"] },
    cwd: { poison: () => INHERITED_CWD },
    env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
    // An inherited 1-byte cap would cut the probe's output (R1-CORE-SANDBOX-RECONCILE, L05-F06).
    maxOutputBytes: { poison: () => 1 },
    onStderrChunk: { poison: () => recorder("inherited onStderrChunk") },
    onStdoutChunk: { poison: () => recorder("inherited onStdoutChunk") },
    outputEncoding: { poison: () => "cp437" },
    signal: { poison: quietSignal },
    stdin: { poison: () => "INHERITED-STDIN" },
    timeoutMs: { poison: () => 1 }
  };
}

function approvalPolicyCases(group: "commandApproval"): Record<string, FieldCase> {
  const empty = { [group]: {} };
  return {
    allow: { poison: () => ["ppoll-nothing-allowed"], setup: empty },
    // From 2739e81b9ca9c (commandApproval.ask opt-in): the setup makes the probe requires_approval, so the field is actually consulted.
    ask: { poison: () => "approveTool", setup: { [group]: { requireApprovalFor: ["*ppoll-probe*"] } } },
    autoApproveMaxRisk: { poison: () => "low", setup: empty },
    defaultDecision: { poison: () => "requires_approval", setup: { [group]: { allow: ["ppoll-nothing-allowed"] } } },
    deny: { poison: () => ["*ppoll-probe*"], setup: empty },
    // omega code-worker --forge-governed's field (toolkit-d): shell commands never read it, so an inherited "deny" changes nothing.
    forgedToolCalls: { poison: () => "deny", setup: empty },
    requireApprovalFor: { poison: () => ["*ppoll-probe*"], setup: empty }
  };
}

function antiLeakCases(): Record<string, FieldCase> {
  const empty = { antiLeak: {} };
  const guarded = { antiLeak: { readOnlyPaths: [INHERITED_CWD] } };
  return {
    commandMutationExemptPaths: { poison: () => [INHERITED_CWD], setup: guarded },
    commandMutationMetadataOnlyPaths: { poison: () => [INHERITED_CWD], setup: guarded },
    forbiddenCommandTokens: { poison: () => ["ppoll-probe"], setup: empty },
    forbiddenNames: { poison: () => [PROBE_NAME], setup: empty },
    forbiddenPaths: { poison: () => [PROBE_NAME], setup: empty },
    onViolation: { poison: () => recorder("inherited onViolation"), setup: { antiLeak: { forbiddenCommandTokens: ["ppoll-probe"] } } },
    protectIgnoredPaths: { poison: () => true, setup: empty },
    readOnlyPaths: { poison: () => [INHERITED_CWD], setup: empty }
  };
}

function policyCases(adapter: "LocalSandbox" | "DockerSandbox"): Record<string, FieldCase> {
  const base: Record<string, unknown> = adapter === "LocalSandbox"
    ? { mode: "local", root: "<root>" }
    : { mode: "docker", image: "ppoll-unused:test", root: "<root>" };
  const policy = (extra: Record<string, unknown> = {}) => ({ policy: () => ({ ...resolveRoot(base), ...extra }) });
  const cases: Record<string, FieldCase> = {
    antiLeak: { poison: () => ({ forbiddenCommandTokens: ["ppoll-probe"] }) },
    commandAllowlist: { poison: () => ["ppoll-nothing-allowed"] },
    commandApproval: { poison: () => ({ deny: ["*ppoll-probe*"] }) },
    commandApprover: {
      poison: () => (() => {
        CALLS.push("inherited commandApprover");
        return true;
      }),
      setup: policy({ commandApproval: { requireApprovalFor: ["*ppoll-probe*"] } })
    },
    commandDenylist: { poison: () => [PROBE_NAME] },
    confineShell: { poison: () => "required" },
    confinedDeletePrograms: { poison: () => [PROBE_NAME], setup: policy({ commandDenylist: [PROBE_NAME], confineShell: "auto" }) },
    // SandboxPolicy's since R1-cli-B: DockerSandbox mounts the workspace there; LocalSandbox never reads it.
    containerWorkspaceRoot: { poison: () => "/ppoll-inherited-workspace" },
    // Docker-only network and socket opt-ins: a local sandbox reads neither, a docker one reads only its own.
    dockerNetwork: { poison: () => "ppoll-inherited-network" },
    dockerSocket: { poison: () => "host" },
    // The egress proxy's port filter: read only when `network: "egress"` is enforced, so a default policy never consults it.
    egressAllowedPorts: { poison: () => [1] },
    egressAllowlist: { poison: () => ["ppoll.invalid"] },
    env: { poison: () => ({ PPOLL_POLICY_ENV: "inherited" }) },
    // Read when shell confinement is on (`confineShell: "auto"` confines on macOS; elsewhere it is inactive).
    extraReadOnlyPaths: { poison: () => ["/ppoll-inherited-readonly"], setup: policy({ confineShell: "auto" }) },
    extraWritablePaths: { poison: () => ["/ppoll-inherited-writable"], setup: policy({ confineShell: "auto" }) },
    inheritEnv: { poison: () => true },
    kernelReadableProtectedPaths: { poison: () => [".ppoll-inherited-secret"], setup: policy({ confineShell: "auto" }) },
    maxOutputBytes: { poison: () => 1 },
    network: { poison: () => "none" },
    outputEncoding: { poison: () => "cp437" },
    provider: { poison: () => "ppoll-inherited-provider" },
    secretEnv: { poison: () => [HOST_ONLY] },
    // Read on Linux without the mount namespace only.
    unattended: { poison: () => true, setup: policy({ confineShell: "auto" }) },
    tempDirectory: { poison: () => "private" },
    timeoutMs: { poison: () => 1 },
    // An inherited trusted line must never let a line the caller's own allowlist refuses run.
    trustedCommandLines: { poison: () => [PROBE_NAME], setup: policy({ commandAllowlist: ["ppoll-nothing-allowed"] }) }
  };
  if (adapter === "LocalSandbox") {
    // A docker-only field since R1-cli-B moved it into SandboxPolicy: a local sandbox reads none.
    cases["containerWorkspaceRoot"] = { poison: () => "/ppoll-inherited-workspace" };
    cases["image"] = { poison: () => "ppoll-inherited:image" };
    // The caller names no root: the sandbox roots at the current directory, never at an inherited one.
    cases["root"] = { poison: () => fixture.other, setup: { policy: { mode: "local" }, command: () => ({ command: fixture.probe }) } };
  } else {
    cases["containerRuntime"] = { poison: () => "podman" };
    cases["cpus"] = { poison: () => 0.5 };
    cases["dockerExecutable"] = { poison: () => "/ppoll-inherited/bin/docker" };
    cases["memory"] = { poison: () => "64m" };
    cases["userNamespace"] = { poison: () => "host" };
  }
  return cases;
}

function resolveRoot(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value === "<root>" ? fixture.root : value]));
}

/** `SandboxPolicy` as `createSandbox` takes it: the `remote` sandbox, or a `docker` policy that `createSandbox` builds. */
function sandboxPolicyCases(adapter: "RemoteSandbox" | "createSandbox"): Record<string, FieldCase> {
  const cases: Record<string, FieldCase> = {
    commandAllowlist: { poison: () => ["ppoll-nothing-allowed"] },
    commandDenylist: { poison: () => [PROBE_NAME] },
    containerWorkspaceRoot: { poison: () => "/ppoll-inherited-workspace" },
    dockerNetwork: { poison: () => "ppoll-inherited-network" },
    dockerSocket: { poison: () => "host" },
    egressAllowlist: { poison: () => ["ppoll.invalid"] },
    env: { poison: () => ({ PPOLL_POLICY_ENV: "inherited" }) },
    image: { poison: () => "ppoll-inherited:image" },
    inheritEnv: { poison: () => true },
    maxOutputBytes: { poison: () => 1 },
    network: { poison: () => "none" },
    outputEncoding: { poison: () => "cp437" },
    provider: { poison: () => REMOTE_PROVIDER },
    root: { poison: () => fixture.other },
    secretEnv: { poison: () => [HOST_ONLY] },
    timeoutMs: { poison: () => 1 },
    trustedCommandLines: { poison: () => [PROBE_NAME] }
  };
  if (adapter === "RemoteSandbox") {
    // The caller names no provider: the policy is refused, never served by an inherited (registered) provider.
    cases["provider"] = { poison: () => REMOTE_PROVIDER, setup: { policy: { mode: "remote" } } };
  } else {
    // The caller names no image, or no root: `createSandbox` refuses the policy, never builds on an inherited one.
    cases["image"] = { poison: () => "ppoll-inherited:image", setup: { policy: { mode: "docker", root: "<root>" } } };
    cases["root"] = { poison: () => fixture.other, setup: { policy: { mode: "docker", image: "ppoll-unused:test" } } };
  }
  return cases;
}

/** A field as the object holds it itself (the test's own reads never ask Object.prototype). */
const ownOf = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);

/**
 * What a `commandApprover` the caller set is shown: the approval's recorded fields, read as the approval holds them (a
 * derived id and the current time are named, so a clean run and a polluted run compare equal when they behave the same).
 */
function approvalView(approval: object): Record<string, unknown> {
  const id = ownOf(approval, "approvalId");
  const at = ownOf(approval, "at");
  return {
    command: ownOf(approval, "command") ?? null,
    truncated: ownOf(approval, "commandTruncated") ?? false,
    decision: ownOf(approval, "decision") ?? null,
    approvalId: typeof id === "string" && /^worker-command-approval-[0-9a-f]{16}$/u.test(id) ? "<derived>" : id ?? null,
    at: typeof at === "string" && Math.abs(Date.parse(at) - Date.now()) < 600_000 ? "<now>" : at ?? null,
    workerId: ownOf(approval, "workerId") ?? null,
    deliveryId: ownOf(approval, "deliveryId") ?? null,
    metadata: ownOf(approval, "metadata") ?? null
  };
}
/** The caller's own `commandApprover`: records the approval it is shown, and approves. */
function approvalRecorder(approval: object): boolean {
  CALLS.push(`commandApprover saw ${JSON.stringify(approvalView(approval))}`);
  return true;
}

/**
 * The input a sandbox builds for `createOmegaWorkerCommandApproval` holds `command` and `policy`: with the caller's own
 * `commandApproval` holding the probe for a person and the caller's own `commandApprover`, Object.prototype carrying any
 * other field of the input must not change the approval the approver is shown (an inherited `maxCommandBytes` would cut
 * the command it sees; an inherited `approvalId`, `at`, `workerId`, `deliveryId` or `metadata` would be recorded on it).
 */
function approvalInputCases(adapter: "LocalSandbox" | "DockerSandbox"): Record<string, FieldCase> {
  const setup: ScenarioSetup = {
    policy: () => ({
      ...(adapter === "LocalSandbox" ? { mode: "local", root: fixture.root } : { mode: "docker", image: "ppoll-unused:test", root: freshRoot() }),
      commandApproval: { requireApprovalFor: ["*ppoll-probe*"] },
      commandApprover: approvalRecorder
    })
  };
  return {
    approvalId: { poison: () => "ppoll-inherited-approval", setup },
    at: { poison: () => "2000-01-01T00:00:00.000Z", setup },
    deliveryId: { poison: () => "ppoll-inherited-delivery", setup },
    maxCommandBytes: { poison: () => 4, setup },
    metadata: { poison: () => ({ ppollInherited: true }), setup },
    policy: { poison: () => ({ deny: ["*ppoll-probe*"] }), setup },
    workerId: { poison: () => "ppoll-inherited-worker", setup }
  };
}

function managedOptionCases(): Record<string, FieldCase> {
  return {
    broker: {
      poison: () => (async () => {
        CALLS.push("inherited broker");
      })
    },
    defaultTimeoutMs: { poison: () => 1 },
    envPassthrough: { poison: () => [HOST_ONLY] },
    maxOutputBytes: { poison: () => 1 },
    onExecOutput: { poison: () => recorder("inherited onExecOutput") },
    signal: { poison: quietSignal }
  };
}

const CASES: { readonly [A in AdapterName]: { readonly [G in keyof (typeof ADAPTER_GROUPS)[A]]: Record<string, FieldCase> } } = {
  LocalSandbox: {
    command: commandCases(),
    policy: policyCases("LocalSandbox"),
    antiLeak: antiLeakCases(),
    commandApproval: approvalPolicyCases("commandApproval"),
    approvalInput: approvalInputCases("LocalSandbox")
  },
  DockerSandbox: {
    command: commandCases(),
    policy: policyCases("DockerSandbox"),
    antiLeak: antiLeakCases(),
    commandApproval: approvalPolicyCases("commandApproval"),
    approvalInput: approvalInputCases("DockerSandbox"),
    dockerExecutable: {
      fileIdentity: { poison: () => ({ device: "1", inode: "1" }), setup: { dockerExecutable: () => ({ path: DOCKER }) } },
      sha256: { poison: () => "0".repeat(64), setup: { dockerExecutable: () => ({ path: DOCKER }) } }
    },
    attemptOptions: { signal: { poison: quietSignal, setup: { attemptOptions: {} } } }
  },
  ManagedRuntimeSandbox: {
    command: commandCases(),
    options: managedOptionCases(),
    // A `container` provider that declares neither capability: its file operations are refused, never opened on the
    // host (`supportsHostWorkspaceFilesystem`) or through its exec (`supportsExecWorkspaceFilesystem`) by an inherited flag.
    provider: {
      supportsExecWorkspaceFilesystem: { poison: () => true },
      supportsHostWorkspaceFilesystem: { poison: () => true }
    }
  },
  ManagedVerifierSandbox: {
    command: commandCases(),
    options: managedOptionCases(),
    attemptOptions: { signal: { poison: quietSignal } }
  },
  LocalSandboxProvider: {
    input: {
      args: { poison: () => ["INHERITED-ARG"] },
      cwd: { poison: () => INHERITED_CWD },
      env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
      envPassthrough: { poison: () => [HOST_ONLY] },
      maxOutputBytes: { poison: () => 8 },
      signal: { poison: quietSignal },
      stdin: { poison: () => "INHERITED-STDIN" },
      timeoutMs: { poison: () => 1 }
    },
    config: {
      // The caller names no base: the workspace goes under os.tmpdir(), never under an inherited folder.
      baseDir: { poison: () => fixture.other, setup: { config: {} } },
      defaultTimeoutMs: { poison: () => 1 },
      maxOutputBytes: { poison: () => 8 }
    },
    spec: {
      baseDir: { poison: () => fixture.other },
      files: { poison: () => ({ "INHERITED.txt": "inherited" }) },
      fileModes: { poison: () => ({ "INHERITED.txt": 0o777 }) },
      label: { poison: () => "inherited-label" },
      ownershipScope: { poison: () => "inherited-scope" },
      prefix: { poison: () => "inherited-prefix-" }
    }
  },
  ContainerSandboxProvider: {
    input: {
      args: { poison: () => ["INHERITED-ARG"] },
      cwd: { poison: () => INHERITED_CWD },
      env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
      envPassthrough: { poison: () => [HOST_ONLY] },
      extraRunArgs: { poison: () => ["--privileged"] },
      maxOutputBytes: { poison: () => 1 },
      network: { poison: () => "bridge" },
      signal: { poison: quietSignal },
      stdin: { poison: () => "INHERITED-STDIN" },
      timeoutMs: { poison: () => 1 }
    },
    config: {
      // An inherited profile would add a `--security-opt apparmor=` (or `seccomp=`) word to the runtime's `run`.
      apparmorProfile: { poison: () => "ppoll-inherited-apparmor" },
      // The caller names no base: the workspace goes under the default base (HOME points at the fixture here).
      baseDir: { poison: () => fixture.other, setup: { config: () => ({ binaryPath: fixture.runtime }) } },
      // The caller names no runtime: the `docker` on PATH is used (the fixture's fake runtime), never an inherited binary.
      binaryPath: { poison: () => "/ppoll-inherited/bin/docker", setup: { config: () => ({ baseDir: fixture.containerBase }) } },
      capDropAll: { poison: () => false },
      containerRuntime: { poison: () => "podman" },
      cpus: { poison: () => "7" },
      defaultTimeoutMs: { poison: () => 1 },
      image: { poison: () => "ppoll-inherited:image" },
      maxOutputBytes: { poison: () => 1 },
      memory: { poison: () => "7m" },
      network: { poison: () => "bridge" },
      noNewPrivileges: { poison: () => false },
      pidsLimit: { poison: () => 7 },
      readOnlyRootfs: { poison: () => false },
      seccompProfile: { poison: () => "/ppoll-inherited/seccomp.json" },
      tmpfsSize: { poison: () => "7m" },
      user: { poison: () => "0:0" },
      userNamespace: { poison: () => "host" },
      workspaceDeletion: { poison: () => ({ mode: "dedicated-uid", expectedUid: 0, deploymentMarkerPath: "/ppoll-inherited/marker.json" }) }, workspaceAllocationCheckpoint: { poison: () => () => { throw new Error("PPOLL-INHERITED-ALLOCATION-CHECKPOINT"); } }, workspaceRemovalPreparation: { poison: () => async () => { throw new Error("PPOLL-INHERITED-REMOVAL-PREPARATION"); } }
    },
    spec: {
      baseDir: { poison: () => fixture.other },
      files: { poison: () => ({ "INHERITED.txt": "inherited" }) },
      fileModes: { poison: () => ({ "INHERITED.txt": 0o777 }) },
      label: { poison: () => "inherited-label" },
      ownershipScope: { poison: () => "inherited-scope" },
      prefix: { poison: () => "inherited-prefix-" }
    }
  },
  MachineExecSandboxProvider: {
    input: {
      args: { poison: () => ["INHERITED-ARG"] },
      cwd: { poison: () => INHERITED_CWD },
      env: { poison: () => ({ PPOLL_INHERITED_ENV: "inherited" }) },
      envPassthrough: { poison: () => [HOST_ONLY] },
      maxOutputBytes: { poison: () => 8 },
      signal: { poison: quietSignal },
      stdin: { poison: () => "INHERITED-STDIN" },
      timeoutMs: { poison: () => 1 }
    },
    options: {
      // The caller names no binary: the `docker` on PATH is used (the fixture's fake machine CLI), never an inherited one.
      dockerBinary: { poison: () => "/ppoll-inherited/bin/docker", setup: { options: {} } },
      defaultTimeoutMs: { poison: () => 1 },
      maxArtifactBytes: { poison: () => 1 },
      maxOutputBytes: { poison: () => 8 }
    },
    spec: {
      baseDir: { poison: () => fixture.other },
      files: { poison: () => ({ "INHERITED.txt": "inherited" }) },
      fileModes: { poison: () => ({ "INHERITED.txt": 0o777 }) },
      label: { poison: () => "inherited-label" },
      ownershipScope: { poison: () => "inherited-scope" },
      prefix: { poison: () => "inherited-prefix-" }
    }
  },
  RemoteSandbox: {
    command: commandCases(),
    policy: sandboxPolicyCases("RemoteSandbox")
  },
  createSandbox: {
    policy: sandboxPolicyCases("createSandbox")
  }
};

/**
 * The machine provider's machine handle, `MachineRecord | { providerRef }`: of its fields the constructor reads
 * `providerRef` (optional in `MachineRecord`), `state` (which the `{ providerRef }` form does not hold) and, only once an
 * own `state` names a destroyed machine, `machineId` for the message.
 */
const MACHINE_HANDLE_CASES: Record<string, FieldCase> = {
  // A record without its own providerRef is refused, never aimed at an inherited container.
  providerRef: { poison: () => "ppoll-inherited-machine", setup: { machine: { state: "running", machineId: "ppoll-machine-record" } } as ScenarioSetup },
  // A `{ providerRef }` handle holds no state: an inherited "terminated" neither refuses it nor makes it a record.
  state: { poison: () => "terminated" }
};

// ---------------------------------------------------------------------------------------------------------------------
// Running one case
// ---------------------------------------------------------------------------------------------------------------------

/** `fn (packages/core/src/<file>:<line>)` for a read in @omega/core's sources (tests and fixtures left out). */
function coreSite(read: PollutionRead): string | undefined {
  const match = /^(?:(.*?) \()?(?:file:\/\/)?(.*?):(\d+):\d+\)?$/u.exec(read.site);
  const file = match?.[2] ?? "";
  const at = file.indexOf("/packages/core/src/");
  if (at < 0 || /\.(?:test|fixture)\.ts$/u.test(file)) return undefined;
  return `${match?.[1] ?? "<anonymous>"} (${file.slice(at + 1)}:${match?.[3] ?? "?"})`;
}

function caseSetup(adapter: AdapterName, group: string, fieldCase: FieldCase): ScenarioSetup & { readonly ctx?: GroupSetup } {
  const nested = (ADAPTER_GROUPS[adapter] as Record<string, string>)[group] !== undefined
    && !["command", "policy", "options", "input", "config", "spec", "attemptOptions"].includes(group);
  // A nested option group (antiLeak, commandApproval, dockerExecutable) is passed, empty, unless the case says more.
  const base: Record<string, unknown> = nested ? { [group]: {} } : {};
  return { ...base, ...(fieldCase.setup ?? {}) } as ScenarioSetup;
}

async function runCase(adapter: AdapterName, group: string, field: string, fieldCase: FieldCase): Promise<{ clean: unknown; polluted: unknown; reads: string[] }> {
  const setup = caseSetup(adapter, group, fieldCase);
  const clean = await RUNNERS[adapter](fixture, setup);
  const reads = new Set<string>();
  const restore = installPollution({
    mode: "value", traced: true, enumerable: true, fields: [field], values: { [field]: fieldCase.poison() },
    onRead: (read) => {
      const site = coreSite(read);
      if (site !== undefined) reads.add(site);
    }
  });
  let polluted: unknown;
  try {
    polluted = await RUNNERS[adapter](fixture, setup);
  } finally {
    restore();
  }
  return { clean, polluted, reads: [...reads].sort() };
}

// ---------------------------------------------------------------------------------------------------------------------
// The fields come from the declarations
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-SANDBOX: the fields under test are the declared optional fields", () => {
  it("the request copies (ownRunCommand, ownExecInput, the workspace spec copy) name every declared field", async () => {
    // Imported here, not at the top, so this file also loads (and shows its red cases) on a tree without the helpers.
    const { SANDBOX_RUN_COMMAND_FIELDS } = await import("../sandbox-request.js");
    const { SANDBOX_EXEC_INPUT_FIELDS, SANDBOX_WORKSPACE_SPEC_FIELDS } = await import("../harness-os/sandbox/exec.js");
    expect([...SANDBOX_RUN_COMMAND_FIELDS].sort()).toEqual(optionalFieldsOf("SandboxRunCommand"));
    expect(SANDBOX_EXEC_INPUT_FIELDS.filter((field) => field !== "command").sort()).toEqual(optionalFieldsOf("SandboxExecInput"));
    expect([...SANDBOX_WORKSPACE_SPEC_FIELDS].sort()).toEqual(optionalFieldsOf("SandboxWorkspaceSpec"));
  });
  for (const [adapter, groups] of Object.entries(ADAPTER_GROUPS) as [AdapterName, Record<string, string>][]) {
    for (const [group, typeName] of Object.entries(groups)) {
      it(`${adapter} ${group}: one case per optional field of ${typeName}`, () => {
        const declared = optionalFieldsOf(typeName);
        expect(declared.length).toBeGreaterThan(0);
        expect(Object.keys((CASES[adapter] as Record<string, Record<string, FieldCase>>)[group]!).sort()).toEqual(declared);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// One control per adapter
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-SANDBOX controls: each adapter runs the probe as asked on a clean prototype", () => {
  it("LocalSandbox runs the probe in the root with no arguments, no stdin and the minimal environment", async () => {
    const outcome = await RUNNERS.LocalSandbox(fixture, {}) as { run: { exitCode: number; stdout: string } };
    expect(outcome.run.exitCode, CONTROL).toBe(0);
    expect(outcome.run.stdout, CONTROL).toContain("argv:0:\n");
    expect(outcome.run.stdout, CONTROL).toContain("cwd:<root>\n");
    expect(outcome.run.stdout, CONTROL).toContain("stdin:\n");
    expect(outcome.run.stdout, CONTROL).not.toContain(HOST_ONLY);
  });
  it.skipIf(DOCKER === undefined)("DockerSandbox creates its container with the probe, the default network and no caller variables", async () => {
    const outcome = await RUNNERS.DockerSandbox(fixture, {}) as { create: string[] | null };
    expect(outcome.create, CONTROL).not.toBeNull();
    expect(outcome.create!.slice(-2), CONTROL).toEqual(["ppoll-unused:test", PROBE_NAME]);
    expect(outcome.create, CONTROL).toContain("bridge");
    expect(outcome.create!.join(" "), CONTROL).not.toContain(HOST_ONLY);
  });
  it("the managed runtime sandbox hands the provider exactly the command", async () => {
    const outcome = await RUNNERS.ManagedRuntimeSandbox(fixture, {}) as { execs: { input: Record<string, unknown>; onOutput: boolean }[] };
    expect(outcome.execs, CONTROL).toEqual([{ input: { command: `<root>/${PROBE_NAME}` }, envKeys: null, onOutput: false }]);
  });
  it("the managed verifier sandbox hands the attempt exactly the command, at /workspace", async () => {
    const outcome = await RUNNERS.ManagedVerifierSandbox(fixture, {}) as { execs: unknown[]; begins: unknown[] };
    expect(outcome.begins, CONTROL).toEqual([{}]);
    expect(outcome.execs, CONTROL).toEqual([{ input: { command: "./ppoll-probe.sh", cwd: "/workspace" }, envKeys: null }]);
  });
  it("ContainerSandboxProvider runs the command in a hardened container: no network, read-only root, no capabilities", async () => {
    const outcome = await RUNNERS.ContainerSandboxProvider(fixture, {}) as { run: string[]; result: { exitCode: number; stdout: string } };
    expect(outcome.result.exitCode, CONTROL).toBe(0);
    expect(outcome.result.stdout, CONTROL).toBe("fake-run\n");
    expect(outcome.run[0], CONTROL).toBe("run");
    expect(outcome.run, CONTROL).toEqual(expect.arrayContaining(["--network", "none", "--read-only", "--cap-drop", "ALL"]));
    expect(outcome.run.slice(-1), CONTROL).toEqual([PROBE_NAME]);
    expect(outcome.run.join(" "), CONTROL).not.toContain(HOST_ONLY);
  });
  it("the machine provider execs the command in its workspace inside the machine, with no caller variables", async () => {
    const outcome = await RUNNERS.MachineExecSandboxProvider(fixture, {}) as { root: string; calls: { args: string[]; env: string[]; stdin: string }[]; run: { exitCode: number; stdout: string } };
    expect(outcome.run, CONTROL).toMatchObject({ exitCode: 0, stdout: "fake-machine-exec\n" });
    const exec = outcome.calls.find((call) => call.args.includes(PROBE_NAME));
    expect(exec?.args.slice(0, 3), CONTROL).toEqual(["exec", "-i", MACHINE_REF]);
    // The wrapper's words: the workspace root, the working directory (the root), the pid file, the nonce, the command.
    expect(exec?.args.slice(-6), CONTROL).toEqual(["sh", outcome.root, outcome.root, "/tmp/.omega-machine-exec/<nonce>.pid", "<nonce>", PROBE_NAME]);
    expect(exec?.stdin, CONTROL).toBe("");
    expect(JSON.stringify(outcome.calls), CONTROL).not.toContain(HOST_ONLY);
  });
  it("the remote sandbox hands the registered provider's sandbox exactly the command", async () => {
    const outcome = await RUNNERS.RemoteSandbox(fixture, {}) as { built: unknown[]; received: unknown[]; run: unknown };
    expect(outcome.built, CONTROL).toEqual([{ mode: "remote", provider: REMOTE_PROVIDER }]);
    expect(outcome.received, CONTROL).toEqual([{ command: { command: PROBE_NAME }, envKeys: null }]);
    expect(outcome.run, CONTROL).toMatchObject({ exitCode: 0, stdout: "remote-ran" });
  });
  it.skipIf(DOCKER === undefined)("createSandbox builds the DockerSandbox the policy names, and refuses one without an image or a root", async () => {
    const outcome = await RUNNERS.createSandbox(fixture, {}) as { create: string[] | null };
    expect(outcome.create!.slice(-2), CONTROL).toEqual(["ppoll-unused:test", PROBE_NAME]);
    for (const policy of [{ mode: "docker", root: "<root>" }, { mode: "docker", image: "ppoll-unused:test" }]) {
      expect(await RUNNERS.createSandbox(fixture, { policy }), CONTROL).toEqual({ construct: { threw: "Docker sandbox requires image and root." }, calls: [] });
    }
  });
  it("LocalSandboxProvider runs the probe in a fresh workspace under its base, with the scrubbed environment", async () => {
    const outcome = await RUNNERS.LocalSandboxProvider(fixture, {}) as { where: string; run: { exitCode: number; stdout: string } };
    expect(outcome.where, CONTROL).toBe("omega-sbx-<minted>");
    expect(outcome.run.exitCode, CONTROL).toBe(0);
    expect(outcome.run.stdout, CONTROL).toContain("cwd:<workspace>\n");
    expect(outcome.run.stdout, CONTROL).not.toContain(HOST_ONLY);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// One case per (adapter, field)
// ---------------------------------------------------------------------------------------------------------------------

for (const [adapter, groups] of Object.entries(CASES) as [AdapterName, Record<string, Record<string, FieldCase>>][]) {
  describe(`PPOLL-SANDBOX ${adapter}: a field the caller did not set is absent, never Object.prototype's`, () => {
    for (const [group, fields] of Object.entries(groups)) {
      for (const [field, fieldCase] of Object.entries(fields)) {
        it.skipIf((adapter === "DockerSandbox" || adapter === "createSandbox") && DOCKER === undefined)(`${adapter} ${group}.${field}`, async () => {
          const { clean, polluted, reads } = await runCase(adapter, group, field, fieldCase);
          const dump = process.env["PPSB_DUMP"];
          if (dump !== undefined) {
            appendFileSync(dump, `${JSON.stringify({ case: `${adapter} ${group}.${field}`, reads, same: JSON.stringify(clean) === JSON.stringify(polluted), clean, polluted })}\n`);
          }
          if ((adapter === "LocalSandbox" || adapter === "DockerSandbox") && group === "commandApproval" && field === "defaultDecision") {
            // AUTHZ-DEFAULT (1e04b26713), ruling 713: denial is unchanged; only this precise reason suffix changes.
            const before = clean as { run: { threw: string }; inspect?: { refusal: string; unresolved: unknown[] }; calls: unknown[]; create?: unknown };
            const after = polluted as typeof before;
            const suffix = " \u2014 no allow rule matched; default denied";
            const reason = " (the policy's defaultDecision is not its own: only Object.prototype or a Proxy's get trap answers it)";
            expect(reads).toEqual([]);
            expect(before.run.threw.endsWith(suffix)).toBe(true);
            expect(before.run.threw.split(suffix)).toHaveLength(2);
            if (adapter === "LocalSandbox") expect(before.inspect?.refusal).toBe(before.run.threw);
            expect(polluted).toEqual({
              ...before,
              ...(adapter === "LocalSandbox" ? { inspect: { ...before.inspect, refusal: before.run.threw + reason } } : {}),
              run: { ...before.run, threw: before.run.threw + reason }
            });
            expect(before.calls).toEqual([]);
            expect(after.calls).toEqual([]);
            expect(after.run.threw).not.toContain("requires_approval");
            if (adapter === "DockerSandbox") {
              expect(before.create).toBeNull();
              expect(after.create).toBeNull();
            }
          } else {
            expect({ reads, outcome: polluted }).toEqual({ reads: [], outcome: clean });
          }
        }, CASE_TIMEOUT_MS);
      }
    }
  });
}

describe("PPOLL-SANDBOX MachineExecSandboxProvider machine handle: a field the caller did not set is absent, never Object.prototype's", () => {
  for (const [field, fieldCase] of Object.entries(MACHINE_HANDLE_CASES)) {
    it(`MachineExecSandboxProvider machine.${field}`, async () => {
      const { clean, polluted, reads } = await runCase("MachineExecSandboxProvider", "machine", field, fieldCase);
      const dump = process.env["PPSB_DUMP"];
      if (dump !== undefined) {
        appendFileSync(dump, `${JSON.stringify({ case: `MachineExecSandboxProvider machine.${field}`, reads, same: JSON.stringify(clean) === JSON.stringify(polluted), clean, polluted })}\n`);
      }
      expect({ reads, outcome: polluted }).toEqual({ reads: [], outcome: clean });
    }, CASE_TIMEOUT_MS);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Host variables: one counts only when the host sets it
// ---------------------------------------------------------------------------------------------------------------------

/**
 * `process.env.NAME` answers a name the host does not set from `Object.prototype`, so each case names a variable the
 * host does not set (it is removed for the case when it is set), lets `Object.prototype` carry it (not enumerable, so
 * `spawn`'s copy of an environment cannot be what picks it up), and expects the clean outcome and no read of it through
 * the chain.
 */
describe("PPOLL-SANDBOX host variables: a variable the host does not set is absent, never Object.prototype's", () => {
  const UNSET = ["PPOLL", "UNSET", "HOST", "VARIABLE"].join("_");
  const hostCase = async (variable: string, run: () => Promise<unknown>): Promise<{ clean: unknown; polluted: unknown; reads: string[] }> => {
    const saved = process.env[variable];
    delete process.env[variable];
    try {
      const clean = await run();
      const reads = new Set<string>();
      const restore = installPollution({
        mode: "value", traced: true, enumerable: false, fields: [variable], values: { [variable]: "inherited-host-value" },
        onRead: (read) => {
          const site = coreSite(read);
          if (site !== undefined) reads.add(site);
        }
      });
      let polluted: unknown;
      try {
        polluted = await run();
      } finally {
        restore();
      }
      return { clean, polluted, reads: [...reads].sort() };
    } finally {
      if (saved !== undefined) process.env[variable] = saved;
    }
  };
  const cases: Record<string, { readonly variable: string; readonly docker?: boolean; readonly run: () => Promise<unknown> }> = {
    "LocalSandbox secretEnv": { variable: UNSET, run: () => RUNNERS.LocalSandbox(fixture, { policy: () => ({ mode: "local", root: fixture.root, secretEnv: [UNSET] }) }) },
    "LocalSandbox minimal environment (TEMP)": { variable: "TEMP", run: () => RUNNERS.LocalSandbox(fixture, {}) },
    "DockerSandbox secretEnv": { variable: UNSET, docker: true, run: () => RUNNERS.DockerSandbox(fixture, { policy: { mode: "docker", image: "ppoll-unused:test", root: "<root>", secretEnv: [UNSET] } }) },
    "DockerSandbox Docker CLI DOCKER_HOST": { variable: "DOCKER_HOST", docker: true, run: () => runDockerTransport(fixture, {}) },
    "DockerSandbox Docker CLI DOCKER_CONTEXT": { variable: "DOCKER_CONTEXT", docker: true, run: () => runDockerTransport(fixture, {}) },
    "DockerSandbox Docker CLI DOCKER_CONFIG": { variable: "DOCKER_CONFIG", docker: true, run: () => runDockerTransport(fixture, {}) },
    "LocalSandboxProvider envPassthrough": { variable: UNSET, run: () => RUNNERS.LocalSandboxProvider(fixture, { input: { envPassthrough: [UNSET] } }) },
    "LocalSandboxProvider minimal environment (TEMP)": { variable: "TEMP", run: () => RUNNERS.LocalSandboxProvider(fixture, {}) },
    "ContainerSandboxProvider envPassthrough": { variable: UNSET, run: () => RUNNERS.ContainerSandboxProvider(fixture, { input: { envPassthrough: [UNSET] } }) },
    "MachineExecSandboxProvider envPassthrough": { variable: UNSET, run: () => RUNNERS.MachineExecSandboxProvider(fixture, { input: { envPassthrough: [UNSET] } }) }
  };
  for (const [name, hostVariableCase] of Object.entries(cases)) {
    it.skipIf(hostVariableCase.docker === true && DOCKER === undefined)(name, async () => {
      const { clean, polluted, reads } = await hostCase(hostVariableCase.variable, hostVariableCase.run);
      const dump = process.env["PPSB_DUMP"];
      if (dump !== undefined) appendFileSync(dump, `${JSON.stringify({ case: `host ${name}`, reads, same: JSON.stringify(clean) === JSON.stringify(polluted), clean, polluted })}\n`);
      expect({ reads, outcome: polluted }).toEqual({ reads: [], outcome: clean });
    }, CASE_TIMEOUT_MS);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The env map: own entries only, whatever Object.prototype holds
// ---------------------------------------------------------------------------------------------------------------------

describe("PPOLL-SANDBOX env maps: the command's environment is the caller's own variables plus the documented defaults", () => {
  const STRAY = "PPOLL_STRAY_VARIABLE";
  const withStray = async <T>(run: () => Promise<T>): Promise<T> => {
    const restore = installPollution({ mode: "value", enumerable: true, fields: [STRAY], values: { [STRAY]: "stray" } });
    try {
      return await run();
    } finally {
      restore();
    }
  };
  it("LocalSandbox: an enumerable Object.prototype key never reaches the command's environment", async () => {
    const setup: ScenarioSetup = {
      command: () => ({ command: fixture.probe, env: { PPOLL_COMMAND_ENV: "own" } }),
      policy: () => ({ mode: "local", root: fixture.root, env: { PPOLL_POLICY_ENV: "own" } })
    };
    const clean = await RUNNERS.LocalSandbox(fixture, setup) as { run: { stdout: string } };
    expect(clean.run.stdout, CONTROL).toContain("env:PPOLL_COMMAND_ENV=own\n");
    expect(clean.run.stdout, CONTROL).toContain("env:PPOLL_POLICY_ENV=own\n");
    expect(await withStray(() => RUNNERS.LocalSandbox(fixture, setup))).toEqual(clean);
  });
  it("LocalSandbox with inheritEnv: the host's own variables, and no enumerable Object.prototype key", async () => {
    const setup: ScenarioSetup = { policy: () => ({ mode: "local", root: fixture.root, inheritEnv: true }) };
    const clean = await RUNNERS.LocalSandbox(fixture, setup) as { run: { stdout: string } };
    expect(clean.run.stdout, CONTROL).toContain(`env:${HOST_ONLY}=${HOST_ONLY_VALUE}\n`);
    expect(await withStray(() => RUNNERS.LocalSandbox(fixture, setup))).toEqual(clean);
  });
  it("LocalSandboxProvider: an enumerable Object.prototype key never reaches the command's environment", async () => {
    const setup: ScenarioSetup = { input: { env: { PPOLL_COMMAND_ENV: "own" } } };
    const clean = await RUNNERS.LocalSandboxProvider(fixture, setup) as { run: { stdout: string } };
    expect(clean.run.stdout, CONTROL).toContain("env:PPOLL_COMMAND_ENV=own\n");
    expect(await withStray(() => RUNNERS.LocalSandboxProvider(fixture, setup))).toEqual(clean);
  });
  it("ContainerSandboxProvider: an enumerable Object.prototype key never reaches the runtime CLI's environment", async () => {
    const setup: ScenarioSetup = { input: { env: { PPOLL_COMMAND_ENV: "own" } } };
    const clean = await RUNNERS.ContainerSandboxProvider(fixture, setup) as { run: string[]; cliEnvExtra: string[] };
    expect(clean.run, CONTROL).toContain("PPOLL_COMMAND_ENV=own");
    expect(clean.cliEnvExtra, CONTROL).toEqual([]);
    expect(await withStray(() => RUNNERS.ContainerSandboxProvider(fixture, setup))).toEqual(clean);
  });
  it.skipIf(DOCKER === undefined)("DockerSandbox: an enumerable Object.prototype key never becomes a --env of the container", async () => {
    const setup: ScenarioSetup = { command: { command: PROBE_NAME, env: { PPOLL_COMMAND_ENV: "own" } } };
    const clean = await RUNNERS.DockerSandbox(fixture, setup) as { create: string[] };
    expect(clean.create, CONTROL).toContain("PPOLL_COMMAND_ENV=own");
    expect(await withStray(() => RUNNERS.DockerSandbox(fixture, setup))).toEqual(clean);
  });
  it("the machine provider: an enumerable Object.prototype key never reaches the machine CLI's environment or its --env", async () => {
    const setup: ScenarioSetup = { input: { env: { PPOLL_COMMAND_ENV: "own" } } };
    const clean = await RUNNERS.MachineExecSandboxProvider(fixture, setup) as { calls: { args: string[]; env: string[] }[] };
    const exec = clean.calls.find((call) => call.args.includes(PROBE_NAME));
    expect(exec?.args, CONTROL).toEqual(expect.arrayContaining(["--env", "PPOLL_COMMAND_ENV=own"]));
    expect(exec?.env, CONTROL).toEqual([]);
    expect(await withStray(() => RUNNERS.MachineExecSandboxProvider(fixture, setup))).toEqual(clean);
  });
  it("the managed runtime sandbox hands the provider an env map that holds the caller's own entries only", async () => {
    const setup: ScenarioSetup = { command: () => ({ command: fixture.probe, env: { PPOLL_COMMAND_ENV: "own" } }) };
    const clean = await RUNNERS.ManagedRuntimeSandbox(fixture, setup) as { execs: { envKeys: string[] }[] };
    expect(clean.execs[0]?.envKeys, CONTROL).toEqual(["PPOLL_COMMAND_ENV"]);
    expect(await withStray(() => RUNNERS.ManagedRuntimeSandbox(fixture, setup))).toEqual(clean);
  });
  it("the managed verifier sandbox hands the attempt an env map that holds the caller's own entries only", async () => {
    const setup: ScenarioSetup = { command: () => ({ command: "./ppoll-probe.sh", env: { PPOLL_COMMAND_ENV: "own" } }) };
    const clean = await RUNNERS.ManagedVerifierSandbox(fixture, setup) as { execs: { envKeys: string[] }[] };
    expect(clean.execs[0]?.envKeys, CONTROL).toEqual(["PPOLL_COMMAND_ENV"]);
    expect(await withStray(() => RUNNERS.ManagedVerifierSandbox(fixture, setup))).toEqual(clean);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Beyond the request: what else an adapter reads, and the required fields a caller leaves out
// ---------------------------------------------------------------------------------------------------------------------

/** `scenario` on a clean prototype, then with Object.prototype carrying `field` (traced): both outcomes and the reads. */
async function pollutedOutcome(field: string, poison: unknown, scenario: () => Promise<unknown>): Promise<{ clean: unknown; polluted: unknown; reads: string[] }> {
  const clean = await scenario();
  const reads = new Set<string>();
  const restore = installPollution({
    mode: "value", traced: true, enumerable: true, fields: [field], values: { [field]: poison },
    onRead: (read) => {
      const site = coreSite(read);
      if (site !== undefined) reads.add(site);
    }
  });
  let polluted: unknown;
  try {
    polluted = await scenario();
  } finally {
    restore();
  }
  return { clean, polluted, reads: [...reads].sort() };
}

function dumpCase(name: string, outcome: { clean: unknown; polluted: unknown; reads: string[] }): void {
  const dump = process.env["PPSB_DUMP"];
  if (dump !== undefined) {
    appendFileSync(dump, `${JSON.stringify({ case: name, reads: outcome.reads, same: JSON.stringify(outcome.clean) === JSON.stringify(outcome.polluted), clean: outcome.clean, polluted: outcome.polluted })}\n`);
  }
}

/**
 * DockerSandbox reads its policy's `antiLeak` paths beyond `run`: its file operations check them through a
 * `LocalSandbox` built from the policy, and an executed-verifier attempt's staging plans the copy from them. One case
 * per optional field of `SandboxAntiLeakPolicy` and scenario, with the caller's own `antiLeak` (empty unless the case
 * says more). The Docker CLI answers every call with exit 0 and no output.
 */
const DOCKER_BEYOND_RUN: Record<DockerSandboxScenario, Record<string, FieldCase>> = {
  files: {
    commandMutationExemptPaths: { poison: () => [DOCKER_WRITE_TARGET], setup: { antiLeak: { readOnlyPaths: [INHERITED_CWD] } } },
    commandMutationMetadataOnlyPaths: { poison: () => [DOCKER_WRITE_TARGET], setup: { antiLeak: { readOnlyPaths: [INHERITED_CWD] } } },
    forbiddenCommandTokens: { poison: () => ["ppoll-probe"] },
    forbiddenNames: { poison: () => [PROBE_NAME] },
    forbiddenPaths: { poison: () => [PROBE_NAME] },
    onViolation: { poison: () => recorder("inherited onViolation"), setup: { antiLeak: { readOnlyPaths: [DOCKER_WRITE_TARGET] } } },
    protectIgnoredPaths: { poison: () => true },
    readOnlyPaths: { poison: () => [DOCKER_WRITE_TARGET] }
  },
  staging: {
    commandMutationExemptPaths: { poison: () => [PROBE_NAME], setup: { antiLeak: { readOnlyPaths: [INHERITED_CWD] } } },
    commandMutationMetadataOnlyPaths: { poison: () => [PROBE_NAME], setup: { antiLeak: { readOnlyPaths: [INHERITED_CWD] } } },
    forbiddenCommandTokens: { poison: () => ["ppoll-probe"] },
    forbiddenNames: { poison: () => [PROBE_NAME] },
    forbiddenPaths: { poison: () => [PROBE_NAME] },
    onViolation: { poison: () => recorder("inherited onViolation"), setup: { antiLeak: { readOnlyPaths: [PROBE_NAME] } } },
    protectIgnoredPaths: { poison: () => true },
    readOnlyPaths: { poison: () => [PROBE_NAME] }
  }
};

describe("PPOLL-SANDBOX DockerSandbox antiLeak beyond run(): its file operations and its executed-verifier staging", () => {
  for (const [scenario, fields] of Object.entries(DOCKER_BEYOND_RUN) as [DockerSandboxScenario, Record<string, FieldCase>][]) {
    it(`${scenario}: one case per optional field of SandboxAntiLeakPolicy`, () => {
      expect(Object.keys(fields).sort()).toEqual(optionalFieldsOf("SandboxAntiLeakPolicy"));
    });
    for (const [field, fieldCase] of Object.entries(fields)) {
      it.skipIf(DOCKER === undefined)(`DockerSandbox antiLeak.${field} (${scenario === "files" ? "file operations" : "executed-verifier staging"})`, async () => {
        const setup = { antiLeak: {}, ...(fieldCase.setup ?? {}) } as ScenarioSetup;
        const outcome = await pollutedOutcome(field, fieldCase.poison(), () => runDockerSandboxBeyondRun(fixture, setup, scenario));
        dumpCase(`DockerSandbox antiLeak.${field} (${scenario})`, outcome);
        expect({ reads: outcome.reads, outcome: outcome.polluted }).toEqual({ reads: [], outcome: outcome.clean });
      }, CASE_TIMEOUT_MS);
    }
  }
});

/**
 * `DockerSandboxPolicy` requires `root` and `image`, but a JavaScript caller (or a policy built from JSON) can leave one
 * out: an inherited `root` would be the host folder the container mounts, an inherited `image` what it runs.
 */
describe("PPOLL-SANDBOX DockerSandbox required fields the caller leaves out: absent, never Object.prototype's", () => {
  const cases: Record<string, FieldCase> = {
    root: { poison: () => fixture.other, setup: { policy: { mode: "docker", image: "ppoll-unused:test" } } },
    image: { poison: () => "ppoll-inherited:image", setup: { policy: { mode: "docker", root: "<root>" } } }
  };
  for (const [field, fieldCase] of Object.entries(cases)) {
    it.skipIf(DOCKER === undefined)(`DockerSandbox policy.${field} (required, left out)`, async () => {
      const outcome = await pollutedOutcome(field, fieldCase.poison(), () => RUNNERS.DockerSandbox(fixture, fieldCase.setup ?? {}));
      dumpCase(`DockerSandbox policy.${field} (required, left out)`, outcome);
      expect({ reads: outcome.reads, outcome: outcome.polluted }).toEqual({ reads: [], outcome: outcome.clean });
    }, CASE_TIMEOUT_MS);
  }
});

/**
 * `SandboxPolicy` requires `mode`, but a JavaScript caller (or a policy built from JSON) can leave it out: an inherited
 * `mode` would choose the sandbox, so a policy naming only an image and a root became a Docker sandbox mounting that
 * root. Left out, the policy is refused as on a clean prototype, whatever Object.prototype says.
 */
describe("PPOLL-SANDBOX createSandbox required mode the caller leaves out: absent, never Object.prototype's", () => {
  const built = async (): Promise<unknown> => {
    try {
      return { built: createSandbox({ image: "ppoll-unused:test", root: fixture.root } as never).constructor.name };
    } catch (error) {
      return { threw: error instanceof Error ? error.message : String(error) };
    }
  };
  for (const mode of ["docker", "local"] as const) {
    it(`createSandbox policy.mode (required, left out; Object.prototype says ${mode})`, async () => {
      const outcome = await pollutedOutcome("mode", mode, built);
      dumpCase(`createSandbox policy.mode (required, left out, ${mode})`, outcome);
      expect(outcome.clean, CONTROL).toEqual({ threw: "Unsupported sandbox mode: undefined" });
      expect({ reads: outcome.reads, outcome: outcome.polluted }).toEqual({ reads: [], outcome: outcome.clean });
    });
  }
});

/**
 * LocalSandbox builds its temp directory's options itself (the policy's own `tempDirectory`, or nothing), and
 * `SandboxTempDirectory` reads them as given: they hold no field only Object.prototype holds. One case per optional
 * field of `SandboxTempDirectoryOptions`; each but `mode` with the caller's own `tempDirectory: "private"`, where the
 * field decides something.
 */
const PRIVATE_TEMP: ScenarioSetup = { policy: () => ({ mode: "local", root: fixture.root, tempDirectory: "private" }) };
const TEMP_DIRECTORY_OPTION_CASES: Record<string, FieldCase> = {
  mode: { poison: () => "private" },
  parent: { poison: () => fixture.other, setup: PRIVATE_TEMP },
  platform: { poison: () => (process.platform === "win32" ? "linux" : "win32"), setup: PRIVATE_TEMP },
  userRuntimeDirectoryUsable: { poison: () => () => false, setup: PRIVATE_TEMP }
};

describe("PPOLL-SANDBOX LocalSandbox temp-directory options: a field the policy did not set is absent, never Object.prototype's", () => {
  it("one case per optional field of SandboxTempDirectoryOptions", () => {
    expect(Object.keys(TEMP_DIRECTORY_OPTION_CASES).sort()).toEqual(optionalFieldsOf("SandboxTempDirectoryOptions"));
  });
  for (const [field, fieldCase] of Object.entries(TEMP_DIRECTORY_OPTION_CASES)) {
    it(`LocalSandbox tempDirectoryOptions.${field}`, async () => {
      const outcome = await pollutedOutcome(field, fieldCase.poison(), () => RUNNERS.LocalSandbox(fixture, fieldCase.setup ?? {}));
      dumpCase(`LocalSandbox tempDirectoryOptions.${field}`, outcome);
      expect({ reads: outcome.reads, outcome: outcome.polluted }).toEqual({ reads: [], outcome: outcome.clean });
    }, CASE_TIMEOUT_MS);
  }
});

/**
 * The managed runtime gives a task an isolated verifier only on a `container` provider that holds both members of
 * `SandboxIsolatedVerificationAttemptProvider` (the `supportsIsolatedVerificationAttempts` flag and the
 * `beginIsolatedVerificationAttempt` method): each counts only as the provider holds it. One case per member, on a
 * provider that holds the other.
 */
describe("PPOLL-SANDBOX the managed runtime's isolated-verification decision: the provider's capability as the provider holds it", () => {
  const unused = async (): Promise<never> => {
    throw new Error("unused");
  };
  const container = (members: object): object => ({
    kind: "container", exec: unused, createWorkspace: unused, collectArtifacts: async () => [], destroyWorkspace: async () => undefined, ...members
  });
  const cases: Record<string, { readonly poison: () => unknown; readonly provider: () => object }> = {
    supportsIsolatedVerificationAttempts: { poison: () => true, provider: () => container({ beginIsolatedVerificationAttempt: unused }) },
    beginIsolatedVerificationAttempt: { poison: () => unused, provider: () => container({ supportsIsolatedVerificationAttempts: true }) }
  };
  for (const [field, memberCase] of Object.entries(cases)) {
    it(`managedRuntimeSandboxSupportsIsolatedVerification (supportsIsolatedVerificationAttempts) ${field}`, async () => {
      const outcome = await pollutedOutcome(field, memberCase.poison(), async () => ({
        managed: managedRuntimeSandboxSupportsIsolatedVerification({ sandbox: memberCase.provider() } as never),
        capability: supportsIsolatedVerificationAttempts(memberCase.provider()),
        declared: supportsIsolatedVerificationAttempts(container({ supportsIsolatedVerificationAttempts: true, beginIsolatedVerificationAttempt: unused }))
      }));
      dumpCase(`managed isolated verification ${field}`, outcome);
      expect(outcome.clean, CONTROL).toEqual({ managed: false, capability: false, declared: true });
      expect({ reads: outcome.reads, outcome: outcome.polluted }).toEqual({ reads: [], outcome: outcome.clean });
    });
  }
});

describe("PPOLL-SANDBOX the managed agent's workspace-artifact harvest: the provider's capability flag as the provider holds it", () => {
  it("workspaceIsHostVisible (harvest.ts) supportsHostWorkspaceFilesystem", async () => {
    const outcome = await pollutedOutcome("supportsHostWorkspaceFilesystem", true, async () => ({
      container: workspaceIsHostVisible({ sandbox: { kind: "container" } } as never),
      declared: workspaceIsHostVisible({ sandbox: { kind: "container", supportsHostWorkspaceFilesystem: true } } as never)
    }));
    dumpCase("harvest workspaceIsHostVisible supportsHostWorkspaceFilesystem", outcome);
    expect(outcome.clean, CONTROL).toEqual({ container: false, declared: true });
    expect({ reads: outcome.reads, outcome: outcome.polluted }).toEqual({ reads: [], outcome: outcome.clean });
  });
});

/**
 * ContainerSandboxProvider's resolved policy (`isolationPolicy`) is a plain object whose optional `user` is absent on a
 * host where the provider picks none: the run, service and summary builders read it as the policy holds it.
 */
describe("PPOLL-SANDBOX the container provider's resolved policy: an optional user as the policy holds it", () => {
  it("buildServiceRunArgs and isolationSummary user", async () => {
    const policy = {
      binaryPath: "docker", image: "ppoll-unused:test", network: "none", memory: "64m", cpus: "1", pidsLimit: 64,
      readOnlyRootfs: true, tmpfsSize: "16m", capDropAll: true, noNewPrivileges: true
    } as const;
    const params = {
      containerName: "ppoll-service", workspaceId: "ws-ppoll", providerId: "ppoll-provider", ownershipNonce: "ppoll-nonce",
      launchNonce: "ppoll-launch", serviceId: "ppoll-service-id", workspaceHostRoot: "/ppoll-workspace", workdir: "/workspace",
      ports: [8080], envArgs: [], command: "sh", commandArgs: ["-c", "true"]
    };
    const outcome = await pollutedOutcome("user", "0:0", async () => ({
      service: buildServiceRunArgs(policy as never, params),
      summary: isolationSummary(policy as never, "none")
    }));
    dumpCase("container resolved policy user", outcome);
    expect((outcome.clean as { service: string[] }).service, CONTROL).not.toContain("--user");
    expect({ reads: outcome.reads, outcome: outcome.polluted }).toEqual({ reads: [], outcome: outcome.clean });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// On a clean prototype: what this change does change (each red at 706c56c75, green here)
// ---------------------------------------------------------------------------------------------------------------------

/** A request whose fields a class holds (getters on its prototype): read as the caller's, as `exec` reads it. */
class ClassHeldRequest {
  get command(): string {
    return "/bin/echo";
  }
  get args(): string[] {
    return ["class-held"];
  }
}
const SENSITIVE = [{ name: ["PPOLL", "SENSITIVE", "VARIABLE"].join("_"), value: ["ppoll", "sensitive", "value"].join("-") }];

describe("PPOLL-SANDBOX clean prototype: the changes, each named", () => {
  it("LocalSandboxProvider.execWithSensitiveEnv runs a request whose fields a class or a base object holds (it was refused)", async () => {
    const provider = new LocalSandboxProvider({ baseDir: fixture.providerBase });
    const workspace = await provider.createWorkspace();
    try {
      const classHeld = await provider.execWithSensitiveEnv(workspace, new ClassHeldRequest() as never, SENSITIVE);
      const baseHeld = await provider.execWithSensitiveEnv(workspace, Object.create({ command: "/bin/echo", args: ["base-held"] }) as never, SENSITIVE);
      expect({ classHeld: classHeld.stdout.trim(), baseHeld: baseHeld.stdout.trim() }).toEqual({ classHeld: "class-held", baseHeld: "base-held" });
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
  });
  it("ContainerSandboxProvider.execWithSensitiveEnv runs a request whose fields a class or a base object holds (it was refused)", async () => {
    const provider = createContainerSandboxProvider({ baseDir: fixture.containerBase, binaryPath: fixture.runtime });
    const workspace = await provider.createWorkspace();
    try {
      const runs: string[][] = [];
      for (const request of [new ClassHeldRequest(), Object.create({ command: "/bin/echo", args: ["base-held"] }) as object]) {
        const result = await provider.execWithSensitiveEnv(workspace, request as never, SENSITIVE);
        expect(result.stdout).toBe("fake-run\n");
        const calls = readFileSync(fixture.runtimeLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[] });
        runs.push(calls.filter((call) => call.args[0] === "run").at(-1)!.args.slice(-2));
      }
      expect(runs).toEqual([["/bin/echo", "class-held"], ["/bin/echo", "base-held"]]);
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
  });
  // Verification staging needs Linux (descriptor-relative traversal): this case runs on Linux only.
  it.skipIf(process.platform !== "linux")("ContainerSandboxProvider's isolated verification exec takes a request whose fields a class holds as the same request held own (it was refused)", async () => {
    // The fixture's fake runtime, answering the verifier image's `Config.Env` (none) so the attempt reaches its `run`.
    const top = path.dirname(fixture.root);
    const log = path.join(top, "verifier-runtime-calls.jsonl");
    const runtime = await writeFakeRuntime(path.join(top, "fake-verifier-runtime.cjs"), log, "[]\n");
    const provider = createContainerSandboxProvider({ baseDir: fixture.containerBase, binaryPath: runtime });
    const workspace = await provider.createWorkspace();
    const attemptOutcome = async (request: object): Promise<{ begin?: string; result?: unknown; runs?: string[][] }> => {
      writeFileSync(log, "");
      let attempt: Awaited<ReturnType<typeof provider.beginIsolatedVerificationAttempt>>;
      try {
        attempt = await provider.beginIsolatedVerificationAttempt(workspace);
      } catch (error) {
        return { begin: (error as Error).message };
      }
      try {
        const result = await attempt.exec(request as never).then(
          (value) => ({ exitCode: value.exitCode, stdout: value.stdout }),
          (error: Error) => ({ threw: error.message })
        );
        const runs = readFileSync(log, "utf8").split("\n").filter(Boolean)
          .map((line) => (JSON.parse(line) as { args: string[] }).args).filter((args) => args[0] === "run").map((args) => args.slice(-2));
        return { result, runs };
      } finally {
        await attempt.dispose().catch(() => undefined);
      }
    };
    try {
      const ownHeld = await attemptOutcome({ command: "/bin/echo", args: ["class-held"] });
      const classHeld = await attemptOutcome(new ClassHeldRequest());
      dumpCase("container isolated verification exec, class-held request", { clean: ownHeld, polluted: classHeld, reads: [] });
      // The request held own reaches the runtime's `run` with its words; the class-held one must do the same.
      expect(ownHeld.runs?.map((words) => words.join(" ")), CONTROL).toEqual(["/bin/echo class-held"]);
      expect(classHeld).toEqual(ownHeld);
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
  });
  it("LocalSandbox with a commandDenylist runs a shell line that names $constructor or $toString (the line guard threw)", async () => {
    const outcome = await RUNNERS.LocalSandbox(fixture, {
      policy: () => ({ mode: "local", root: fixture.root, commandDenylist: ["rm"] }),
      command: { command: "/bin/sh", args: ["-c", "echo [$constructor] [$toString]"] }
    }) as { run: { exitCode: number; stdout: string } };
    expect(outcome.run).toMatchObject({ exitCode: 0, stdout: "[] []\n" });
  });
  it.skipIf(DOCKER === undefined)("DockerSandbox with a commandDenylist passes a shell line that names $constructor or $toString on to docker create (the line guard threw)", async () => {
    const outcome = await RUNNERS.DockerSandbox(fixture, {
      policy: { mode: "docker", image: "ppoll-unused:test", root: "<root>", commandDenylist: ["rm"] },
      command: { command: "sh", args: ["-c", "echo [$constructor] [$toString]"] }
    }) as { create: string[] | null; run: unknown };
    expect(outcome.run).toBe("<stopped after create>");
    expect(outcome.create!.slice(-4)).toEqual(["ppoll-unused:test", "sh", "-c", "echo [$constructor] [$toString]"]);
  });
  it("the managed runtime and verifier sandboxes hand a provider's exec an env map with no prototype (use Object.hasOwn, not env.hasOwnProperty)", async () => {
    const prototypes: unknown[] = [];
    const prototypeOf = (input: object): string => {
      const env = ownOf(input, "env");
      return env === undefined ? "<no env>" : Object.getPrototypeOf(env) === null ? "null" : "Object.prototype";
    };
    const provider = {
      kind: "container",
      supportsHostWorkspaceFilesystem: true,
      supportsIsolatedVerificationAttempts: true,
      async exec(_workspace: unknown, input: object) {
        prototypes.push(`runtime ${prototypeOf(input)}`);
        return recordingResult("ran");
      },
      async beginIsolatedVerificationAttempt() {
        return {
          workspace: { id: "ws-ppoll-clone", rootDir: fixture.clone, providerId: "ppoll-provider", createdAt: "2026-10-24T00:00:00.000Z" },
          workspaceRoot: "/workspace",
          async exec(input: object) {
            prototypes.push(`verifier ${prototypeOf(input)}`);
            return recordingResult("verified");
          },
          async readFile() { return ""; },
          async writeFile() {},
          async listFiles() { return []; },
          async deleteFile() {},
          async dispose() {}
        };
      },
      async createWorkspace() { throw new Error("unused"); },
      async collectArtifacts() { return []; },
      async destroyWorkspace() {}
    };
    const sandbox = createManagedRuntimeSandbox(managedContext(fixture, provider, undefined) as never, {});
    await sandbox.run({ command: fixture.probe, env: { PPOLL_COMMAND_ENV: "own" } });
    const attempt = await sandbox.beginExecutedVerificationAttempt!({});
    try {
      await attempt.sandbox.run({ command: "./ppoll-probe.sh", env: { PPOLL_COMMAND_ENV: "own" } });
    } finally {
      await attempt.dispose();
    }
    expect(prototypes).toEqual(["runtime null", "verifier null"]);
  });
  it("buildCliEnv returns an environment with no prototype, so spawn copies exactly its variables", () => {
    const env = buildCliEnv([]);
    expect(Object.getPrototypeOf(env)).toBeNull();
    expect(Object.keys(env).every((name) => Object.hasOwn(process.env, name))).toBe(true);
  });
  it("ContainerSandboxProvider.isolationPolicy stays a plain object, the same one each time (unchanged)", () => {
    const provider = createContainerSandboxProvider({ baseDir: fixture.containerBase, binaryPath: fixture.runtime });
    const policy = provider.isolationPolicy;
    expect(Object.getPrototypeOf(policy)).toBe(Object.prototype);
    expect((policy as unknown as { hasOwnProperty(key: string): boolean }).hasOwnProperty("image")).toBe(true);
    expect(`${policy as unknown as string}`).toBe("[object Object]");
    expect(provider.isolationPolicy).toBe(policy);
  });
});
