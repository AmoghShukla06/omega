/**
 * @module sandbox-remote
 *
 * `SandboxPolicy.mode: "remote"`: the sandbox is a machine somebody else hosts (E2B, Daytona, ...).
 * Core knows no vendor. A package that does (`@omega/sandbox-hosted-provider`) registers a factory
 * under a provider name; `createSandbox({ mode: "remote", provider })` returns a {@link RemoteSandbox}
 * that asks that factory for the real sandbox on first use, so the (async, paid) machine is created
 * only when something runs and never when a spec is merely built.
 */
import { capSandboxCommandResult, effectiveSandboxMaxOutputBytes } from "./sandbox-output-capture.js";
import type { DockerSandboxPolicy, LocalSandboxPolicy, SandboxAntiLeakPolicy } from "./sandbox.js";
import type { OmegaWorkerCommandApprovalPolicy } from "./worker-command-approval.js";
import type {
  Sandbox,
  SandboxCommandInspection,
  SandboxCommandResult,
  SandboxPolicy,
  SandboxRunCommand
} from "./types.js";

/**
 * The allow and deny list check applied to a command before it is sent to the machine. `createSandbox`
 * passes the one the local and Docker sandboxes use, so this module imports nothing from `sandbox.ts`.
 */
export type RemoteSandboxCommandCheck = (policy: SandboxPolicy, command: string) => void;

/**
 * The line-level checks a remote sandbox runs on the command text before any machine exists: `antiLeak.forbiddenCommandTokens`,
 * `antiLeak.forbiddenPaths` read as text, and `commandApproval` with `commandApprover` asked. `createSandbox` passes the one the
 * Docker sandbox uses (same checks, same order, same messages, `onViolation` fired as there). A refusal throws. `run` calls it
 * without `options`; {@link RemoteSandbox.inspectCommand} passes `{ ask: false, report: false }`.
 */
export type RemoteSandboxLinePreflight = (
  policy: SandboxPolicy,
  command: SandboxRunCommand,
  options?: RemoteSandboxLinePreflightOptions
) => void | RemoteSandboxLinePreflightResult | Promise<void | RemoteSandboxLinePreflightResult>;

/** How a {@link RemoteSandboxLinePreflight} runs. Each field defaults to what `run` does. */
export interface RemoteSandboxLinePreflightOptions {
  /**
   * False (from `inspectCommand`) never calls `commandApprover` or the run's approval gate: a line the approver would decide
   * passes, and one `run` would put to the open gate is reported in `requiresApproval`. A `denied` line, or one nothing can
   * approve, is still refused. Default true.
   */
  readonly ask?: boolean;
  /** False keeps a violation from the policy's `antiLeak.onViolation`. Default true. */
  readonly report?: boolean;
}

/** What a {@link RemoteSandboxLinePreflight} found for a line it did not refuse. */
export interface RemoteSandboxLinePreflightResult {
  /** Only when `ask` is false: why `run` would ask the run's approval gate first (the `requiresApproval` of an inspection). */
  readonly requiresApproval?: string;
}

/** Builds the real sandbox for a remote policy. Called at most once per {@link RemoteSandbox}. */
export type RemoteSandboxFactory = (policy: SandboxPolicy) => Sandbox | Promise<Sandbox>;

const remoteProviders = new Map<string, RemoteSandboxFactory>();

/** Registers (or replaces) the factory for `provider`. Returns a function that unregisters it. The factory is never handed a policy that sets `inheritEnv`, `secretEnv` or `root`: the {@link RemoteSandbox} refuses it first. */
export function registerRemoteSandboxProvider(provider: string, factory: RemoteSandboxFactory): () => void {
  remoteProviders.set(provider, factory);
  return () => {
    if (remoteProviders.get(provider) === factory) remoteProviders.delete(provider);
  };
}

/** The provider names a remote policy can use right now. */
export function listRemoteSandboxProviders(): string[] {
  return [...remoteProviders.keys()].sort();
}

/** Clears the registry. For tests that register their own providers. */
export function resetRemoteSandboxProvidersForTests(): void {
  remoteProviders.clear();
}

/**
 * A sandbox on a hosted machine, created on first use. `commandAllowlist` and `commandDenylist` from
 * the policy are applied to the program name before anything is sent to the machine; the machine
 * itself is the isolation boundary, so the host-path rules of the local and Docker sandboxes do not apply. The policy's `provider`, `timeoutMs` and `maxOutputBytes` and the command's `timeoutMs` and `maxOutputBytes` count only as the caller set them, never as `Object.prototype` holds them; the command and the policy reach the provider's sandbox as the caller passed them. A policy that sets `inheritEnv`, `secretEnv` or `root`, which only the local and docker sandboxes apply, never reaches the factory, whatever the provider: each operation that would reach the machine rejects instead, naming the field and never its value.
 */
export class RemoteSandbox implements Sandbox {
  readonly mode = "remote" as const;
  private inner: Promise<Sandbox> | undefined;
  private disposed = false;

  constructor(
    private readonly policy: SandboxPolicy,
    private readonly factory: RemoteSandboxFactory,
    private readonly assertCommandAllowed: RemoteSandboxCommandCheck,
    private readonly linePreflight?: RemoteSandboxLinePreflight
  ) {
    assertRemotePolicyFieldsServed(policy, linePreflight !== undefined);
    effectiveSandboxMaxOutputBytes(undefined, ownField(policy, "maxOutputBytes"));
  }

  private sandbox(): Promise<Sandbox> {
    if (this.disposed) return Promise.reject(new Error("Remote sandbox is disposed."));
    this.inner ??= Promise.resolve().then(() => { assertNoHostOnlyFields(this.policy); return this.factory(this.policy); });
    return this.inner;
  }

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.assertCommandAllowed(this.policy, command.command);
    // Before this.sandbox() creates or reuses a machine: a refused line never reaches one (Docker's order: program lists, then tokens, then the line guard).
    await this.linePreflight?.(this.policy, command);
    const maxOutputBytes = effectiveSandboxMaxOutputBytes(ownField(command, "maxOutputBytes"), ownField(this.policy, "maxOutputBytes"));
    const timeoutMs = ownField(command, "timeoutMs") ?? ownField(this.policy, "timeoutMs");
    const result = await (await this.sandbox()).run(timeoutMs === undefined ? command : { ...command, timeoutMs });
    // The provider returns the whole output; the cap applies to the result, as in local and docker mode.
    return capSandboxCommandResult(result, maxOutputBytes);
  }

  /**
   * What `run(command)` would do, without sending anything: the refusal it would throw before the machine, verbatim, else
   * nothing unresolved, because the machine is the isolation boundary: path rules are read on the command text only. The same
   * checks as `run`, in its order and no others: the allow and deny list on the program name, the line checks (`antiLeak`, then
   * `commandApproval`), the command's and the policy's `maxOutputBytes`, a disposed sandbox, and a policy field only the local
   * and docker sandboxes apply. It never asks `commandApprover` or the run's approval gate: a line the approver would decide is
   * reported as runnable, and one `run` would put to the open gate is reported in `requiresApproval`, as the Docker and local
   * sandboxes do. Violations found here are not reported to `onViolation`: nothing ran. Creates no machine, so nothing is paid for.
   */
  async inspectCommand(command: SandboxRunCommand): Promise<SandboxCommandInspection> {
    try {
      this.assertCommandAllowed(this.policy, command.command);
      // run's line checks, at the same point in run's order; asking nobody and reporting nothing.
      const found: unknown = await this.linePreflight?.(this.policy, command, { ask: false, report: false });
      const requiresApproval = typeof found === "object" && found !== null ? ownField(found, "requiresApproval") : undefined;
      effectiveSandboxMaxOutputBytes(ownField(command, "maxOutputBytes"), ownField(this.policy, "maxOutputBytes"));
      // What `sandbox()` refuses before the factory runs, without calling it: that call would start the machine.
      if (this.disposed) throw new Error("Remote sandbox is disposed.");
      assertNoHostOnlyFields(this.policy);
      return { unresolved: [], ...(typeof requiresApproval === "string" ? { requiresApproval } : {}) };
    } catch (error) {
      return { refusal: error instanceof Error ? error.message : String(error), unresolved: [] };
    }
  }

  async readFile(path: string): Promise<string> {
    return (await this.sandbox()).readFile(path);
  }

  async writeFile(path: string, content: string): Promise<void> {
    return (await this.sandbox()).writeFile(path, content);
  }

  async listFiles(path: string): Promise<string[]> {
    return (await this.sandbox()).listFiles(path);
  }

  async deleteFile(path: string): Promise<void> {
    const inner = await this.sandbox();
    if (inner.deleteFile === undefined) throw new Error("This remote sandbox provider does not support deleteFile.");
    return inner.deleteFile(path);
  }

  async readFileBytes(path: string, maxBytes?: number): Promise<Uint8Array> {
    const inner = await this.sandbox();
    if (inner.readFileBytes === undefined) throw new Error("This remote sandbox provider does not support readFileBytes.");
    return inner.readFileBytes(path, maxBytes);
  }

  /** Disposes the machine if one was ever created. A second call does nothing. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const pending = this.inner;
    if (pending === undefined) return;
    const inner = await pending.catch(() => undefined);
    await inner?.dispose?.();
  }
}

/** Builds a {@link RemoteSandbox}; throws at once, before any machine exists, when the policy cannot be served (a policy without its own `provider` cannot). */
export function createRemoteSandbox(policy: SandboxPolicy, assertCommandAllowed: RemoteSandboxCommandCheck, linePreflight?: RemoteSandboxLinePreflight): RemoteSandbox {
  const provider = ownField(policy, "provider"); if (provider === undefined || provider.length === 0) {
    throw new Error(`Remote sandbox requires a provider (one of: ${listRemoteSandboxProviders().join(", ") || "none registered"}).`);
  }
  const factory = remoteProviders.get(provider);
  if (factory === undefined) {
    throw new Error(
      `No remote sandbox provider "${provider}" is registered. Hosted providers come from @omega/sandbox-hosted-provider ` +
        `(registerHostedSandboxProviders()); registered now: ${listRemoteSandboxProviders().join(", ") || "none"}.`
    );
  }
  return new RemoteSandbox(policy, factory, assertCommandAllowed, linePreflight);
}

// PPOLL-SANDBOX: the policy's provider and timeoutMs and the command's timeoutMs are read as the caller set them, never
// one only Object.prototype holds (an inherited provider would pick a hosted machine for a policy that names none). The
// command and the policy reach the provider's sandbox as the caller passed them. Imports are hoisted; this one sits here
// so the change leaves every earlier line where it was.
import { ownField } from "./own-fields.js";

// PPOLL-SANDBOX-c LOW-2: every remote provider is refused a policy that sets a field only the local and
// docker sandboxes apply, not only the e2b and daytona providers whose mapping helpers refused it. The table and the
// message are those helpers' (packages/sandbox-hosted-provider/src/register.ts), word for word: that package keeps its
// copy for a direct caller of e2bOptionsFromPolicy and daytonaOptionsFromPolicy, and register-host-only-fields.test.ts
// pins the two messages equal. This block sits after every earlier line, so none of them moves.

/** What each `SandboxPolicy` field that only the local and docker sandboxes apply would ask of a remote machine, which never gets it. */
const HOST_ONLY_POLICY_FIELDS = {
  inheritEnv: "a hosted machine never gets the host's environment; set the variables it needs in env",
  secretEnv: "a hosted machine never gets host variables; set the variables it needs in env",
  root: "a hosted machine has its own workspace, where every file path resolves, never a folder on the host",
  dockerNetwork: "a hosted machine has its own network namespace; use the provider's network settings instead",
  dockerSocket: "a hosted machine cannot mount this host's Docker socket"
} as const satisfies { readonly [K in keyof SandboxPolicy]?: string };

/**
 * Refuses a remote policy that sets `inheritEnv`, `secretEnv` or `root` (as the policy holds it, itself or through its own
 * class or base object: a field only `Object.prototype` holds is absent), with an error that names the field and never
 * shows its value. {@link RemoteSandbox} calls it on first use, before its provider's factory runs.
 */
function assertNoHostOnlyFields(policy: SandboxPolicy): void {
  for (const [field, why] of Object.entries(HOST_ONLY_POLICY_FIELDS) as [keyof typeof HOST_ONLY_POLICY_FIELDS, string][]) {
    if (ownField(policy, field) !== undefined) {
      throw new Error(`Remote sandbox policy sets ${field}, which applies only to mode 'local' or 'docker': ${why}. Remove ${field} from the remote policy.`);
    }
  }
}

/** What a remote sandbox does with a policy field only the local or docker sandboxes read: `enforced` (checked on the command text before any machine exists), `refuse` (a protection the caller expects: the policy is refused at construction, since ignoring it would fail open), or `ignore` (a resource or placement hint: dropped with one value-free line). */
export type RemotePolicyFieldDisposition = "enforced" | "refuse" | "ignore";

/**
 * `antiLeak`, key by key. `satisfies Record<keyof ...>`: adding a key to {@link SandboxAntiLeakPolicy} without a line here is a type error.
 * Enforced: the text checks run before any machine exists. Refuse: the key asks for something only a filesystem the host owns can do
 * (a write refused or put back, a fingerprint of files), which a hosted machine's files are not.
 */
export const REMOTE_ANTI_LEAK_FIELDS = {
  forbiddenPaths: "enforced", forbiddenNames: "refuse",
  readOnlyPaths: "refuse",
  forbiddenCommandTokens: "enforced",
  commandMutationExemptPaths: "refuse",
  commandMutationMetadataOnlyPaths: "refuse",
  protectIgnoredPaths: "refuse",
  onViolation: "enforced"
} as const satisfies Record<keyof SandboxAntiLeakPolicy, RemotePolicyFieldDisposition>;

/** `commandApproval`, key by key. `forgedToolCalls` is read only by the CLI's forged-tool gate, which a remote sandbox has no part in, so it is refused rather than accepted and ignored (ignoring a protection would fail open). */
export const REMOTE_COMMAND_APPROVAL_FIELDS = {
  allow: "enforced",
  deny: "enforced",
  requireApprovalFor: "enforced",
  autoApproveMaxRisk: "enforced",
  defaultDecision: "enforced",
  forgedToolCalls: "refuse",
  // The line preflight runs the same approval check as docker: a `requires_approval` line goes to the run's approval gate only
  // when `ask` is "approveTool" and a gate is open; otherwise it is refused, as without `ask`.
  ask: "enforced"
} as const satisfies Record<keyof OmegaWorkerCommandApprovalPolicy, RemotePolicyFieldDisposition>;

/** The keys `LocalSandboxPolicy` and `DockerSandboxPolicy` add to `SandboxPolicy`. */
export const REMOTE_LOCAL_ONLY_POLICY_FIELDS = {
  antiLeak: "enforced",
  egressAllowedPorts: "refuse",
  commandApproval: "enforced",
  commandApprover: "enforced",
  confineShell: "refuse", unattended: "ignore",
  extraWritablePaths: "refuse",
  extraReadOnlyPaths: "refuse",
  kernelReadableProtectedPaths: "refuse",
  confinedDeletePrograms: "refuse",
  tempDirectory: "ignore",
  dockerExecutable: "ignore",
  // Which local container engine runs the sandbox (docker or podman): a placement setting a remote machine does not have.
  containerRuntime: "ignore",
  memory: "ignore",
  cpus: "ignore",
  // How a local Docker daemon's user namespace meets the container user: a placement setting a remote machine does not have.
  userNamespace: "ignore"
} as const satisfies Record<Exclude<keyof LocalSandboxPolicy, keyof SandboxPolicy> | Exclude<keyof DockerSandboxPolicy, keyof LocalSandboxPolicy | keyof SandboxPolicy>, RemotePolicyFieldDisposition>;

/** A field counts as set when the policy holds it and it is not an empty list (an empty list constrains nothing). */
function remoteFieldIsSet(holder: unknown, key: string): boolean {
  const value = ownField(holder, key);
  return value !== undefined && !(Array.isArray(value) && value.length === 0);
}

/**
 * Refuses, at construction, every protection a remote machine cannot enforce ("refuse"), and every enforced field when this sandbox
 * was built without the line preflight that enforces it. A "refuse" error names the field and never shows its value. A resource or
 * placement hint with no security meaning on a remote machine ("ignore": memory, cpus, tempDirectory, dockerExecutable, containerRuntime, userNamespace) is dropped
 * with one value-free line per field per construction, written only after every refusal has been ruled out. The line goes through
 * `process.emitWarning` with a code, as core's other value-free warnings do (model-http-fetch.ts `warnTestFetch`,
 * forge-sandbox-runtime.ts `FORGE_SANDBOX_NO_WASM`).
 */
function assertRemotePolicyFieldsServed(policy: SandboxPolicy, hasPreflight: boolean): void {
  const refuse = (field: string, why: string): never => {
    throw new Error(`Remote sandbox policy sets ${field}, which ${why}. Remove ${field} from the remote policy.`);
  };
  const ignored: string[] = [];
  const check = (table: Readonly<Record<string, RemotePolicyFieldDisposition>>, holder: unknown, prefix: string): void => {
    for (const [key, disposition] of Object.entries(table)) {
      if (holder === undefined || holder === null || !remoteFieldIsSet(holder, key)) continue;
      const field = `${prefix}${key}`;
      if (disposition === "ignore") { ignored.push(field); continue; }
      if (disposition === "refuse") refuse(field, "a remote machine cannot enforce: its files and processes are the host's to confine only on a local or docker sandbox");
      if (!hasPreflight) refuse(field, "this remote sandbox was built without the command-line checks that enforce it");
    }
  };
  check(REMOTE_ANTI_LEAK_FIELDS, ownField(policy, "antiLeak" as never), "antiLeak.");
  check(REMOTE_COMMAND_APPROVAL_FIELDS, ownField(policy, "commandApproval" as never), "commandApproval.");
  check(REMOTE_LOCAL_ONLY_POLICY_FIELDS, policy, "");
  for (const field of ignored) {
    process.emitWarning(`Remote sandbox policy sets ${field}, a local resource or placement setting with no meaning on a remote machine; it is ignored.`, { code: "OMEGA_REMOTE_SANDBOX_FIELD_IGNORED" });
  }
}
