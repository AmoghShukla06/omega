/**
 * @module harness-os/sandbox/local-provider
 *
 * {@link LocalSandboxProvider}: the real local {@link SandboxProvider} backed by
 * `node:child_process`. It assembles the exec primitives (`./exec.js`) and the
 * workspace-confinement guards (`./workspace.js`) into the create / exec / collect /
 * destroy lifecycle. This is NOT OS-level isolation - see the module header on
 * `./index.js` for the exact threat model and what each defense covers.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { inspectLocalSessionMachine, localSessionRequest } from "./local-session-workspace.js";
import { openSessionLoopbackTransport } from "./session-transport.js";
import { containSessionTaskScopes, createSessionTaskScope, projectGuardianSelection, SESSION_TASK_NOT_DISPATCHED } from "./session-task-scope.js";
import { SESSION_TASK_GUARDIAN } from "./session-task-script.js";
import { SessionWorkspaceError, type ExistingSessionWorkspaceSpec, type SessionWorkspaceMachineIdentity, type SessionWorkspaceInspection, type WorkspaceDirectoryListing, type WorkspaceFileRead, type WorkspaceFileWrite, type WorkspaceTaskExecutionScope } from "./session-workspace.js";
import { readFileInside } from "../../confined-file-io.js";
import { createId } from "../../id.js";
import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import type { ArtifactRef, GroundTruthCommandEvidence } from "../../harness-os-contracts.js";
import type { JsonObject } from "../../types.js";
import { SandboxError } from "./errors.js"; import { installProviderOperationBoundaries, LOCAL_PUBLIC_OPERATIONS } from "./provider-operation-boundary.js";
import type {
  CollectArtifactsOptions,
  SandboxExecInput,
  SandboxExecResult,
  SandboxOutputObserver,
  SandboxProvider,
  SandboxProviderConfig,
  SandboxSensitiveEnvironmentExecutor,
  SandboxSensitiveEnvironmentVariable,
  SandboxWorkspace,
  SandboxWorkspaceAdopter,
  SandboxWorkspaceAdoptionOptions,
  SandboxWorkspaceCleanupRecoverer,
  SandboxWorkspacePauser,
  SandboxWorkspaceSpec
} from "./types.js";
import {
  SANDBOX_SENSITIVE_VALUE_REDACTION,
  emitRedactedOutput,
  redactSensitiveExecResult,
  sensitiveCaptureLimit,
  sensitiveEnvironmentRecord,
  validateSensitiveEnvironment
} from "./sensitive-environment.js";
import { LocalServiceManager } from "./service.js";
import { SandboxTempDirectory } from "../../sandbox-temp-directory.js";
import {
  SANDBOX_REAP_TOKEN_ENV,
  getSandboxReapToken,
  reapLocalSandboxCommandGroups,
  trackLocalSandboxCommandGroup
} from "../../sandbox-orphan-reap.js";
import type {
  SandboxServiceHost,
  ServiceLogs,
  ServiceLogsOptions,
  ServiceRecord,
  StartServiceInput
} from "./service-types.js";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  buildScrubbedEnv,
  positiveOr,
  spawnCapped
} from "./exec.js";
import {
  DEFAULT_MAX_COLLECT_FILES,
  assertDestroyable,
  pathExists,
  resolveArtifactMatches,
  resolveExistingInsideRoot,
  resolveInsideRoot,
  sanitizePrefix
} from "./workspace.js";
import {
  createLocalWorkspaceOwnership,
  removeLocalWorkspaceOwnership,
  resolveLocalWorkspaceBase,
  verifyLocalWorkspaceCleanupOwnership,
  verifyLocalWorkspaceOwnership,
  type LocalWorkspaceOwnership
} from "./local-workspace-ownership.js";
import { collectedArtifactMetadata } from "./collect-metadata.js";

/** Create a real local {@link SandboxProvider} backed by `node:child_process`. */
export function createLocalSandboxProvider(config: SandboxProviderConfig = {}): SandboxProvider {
  return new LocalSandboxProvider(config);
}

export class LocalSandboxProvider
  implements
    SandboxProvider,
    SandboxServiceHost,
    SandboxSensitiveEnvironmentExecutor,
    SandboxWorkspaceAdopter,
    SandboxWorkspaceCleanupRecoverer,
    SandboxWorkspacePauser {
  readonly kind = "local" as const;
  readonly supportsHostWorkspaceFilesystem = true as const;
  /** Credentials are injected only through the launch-scoped, redacted execution path. */
  readonly supportsSensitiveEnvironment = true as const;
  /** This provider implements the additive long-running-service capability. */
  readonly supportsServices = true as const;
  /** This provider can adopt only workspaces backed by its durable local ownership proof. */
  readonly supportsWorkspaceAdoption = true as const;
  /** This provider can finish proof-backed cleanup without making a tombstone executable. */
  readonly supportsWorkspaceCleanupRecovery = true as const;
  /** This provider can pause a workspace (stop its services) without releasing its directory. */
  readonly supportsPause = true as const;
  get workspaceCleanupBaseDir(): string { return this.baseDir; }
  readonly workspaceCleanupOwnershipScope = "local";
  readonly supportsSessionWorkspace = true as const;
  readonly supportsExistingSessionWorkspace = true as const;
  private readonly sessionHandles = new Map<string, SandboxWorkspace>();
  private readonly projectHandles = new Map<string, { workspace: SandboxWorkspace; ownership: LocalWorkspaceOwnership }>();
  private readonly projectExecutions = new Map<string, Set<AbortController>>();
  private readonly projectServiceScopes = new Map<string, WorkspaceTaskExecutionScope>();
  private readonly detachedProjects = new Set<string>();
  private readonly providerId: string;
  private readonly baseDir: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxOutputBytes: number;
  /** Long-running services keyed by workspace; torn down on `destroyWorkspace`. */
  private readonly serviceManager = new LocalServiceManager("local");
  /**
   * Canonical rootDirs this process created or proved through durable adoption. Every operation
   * requires the matching id, current provider identity, and recovery token from this map.
   */
  private readonly created = new Map<string, LocalWorkspaceOwnership>();
  /**
   * Each workspace's private temp directory (`TMPDIR`, `TMP`, `TEMP` of its commands and services), by
   * root, made by its first command or service outside the root and deleted with the workspace (or at
   * process exit). Workspaces share the OS temp directory as their default base, so a shared temp
   * directory let one workspace's commands read and replace another's temp files.
   */
  private readonly tempDirectories = new Map<string, SandboxTempDirectory>();
  /** Per-workspace orphan-process tracking target keyed by resolved rootDir (reaped on pause/destroyWorkspace). */
  private readonly orphanTargets = new Map<string, object>();

  private orphanTargetFor(rootDir: string): object {
    const key = path.resolve(rootDir);
    let target = this.orphanTargets.get(key);
    if (target === undefined) {
      target = {};
      this.orphanTargets.set(key, target);
    }
    return target;
  }

  private async reapWorkspaceOrphans(rootDir: string, removeTarget: boolean): Promise<void> {
    const key = path.resolve(rootDir);
    const target = this.orphanTargets.get(key);
    if (removeTarget) this.orphanTargets.delete(key);
    if (target !== undefined) {
      await reapLocalSandboxCommandGroups(target);
    }
  }

  constructor(config: SandboxProviderConfig = {}) {
    this.providerId = createId("sbx-provider");
    this.baseDir = ownField(config, "baseDir") ? path.resolve(ownField(config, "baseDir")!) : os.tmpdir();
    this.defaultTimeoutMs = positiveOr(ownField(config, "defaultTimeoutMs"), DEFAULT_TIMEOUT_MS);
    this.maxOutputBytes = positiveOr(ownField(config, "maxOutputBytes"), DEFAULT_MAX_OUTPUT_BYTES);
  }

  async createWorkspace(spec: SandboxWorkspaceSpec = {}): Promise<SandboxWorkspace> {
    spec = ownOptionCopy(spec, SANDBOX_WORKSPACE_SPEC_FIELDS); const requestedBase = spec.baseDir ? path.resolve(spec.baseDir) : this.baseDir;
    await mkdir(requestedBase, { recursive: true });
    const baseDir = await resolveLocalWorkspaceBase(requestedBase, "invalid_workspace");
    const prefix = sanitizePrefix(spec.prefix) ?? "omega-sbx-";
    const rootDir = await mkdtemp(path.join(baseDir, prefix));
    const resolvedRoot = await realpath(rootDir);
    // A random UUID makes workspace ids collision-safe independently of the OS-unique rootDir.
    const workspaceId = createId("sbx");
    const createdAt = new Date().toISOString();
    let ownership: LocalWorkspaceOwnership;
    try {
      ownership = await createLocalWorkspaceOwnership({
        baseDir,
        workspaceId,
        rootDir: resolvedRoot,
        createdAt,
        ownershipScope: spec.ownershipScope ?? "local"
      });
    } catch (error) {
      await rm(resolvedRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    const workspace: SandboxWorkspace = {
      id: workspaceId,
      rootDir: resolvedRoot,
      providerId: this.providerId,
      createdAt,
      ...(spec.label !== undefined ? { label: spec.label } : {}),
      recoveryToken: ownership.recoveryToken
    };
    this.created.set(resolvedRoot, ownership);
    try {
      for (const [relPath, content] of Object.entries(spec.files ?? {})) {
        const mode = spec.fileModes !== undefined && Object.hasOwn(spec.fileModes, relPath) ? spec.fileModes[relPath] : undefined;
        if (mode !== undefined && (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777)) {
          throw new SandboxError("invalid_workspace", `Invalid permission mode for '${relPath}'.`);
        }
        const resolved = resolveInsideRoot(resolvedRoot, relPath);
        await mkdir(path.dirname(resolved), { recursive: true });
        await writeFile(resolved, typeof content === "string" ? Buffer.from(content, "utf8") : content);
        if (mode !== undefined) await chmod(resolved, mode);
      }
      return workspace;
    } catch (error) {
      await this.destroyWorkspace(workspace).catch(() => undefined);
      throw error;
    }
  }

  async adoptWorkspace(
    workspace: SandboxWorkspace,
    options: SandboxWorkspaceAdoptionOptions
  ): Promise<SandboxWorkspace> {
    if (workspace.projectAttachment) throw new SessionWorkspaceError("workspace_unavailable", "Project attachments require prepare/persist/commit adoption.");
    const ownership = await verifyLocalWorkspaceOwnership(
      options.approvedBaseDir,
      workspace,
      options.ownershipScope
    );
    const existing = this.created.get(ownership.rootDir);
    if (
      existing !== undefined &&
      (existing.workspaceId !== ownership.workspaceId || existing.recoveryToken !== ownership.recoveryToken)
    ) {
      throw new SandboxError(
        "workspace_recovery_refused",
        `Workspace root '${ownership.rootDir}' is already owned by a different local workspace.`
      );
    }
    this.created.set(ownership.rootDir, ownership);
    return {
      ...workspace,
      rootDir: ownership.rootDir,
      providerId: this.providerId,
      recoveryToken: ownership.recoveryToken
    };
  }

  async createSessionWorkspace(spec: SandboxWorkspaceSpec & { readonly ownershipScope: string }): Promise<SandboxWorkspace> {
    spec = ownOptionCopy(spec, SANDBOX_WORKSPACE_SPEC_FIELDS); if (!spec.ownershipScope || spec.ownershipScope.length > 1024 || /[\u0000-\u001f]/u.test(spec.ownershipScope)) throw new SessionWorkspaceError("workspace_path_refused", "Invalid workspace ownership scope.");
    const requestedBase = spec.baseDir ? path.resolve(spec.baseDir) : this.baseDir;
    await mkdir(requestedBase, { recursive: true });
    const approvedBaseDir = await resolveLocalWorkspaceBase(requestedBase, "invalid_workspace");
    const candidate: SandboxWorkspace = { id: createId("sbx"), rootDir: path.join(approvedBaseDir, `${sanitizePrefix(spec.prefix) ?? "omega-session-"}${createId("ws")}`),
      providerId: this.providerId, createdAt: new Date().toISOString(), recoveryToken: randomBytes(32).toString("hex"), ...(spec.label === undefined ? {} : { label: spec.label }) };
    const { value: allocation } = await localSessionRequest<{ workspace: SandboxWorkspace; created: boolean }>({ workspace: candidate, action: "allocate", approvedBaseDir, extra: { ownershipScope: spec.ownershipScope } });
    const workspace = allocation.workspace;
    if (workspace.providerId === this.providerId) {
      const { value } = await localSessionRequest<{ ownership: LocalWorkspaceOwnership }>({ workspace, action: "legacy", approvedBaseDir });
      this.created.set(workspace.rootDir, value.ownership);
      this.sessionHandles.set(workspace.rootDir, snapshotTaskWorkspace(workspace));
    }
    if (allocation.created) {
      for (const [file, value] of Object.entries(spec.files ?? {})) {
        const target = resolveInsideRoot(workspace.rootDir, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, value);
      }
    }
    return workspace;
  }

  async attachSessionWorkspace(spec: ExistingSessionWorkspaceSpec): Promise<SandboxWorkspace> {
    if (!spec.ownershipScope || spec.ownershipScope.length > 1024 || /[\u0000-\u001f]/u.test(spec.ownershipScope)
      || !/^[0-9]+$/u.test(spec.expectedRootIdentity?.device ?? "") || !/^[0-9]+$/u.test(spec.expectedRootIdentity?.inode ?? "")) {
      throw new SessionWorkspaceError("workspace_path_refused", "Project selection identity or ownership scope is invalid.");
    }
    // Both paths originate in trusted daemon/native-selection context. Do not canonicalize away a symlink selection.
    if (!path.isAbsolute(spec.projectDir) || path.resolve(spec.projectDir) !== spec.projectDir
      || !path.isAbsolute(spec.controlDir) || path.resolve(spec.controlDir) !== spec.controlDir) {
      throw new SessionWorkspaceError("workspace_path_refused", "Project and control paths must be canonical absolute directories.");
    }
    const project = await lstat(spec.projectDir, { bigint: true });
    if (!project.isDirectory() || project.isSymbolicLink() || await realpath(spec.projectDir) !== spec.projectDir
      || project.dev.toString() !== spec.expectedRootIdentity.device || project.ino.toString() !== spec.expectedRootIdentity.inode
      || spec.projectDir === spec.controlDir || spec.projectDir.startsWith(`${spec.controlDir}${path.sep}`)
      || spec.controlDir.startsWith(`${spec.projectDir}${path.sep}`)) {
      throw new SessionWorkspaceError("workspace_path_refused", "Selected project identity or separate control path could not be verified.");
    }
    const approvedBaseDir = await resolveLocalWorkspaceBase(spec.controlDir, "invalid_workspace");
    if (approvedBaseDir !== spec.controlDir) throw new SessionWorkspaceError("workspace_path_refused", "Project control base is not canonical.");
    const candidate: SandboxWorkspace = { id: createId("sbx"), rootDir: spec.projectDir, providerId: this.providerId,
      createdAt: new Date().toISOString(), recoveryToken: randomBytes(32).toString("hex"),
      ...(spec.label === undefined ? {} : { label: spec.label }),
      projectAttachment: { kind: "existing-project", controlDir: path.join(approvedBaseDir, `omega-attachment-${createId("ws")}`),
        rootDevice: spec.expectedRootIdentity.device, rootInode: spec.expectedRootIdentity.inode } };
    const { value } = await localSessionRequest<{ workspace: SandboxWorkspace }>({ workspace: candidate, action: "attach", approvedBaseDir,
      extra: { ownershipScope: spec.ownershipScope } });
    if (value.workspace.providerId === this.providerId) await this.registerSessionHandle(value.workspace, approvedBaseDir);
    return value.workspace;
  }

  async detachSessionWorkspace(workspace: SandboxWorkspace): Promise<void> {
    const entry = this.projectHandles.get(workspace.id);
    if (!entry || workspace.providerId !== this.providerId || entry.workspace.recoveryToken !== workspace.recoveryToken) {
      throw new SessionWorkspaceError("workspace_unavailable", "Project attachment is not owned by this provider.");
    }
    await this.recoverSessionWorkspaceDetach(workspace, { approvedBaseDir: entry.ownership.baseDir, ownershipScope: entry.ownership.ownershipScope });
  }

  async findSessionWorkspaceForCleanup(spec: ExistingSessionWorkspaceSpec): Promise<SandboxWorkspace | undefined> {
    if (!spec.ownershipScope || spec.ownershipScope.length > 1024 || /[\u0000-\u001f]/u.test(spec.ownershipScope)
      || !/^[0-9]+$/u.test(spec.expectedRootIdentity?.device ?? "") || !/^[0-9]+$/u.test(spec.expectedRootIdentity?.inode ?? "")
      || !path.isAbsolute(spec.projectDir) || path.resolve(spec.projectDir) !== spec.projectDir
      || !path.isAbsolute(spec.controlDir) || path.resolve(spec.controlDir) !== spec.controlDir
      || spec.projectDir === spec.controlDir || spec.projectDir.startsWith(`${spec.controlDir}${path.sep}`)
      || spec.controlDir.startsWith(`${spec.projectDir}${path.sep}`)) {
      throw new SessionWorkspaceError("workspace_path_refused", "Cleanup lookup requires the original project selection and separate control base.");
    }
    const approvedBaseDir = await resolveLocalWorkspaceBase(spec.controlDir, "workspace_recovery_refused");
    if (approvedBaseDir !== spec.controlDir) throw new SessionWorkspaceError("workspace_path_refused", "Project control base is not canonical.");
    // Only the lookup selector is sent; no project lstat/realpath or candidate allocation occurs.
    const selector: SandboxWorkspace = { id: "attachment-lookup", rootDir: spec.projectDir, providerId: this.providerId,
      createdAt: "1970-01-01T00:00:00.000Z", projectAttachment: { kind: "existing-project", controlDir: approvedBaseDir,
        rootDevice: spec.expectedRootIdentity.device, rootInode: spec.expectedRootIdentity.inode } };
    const { value } = await localSessionRequest<{ workspace: SandboxWorkspace | null }>({ workspace: selector,
      action: "find-attachment", approvedBaseDir, initializeMachine: false, extra: { ownershipScope: spec.ownershipScope } });
    return value.workspace ?? undefined;
  }

  async recoverSessionWorkspaceDetach(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<void> {
    if (!workspace.projectAttachment) throw new SessionWorkspaceError("workspace_path_refused", "Only an existing project can be detached.");
    const approvedBaseDir = await this.resolveSessionBase(workspace, options.approvedBaseDir);
    // Fence access first. Cleanup is proof-backed but does not access the possibly renamed/replaced project.
    const { value } = await localSessionRequest<{ controlDir: string }>({ workspace, action: "begin-detach", approvedBaseDir,
      extra: { ownershipScope: options.ownershipScope } });
    this.detachedProjects.add(workspace.id);
    for (const controller of this.projectExecutions.get(workspace.id) ?? []) controller.abort(new Error("Project session detached."));
    await containSessionTaskScopes({ controlRoot: value.controlDir, control: (script, stdin, gate, onDispatch) => this.runSessionControl(script, stdin, gate, onDispatch) });
    await this.serviceManager.stopAll(workspace);
    await localSessionRequest({ workspace, action: "detach", approvedBaseDir, extra: { ownershipScope: options.ownershipScope } });
    // Retain the revoked handle for idempotent detach; every resource operation rechecks the tombstone.
  }

  async openSessionWorkspaceCleanupTransport(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions & {
    readonly ownershipScope: string; readonly port: number; readonly signal?: AbortSignal;
  }): Promise<Duplex> {
    if (!workspace.projectAttachment || !options.ownershipScope || options.ownershipScope.length > 1024
      || /[\u0000-\u001f]/u.test(options.ownershipScope)) {
      throw new SessionWorkspaceError("workspace_path_refused", "Cleanup transport requires an existing project and its ownership scope.");
    }
    const approvedBaseDir = await this.resolveSessionBase(workspace, options.approvedBaseDir);
    await localSessionRequest({ workspace, action: "cleanup-inspect", approvedBaseDir, extra: { ownershipScope: options.ownershipScope } });
    // No selected-root inspection or execution fallback. The owning registry
    // authenticates the supervisor and permits only its fixed cleanup protocol.
    return openSessionLoopbackTransport({ port: options.port, ...(options.signal ? { signal: options.signal } : {}) });
  }

  private async registerSessionHandle(workspace: SandboxWorkspace, approvedBaseDir: string): Promise<void> {
    const { ownership } = (await localSessionRequest<{ ownership: LocalWorkspaceOwnership }>({ workspace, action: "legacy", approvedBaseDir })).value;
    if (workspace.projectAttachment) this.projectHandles.set(workspace.id, { workspace: snapshotTaskWorkspace(workspace), ownership });
    else { this.created.set(workspace.rootDir, ownership); this.sessionHandles.set(workspace.rootDir, snapshotTaskWorkspace(workspace)); }
  }

  private sessionOwnership(workspace: SandboxWorkspace): LocalWorkspaceOwnership {
    const ownership = this.projectHandles.get(workspace.id)?.ownership ?? this.created.get(workspace.rootDir);
    if (!ownership) throw new SessionWorkspaceError("workspace_unavailable", "Session ownership is unavailable.");
    return ownership;
  }

  private runSessionControl(script: string, stdin: string, gate?: () => boolean, onDispatch?: () => void): Promise<Awaited<ReturnType<typeof spawnCapped>> | typeof SESSION_TASK_NOT_DISPATCHED> {
    if (gate && !gate()) return Promise.resolve(SESSION_TASK_NOT_DISPATCHED); return runWithDispatchAcknowledgement(onDispatch, () => spawnCapped({ command: "python3", args: ["-I", "-S", "-c", script], stdin, cwd: process.cwd(),
      env: buildScrubbedEnv({}, []), timeoutMs: 15_000, maxOutputBytes: 16_384 }));
  }

  private async resolveSessionBase(workspace: SandboxWorkspace, requestedBase: string): Promise<string> {
    const base = await resolveLocalWorkspaceBase(requestedBase, "workspace_recovery_refused");
    // Refuse a forged recovery base before host inspection can create its metadata.
    if (workspace.projectAttachment && path.dirname(workspace.projectAttachment.controlDir) !== base) {
      throw new SessionWorkspaceError("workspace_path_refused", "Project recovery control base differs from its attachment.");
    }
    return base;
  }

  async prepareWorkspaceAdoption(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<SandboxWorkspace> {
    const approvedBaseDir = await this.resolveSessionBase(workspace, options.approvedBaseDir);
    // Legacy callers retain their historical one-step proof semantics. Session allocation has an explicit sidecar.
    if (!(await pathExists(path.join(approvedBaseDir, ".omega-session-ownership", `${workspace.id}.json`)))) {
      if (workspace.projectAttachment) throw new SessionWorkspaceError("workspace_unavailable", "Project attachment proof is absent.");
      return this.adoptWorkspace(workspace, options);
    }
    return (await localSessionRequest<SandboxWorkspace>({ workspace, action: "prepare", approvedBaseDir,
      extra: { ownershipScope: options.ownershipScope, providerId: this.providerId } })).value;
  }

  async commitWorkspaceAdoption(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<void> {
    if (workspace.providerId !== this.providerId) throw new SessionWorkspaceError("workspace_unavailable", "Prepared workspace belongs to a different provider.");
    const approvedBaseDir = await this.resolveSessionBase(workspace, options.approvedBaseDir);
    if (!(await pathExists(path.join(approvedBaseDir, ".omega-session-ownership", `${workspace.id}.json`)))) {
      await this.assertWorkspaceDir(workspace);
      return;
    }
    await localSessionRequest({ workspace, action: "commit", approvedBaseDir, extra: { ownershipScope: options.ownershipScope } });
    await this.registerSessionHandle(workspace, approvedBaseDir);
  }

  async inspectSessionWorkspace(workspace: SandboxWorkspace): Promise<SessionWorkspaceInspection> {
    let machine: SessionWorkspaceMachineIdentity | undefined;
    // The directory guard already verifies the current session proof and machine. Reuse only that
    // invocation's result after all its path/inode checks finish; never cache authority across calls.
    await this.assertWorkspaceDir(workspace, inspected => { machine = inspected; });
    machine ??= (await localSessionRequest({ workspace, action: "inspect", approvedBaseDir: this.sessionOwnership(workspace).baseDir })).machine;
    return { machine, workspaceId: workspace.id, rootDir: workspace.rootDir };
  }

  async inspectSessionMachine(input: { readonly approvedBaseDir: string }): Promise<SessionWorkspaceMachineIdentity> {
    await mkdir(input.approvedBaseDir, { recursive: true });
    return inspectLocalSessionMachine(await resolveLocalWorkspaceBase(input.approvedBaseDir, "invalid_workspace"));
  }

  async listWorkspaceDirectory(workspace: SandboxWorkspace, relativePath: string, maxEntries = 200): Promise<WorkspaceDirectoryListing> {
    await this.assertWorkspaceDir(workspace);
    return (await localSessionRequest<WorkspaceDirectoryListing>({ workspace, action: "list", approvedBaseDir: this.sessionOwnership(workspace).baseDir, extra: { path: relativePath, limit: maxEntries } })).value;
  }

  async readWorkspaceFile(workspace: SandboxWorkspace, relativePath: string, maxBytes = 8 * 1024 * 1024): Promise<WorkspaceFileRead> {
    await this.assertWorkspaceDir(workspace);
    const { value } = await localSessionRequest<{ base64: string; revision: string }>({ workspace, action: "read", approvedBaseDir: this.sessionOwnership(workspace).baseDir, extra: { path: relativePath, limit: maxBytes } });
    return { content: Buffer.from(value.base64, "base64"), revision: value.revision };
  }

  async writeWorkspaceFile(workspace: SandboxWorkspace, relativePath: string, input: WorkspaceFileWrite): Promise<{ revision: string; sizeBytes: number }> {
    await this.assertWorkspaceDir(workspace);
    if (input.content.byteLength > 8 * 1024 * 1024) throw new SessionWorkspaceError("workspace_too_large", "Save exceeds the file size limit.");
    return (await localSessionRequest<{ revision: string; sizeBytes: number }>({ workspace, action: "write", approvedBaseDir: this.sessionOwnership(workspace).baseDir,
      extra: { path: relativePath, base64: Buffer.from(input.content).toString("base64"), expectedRevision: input.expectedRevision } })).value;
  }

  async openWorkspaceTransport(workspace: SandboxWorkspace, input: { port: number; signal?: AbortSignal }): Promise<Duplex> {
    await this.inspectSessionWorkspace(workspace);
    return openSessionLoopbackTransport(input);
  }

  async createWorkspaceTaskScope(workspace: SandboxWorkspace, scopeId: string): Promise<WorkspaceTaskExecutionScope> { workspace = snapshotTaskWorkspace(workspace);
    return createSessionTaskScope({ workspace, scopeId, defaultTimeoutMs: this.defaultTimeoutMs, inspect: () => this.inspectTaskWorkspace(workspace),
      ...(workspace.projectAttachment ? { inspectCleanup: async () => {
        const ownership = this.sessionOwnership(workspace);
        await localSessionRequest({ workspace, action: "cleanup-inspect", approvedBaseDir: ownership.baseDir,
          extra: { ownershipScope: ownership.ownershipScope } });
      } } : {}),
      execute: (request, output) => this.executeWorkspaceCommand(workspace, request, output),
      // The scope proves ordinary access or cleanup authority before each fixed
      // action. Rechecking the selected project here would prevent crash cleanup.
      controlGate: true, control: (script, stdin, gate, onDispatch) => this.runSessionControl(script, stdin, gate, onDispatch) });
  }

  async recoverWorkspaceTaskScopeForCleanup(workspace: SandboxWorkspace, scopeId: string,
    options: SandboxWorkspaceAdoptionOptions & { readonly ownershipScope: string }): Promise<WorkspaceTaskExecutionScope> {
    workspace = snapshotTaskWorkspace(workspace); const ownershipScope = options.ownershipScope;
    if (!workspace.projectAttachment || !ownershipScope || ownershipScope.length > 1024 || /[\u0000-\u001f]/u.test(ownershipScope)) {
      throw new SessionWorkspaceError("workspace_path_refused", "Task cleanup requires an existing project and its ownership scope.");
    }
    const approvedBaseDir = await this.resolveSessionBase(workspace, options.approvedBaseDir);
    const inspectCleanup = async (): Promise<void> => {
      await localSessionRequest({ workspace, action: "cleanup-inspect", approvedBaseDir, extra: { ownershipScope } });
    };
    return createSessionTaskScope({ workspace, scopeId, defaultTimeoutMs: this.defaultTimeoutMs, cleanupOnly: true,
      inspect: inspectCleanup, inspectCleanup,
      execute: async () => { throw new SessionWorkspaceError("workspace_unavailable", "Recovered cleanup scopes cannot execute commands."); },
      controlGate: true, control: (script, stdin, gate, onDispatch) => this.runSessionControl(script, stdin, gate, onDispatch) });
  }

  async recoverWorkspaceCleanup(
    workspace: SandboxWorkspace,
    options: SandboxWorkspaceAdoptionOptions
  ): Promise<void> {
    const sessionBase = await resolveLocalWorkspaceBase(options.approvedBaseDir, "workspace_recovery_refused");
    if (workspace.projectAttachment) {
      await this.recoverSessionWorkspaceDetach(workspace, options);
      return;
    }
    if (await pathExists(path.join(sessionBase, ".omega-session-ownership", `${workspace.id}.json`))) {
      await localSessionRequest({ workspace, action: "destroy", approvedBaseDir: sessionBase, extra: { ownershipScope: options.ownershipScope } });
      this.created.delete(workspace.rootDir);
      this.sessionHandles.delete(workspace.rootDir);
      return;
    }
    const inspected = await verifyLocalWorkspaceCleanupOwnership(
      options.approvedBaseDir,
      workspace,
      options.ownershipScope
    );
    const ownership = inspected.ownership;
    if (!inspected.rootExists) {
      if (ownership !== undefined) {
        await removeLocalWorkspaceOwnership(ownership, { requireRootAbsent: true });
      }
      return;
    }
    if (ownership === undefined) {
      throw new SandboxError(
        "workspace_recovery_refused",
        `Workspace '${workspace.id}' has a live root without provider-owned cleanup proof.`
      );
    }
    const existing = this.created.get(ownership.rootDir);
    if (
      existing !== undefined &&
      (existing.workspaceId !== ownership.workspaceId || existing.recoveryToken !== ownership.recoveryToken)
    ) {
      throw new SandboxError(
        "workspace_recovery_refused",
        `Workspace root '${ownership.rootDir}' is already owned by a different local workspace.`
      );
    }
    this.created.set(ownership.rootDir, ownership);
    await this.destroyWorkspace({
      ...workspace,
      rootDir: ownership.rootDir,
      providerId: this.providerId,
      recoveryToken: ownership.recoveryToken
    });
  }

  async exec(workspace: SandboxWorkspace, input: SandboxExecInput, onOutput?: SandboxOutputObserver): Promise<SandboxExecResult> {
    return runUnguarded(async () => { input = ownExecInput(input); if (workspace.projectAttachment) {
      // Direct commands can leave background children too. Their durable guardian
      // is recovered with the session even after the caller/daemon has exited.
      const scope = await this.createWorkspaceTaskScope(workspace, `execution:${createId("exec")}`);
      return scope.exec(input, onOutput);
    }
    return this.executeWorkspaceCommand(workspace, input, onOutput); });
  }

  private async executeWorkspaceCommand(workspace: SandboxWorkspace, input: SandboxExecInput, onOutput?: SandboxOutputObserver): Promise<SandboxExecResult> {
    input = ownExecInput(input); const command = input.command?.trim();
    if (command === undefined || command.length === 0) {
      throw new SandboxError("invalid_command", "SandboxExecInput.command must be a non-empty string.");
    }
    const rootDir = await this.assertWorkspaceDir(workspace);
    // Symlink-aware: a lexical in-root cwd can still escape through an in-workspace symlink.
    const cwd = await resolveExistingInsideRoot(rootDir, input.cwd ?? ".");
    const args = [...(input.args ?? [])];
    const timeoutMs = positiveOr(input.timeoutMs, this.defaultTimeoutMs);
    const maxOutputBytes = positiveOr(input.maxOutputBytes, this.maxOutputBytes);
    const env = buildScrubbedEnv(input.env, input.envPassthrough);
    await this.applyWorkspaceTempDirectory(workspace, env, input);
    const orphanTarget = this.orphanTargetFor(rootDir);
    env[SANDBOX_REAP_TOKEN_ENV] = getSandboxReapToken(orphanTarget);
    const startedAt = Date.now();
    const controller = this.projectHandles.has(workspace.id) ? new AbortController() : undefined;
    if (this.detachedProjects.has(workspace.id)) throw new SessionWorkspaceError("workspace_unavailable", "Project attachment is closed.");
    const abort = (): void => controller?.abort(input.signal?.reason);
    const active = this.projectExecutions.get(workspace.id) ?? new Set<AbortController>();
    if (controller) {
      active.add(controller); this.projectExecutions.set(workspace.id, active);
      input.signal?.addEventListener("abort", abort, { once: true });
      if (input.signal?.aborted) abort();
    }
    let run;
    try { run = await runUnguarded(() => spawnCapped({
      command,
      args,
      cwd,
      timeoutMs,
      maxOutputBytes,
      env,
      onSpawned: (pid: number) => trackLocalSandboxCommandGroup(orphanTarget, pid, command, [command, ...args].join(" ")),
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(controller ? { signal: controller.signal } : input.signal !== undefined ? { signal: input.signal } : {}),
      ...(onOutput !== undefined ? { onOutput } : {})
    })); } finally {
      if (controller) active.delete(controller);
      input.signal?.removeEventListener("abort", abort);
      if (active.size === 0) this.projectExecutions.delete(workspace.id);
    }
    const durationMs = Date.now() - startedAt;
    const evidence: GroundTruthCommandEvidence = {
      command: [command, ...args],
      cwd,
      exitCode: run.exitCode,
      durationMs,
      metadata: {
        timedOut: run.timedOut,
        truncated: run.truncated,
        stdoutBytes: run.stdoutBytes,
        stderrBytes: run.stderrBytes,
        ...(ownField(run, "signal") !== undefined ? { signal: ownField(run, "signal")! } : {}),
        ...(ownField(run, "cancelled") === true ? { cancelled: true } : {})
      }
    };
    return {
      exitCode: run.exitCode,
      stdout: run.stdout,
      stderr: run.stderr,
      durationMs,
      timedOut: run.timedOut,
      truncated: run.truncated,
      ...(ownField(run, "signal") !== undefined ? { signal: ownField(run, "signal")! } : {}),
      ...(ownField(run, "cancelled") === true ? { cancelled: true } : {}),
      evidence
    };
  }

  async execWithSensitiveEnv(
    workspace: SandboxWorkspace,
    input: SandboxExecInput,
    sensitiveEnv: readonly SandboxSensitiveEnvironmentVariable[],
    onOutput?: SandboxOutputObserver
  ): Promise<SandboxExecResult> {
    input = ownExecInput(input); const sensitive = validateSensitiveEnvironment(input, sensitiveEnv);
    const publicOutputLimit = positiveOr(input.maxOutputBytes, this.maxOutputBytes);
    try {
      const result = await this.exec(workspace, {
        ...input,
        env: {
          ...(input.env ?? {}),
          ...sensitiveEnvironmentRecord(sensitive)
        },
        maxOutputBytes: sensitiveCaptureLimit(publicOutputLimit, sensitive)
      });
      const redacted = redactSensitiveExecResult(result, sensitive, publicOutputLimit);
      emitRedactedOutput(redacted, onOutput);
      return redacted;
    } catch (error) {
      if (error instanceof SandboxError) {
        throw new SandboxError(
          error.code,
          `Sensitive sandbox execution failed. ${SANDBOX_SENSITIVE_VALUE_REDACTION}`
        );
      }
      throw new SandboxError("spawn_failed", "Sensitive sandbox execution failed.");
    }
  }

  async collectArtifacts(
    workspace: SandboxWorkspace,
    patterns: readonly string[],
    artifactFs: ArtifactFS,
    options: CollectArtifactsOptions = {}
  ): Promise<readonly ArtifactRef[]> {
    const root = await this.assertWorkspaceDir(workspace);
    // Matches are realpath-resolved (see confineToRoot); resolve the root the same way so the
    // reported relative path is clean on platforms where the temp dir is itself a symlink.
    const realRoot = await realpath(root).catch(() => root);
    const maxFiles = positiveOr(options.maxFiles, DEFAULT_MAX_COLLECT_FILES);
    const matched = await resolveArtifactMatches(root, patterns, maxFiles, ownField(options, "rejectSymlinks") === true);
    if (workspace.projectAttachment) await this.inspectSessionWorkspace(workspace);
    const refs: ArtifactRef[] = [];
    for (const filePath of matched) {
      const relative = path.relative(realRoot, filePath) || path.basename(filePath);
      // Attached projects can be replaced while glob matching runs. Read through
      // the pinned root descriptor, with the same bounded file policy as the viewer.
      let bytes: Uint8Array;
      try {
        bytes = workspace.projectAttachment
          ? (await this.readWorkspaceFile(workspace, relative)).content : await readFileInside(realRoot, filePath);
      } catch (error) {
        if (error instanceof SandboxError || error instanceof SessionWorkspaceError) throw error;
        throw new SandboxError("invalid_workspace", `Failed to read artifact '${relative}': ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      const ref = await artifactFs.put(bytes, {
        kind: "file",
        label: relative,
        metadata: {
          ...collectedArtifactMetadata(workspace.id, relative, options),
          // Project attachments retain their descriptor-confined read path; do
          // not add a host-path stat for those user-owned workspaces.
          ...(workspace.projectAttachment ? {} : { mode: (await lstat(filePath)).mode & 0o777 })
        } as JsonObject
      });
      refs.push(ref);
    }
    return refs;
  }

  /**
   * Start a long-running service in the workspace. Returns once every declared port is
   * REACHABLE (a real probe, not just a live pid), or throws a typed error with the
   * captured log tail. `hostPort === containerPort` for the local provider - the service
   * binds its own host port and this only verifies it.
   */
  async startService(workspace: SandboxWorkspace, input: StartServiceInput): Promise<ServiceRecord> {
    const rootDir = await this.assertWorkspaceDir(workspace);
    const environment = localServiceEnvironment(input); // refuse before any scope, temp setup or process
    // The service gets the workspace's temp directory, as its commands do, through its explicit env.
    const tempEnv: NodeJS.ProcessEnv = childEnvironment();
    await this.applyWorkspaceTempDirectory(workspace, tempEnv, input);
    const tempVariables = Object.fromEntries(Object.entries(tempEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const service: StartServiceInput = { ...input, ...environment, env: { ...tempVariables, ...environment.env } };
    if (workspace.projectAttachment) {
      // A durable task guardian makes even daemon-crash service cleanup discoverable.
      const scopeId = `service:${service.id}:${createId("launch")}`;
      const scope = await this.createWorkspaceTaskScope(workspace, scopeId);
      const scopeHash = createHash("sha256").update(`${workspace.id}\0${scopeId}`).digest("hex");
      try {
        const result = await this.serviceManager.startService(workspace, rootDir, { ...service, command: "python3",
          argv: ["-I", "-S", "-c", SESSION_TASK_GUARDIAN, workspace.projectAttachment.controlDir, scopeHash,
            randomBytes(16).toString("hex"), String(Number.MAX_SAFE_INTEGER), "--omega-project-session",
            projectGuardianSelection(workspace),
            service.command, ...(service.argv ?? [])] });
        this.projectServiceScopes.set(`${workspace.id}\0${result.id}`, scope);
        return result;
      } catch (error) { await scope.contain(); throw error; }
    }
    return this.serviceManager.startService(workspace, rootDir, service);
  }

  async stopService(workspace: SandboxWorkspace, serviceId: string): Promise<ServiceRecord> {
    await this.assertWorkspaceDir(workspace);
    const scope = this.projectServiceScopes.get(`${workspace.id}\0${serviceId}`);
    if (scope) {
      const result = await scope.contain();
      if (!result.contained) throw new SessionWorkspaceError("workspace_unavailable", "Project service containment failed.");
      this.projectServiceScopes.delete(`${workspace.id}\0${serviceId}`);
    }
    return this.serviceManager.stopService(workspace, serviceId);
  }

  async listServices(workspace: SandboxWorkspace): Promise<readonly ServiceRecord[]> {
    if (!(await pathExists(path.resolve(workspace.rootDir)))) {
      return this.serviceManager.listServices(workspace);
    }
    await this.assertWorkspaceDir(workspace);
    return this.serviceManager.listServices(workspace);
  }

  async serviceLogs(
    workspace: SandboxWorkspace,
    serviceId: string,
    options?: ServiceLogsOptions
  ): Promise<ServiceLogs> {
    await this.assertWorkspaceDir(workspace);
    return this.serviceManager.serviceLogs(workspace, serviceId, options);
  }

  /**
   * Pause a workspace without releasing it: its services stop, and its directory, id and ownership
   * proof stay exactly as they are. Commands are fenced by the caller (the managed layer pauses under
   * its per-sandbox fence). Idempotent: a workspace with nothing running has nothing to stop. Refuses
   * a handle this provider does not own.
   */
  async pause(workspace: SandboxWorkspace): Promise<void> {
    await this.assertWorkspaceDir(workspace);
    const prefix = `${workspace.id}\0`;
    for (const [key, scope] of [...this.projectServiceScopes]) {
      if (!key.startsWith(prefix)) continue;
      const result = await scope.contain();
      if (!result.contained) throw new SessionWorkspaceError("workspace_unavailable", "Project service containment failed.");
      this.projectServiceScopes.delete(key);
    }
    await this.serviceManager.stopAll(workspace);
    await this.reapWorkspaceOrphans(workspace.rootDir, false);
  }

  /**
   * Resume a paused workspace: prove it is still the same owned directory and hand back the same
   * handle. Its services are restarted by their owner (the managed layer), not here.
   */
  async resumePaused(workspace: SandboxWorkspace): Promise<SandboxWorkspace> {
    await this.assertWorkspaceDir(workspace);
    return workspace;
  }

  async destroyWorkspace(workspace: SandboxWorkspace): Promise<void> {
    const resolved = path.resolve(workspace.rootDir);
    if (workspace.projectAttachment || this.projectHandles.has(workspace.id)
      || [...this.projectHandles.values()].some(entry => entry.workspace.rootDir === resolved)) {
      throw new SandboxError("unsafe_destroy", "Existing project roots are not provider-owned; detach the session instead.");
    }
    const ownership = this.created.get(resolved);
    if (ownership === undefined) {
      if (await pathExists(resolved)) {
        throw new SandboxError(
          "unsafe_destroy",
          `Refusing to destroy a workspace this provider did not create: ${resolved}`
        );
      }
      return; // Already destroyed / never existed: idempotent no-op.
    }
    if (
      workspace.id !== ownership.workspaceId ||
      workspace.providerId !== this.providerId ||
      workspace.recoveryToken !== (this.sessionHandles.get(resolved)?.recoveryToken ?? ownership.recoveryToken)
    ) {
      throw new SandboxError("unsafe_destroy", `Refusing to destroy workspace with a mismatched ownership handle: ${resolved}`);
    }
    if (this.sessionHandles.has(resolved)) {
      await localSessionRequest({ workspace, action: "inspect", approvedBaseDir: ownership.baseDir });
      await this.serviceManager.stopAll(workspace);
      await this.reapWorkspaceOrphans(resolved, true);
      await makeTreeRemovable(resolved);
      await localSessionRequest({ workspace, action: "destroy", approvedBaseDir: ownership.baseDir });
      this.created.delete(resolved);
      this.sessionHandles.delete(resolved);
      await this.releaseTempDirectory(resolved);
      return;
    }
    let inspected;
    try {
      inspected = await verifyLocalWorkspaceCleanupOwnership(
        ownership.baseDir,
        workspace,
        ownership.ownershipScope
      );
    } catch (error) {
      throw new SandboxError("unsafe_destroy", `Could not prove owned workspace before destroy: ${resolved}`, {
        cause: error
      });
    }
    if (
      inspected.ownership !== undefined &&
      (inspected.ownership.workspaceId !== ownership.workspaceId ||
        inspected.ownership.recoveryToken !== ownership.recoveryToken ||
        inspected.ownership.device !== ownership.device ||
        inspected.ownership.inode !== ownership.inode)
    ) {
      throw new SandboxError("unsafe_destroy", `Refusing to destroy a workspace with replaced ownership proof: ${resolved}`);
    }
    // Services and orphaned background command trees die with the sandbox only after the ownership handle is proven.
    await this.serviceManager.stopAll(workspace);
    await this.reapWorkspaceOrphans(resolved, true);
    if (inspected.rootExists) {
      const recheckedRoot = await this.assertWorkspaceDir(workspace);
      assertDestroyable(recheckedRoot, ownership.baseDir);
      await makeTreeRemovable(recheckedRoot);
      await rm(recheckedRoot, { recursive: true, force: true });
    }
    if (inspected.ownership !== undefined) {
      await removeLocalWorkspaceOwnership(ownership, { requireRootAbsent: true });
    }
    this.created.delete(resolved);
    await this.releaseTempDirectory(resolved);
  }

  /**
   * Points `env`'s `TMPDIR`, `TMP` and `TEMP` at the workspace's private temp directory, made by its first
   * command or service and deleted with the workspace. A temp variable the caller set in `env`, or passed
   * through from a host that has it, keeps its value.
   */
  private async applyWorkspaceTempDirectory(
    workspace: SandboxWorkspace,
    env: NodeJS.ProcessEnv,
    input: { readonly env?: Readonly<Record<string, string>> | undefined; readonly envPassthrough?: readonly string[] | undefined }
  ): Promise<void> {
    // As the caller set them, never as `Object.prototype` holds them; a host variable only when `process.env` holds it.
    const explicit = [...Object.keys(ownField(input, "env") ?? {}), ...(ownField(input, "envPassthrough") ?? []).filter((name) => hostVariable(name) !== undefined)];
    const tempKey = path.resolve(workspace.rootDir);
    let temp = this.tempDirectories.get(tempKey);
    if (temp === undefined) {
      temp = new SandboxTempDirectory();
      this.tempDirectories.set(tempKey, temp);
    }
    await temp.applyTo(env, explicit);
  }

  /** Deletes a destroyed workspace's private temp directory; one that cannot be deleted goes at process exit. */
  private async releaseTempDirectory(rootDir: string): Promise<void> {
    const temp = this.tempDirectories.get(rootDir);
    this.tempDirectories.delete(rootDir);
    await temp?.release();
  }
  private async inspectTaskWorkspace(workspace: SandboxWorkspace): Promise<void> { let inspected = false; await this.assertWorkspaceDir(workspace, () => { inspected = true; }); if (!inspected) await localSessionRequest({ workspace, action: "inspect", approvedBaseDir: ownField(this.sessionOwnership(workspace), "baseDir")! }); }
  /** Validate that a workspace handle points at an existing directory. Throws `invalid_workspace`. */
  private async assertWorkspaceDir(workspace: SandboxWorkspace, onSessionInspection?: (machine: SessionWorkspaceMachineIdentity) => void): Promise<string> {
    const rootDir = workspace?.rootDir;
    if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
      throw new SandboxError("invalid_workspace", "Workspace has no rootDir.");
    }
    const resolved = path.resolve(rootDir);
    const project = this.projectHandles.get(workspace.id);
    if (project) {
      if (this.detachedProjects.has(workspace.id) || workspace.providerId !== this.providerId
        || workspace.recoveryToken !== project.workspace.recoveryToken || resolved !== project.workspace.rootDir) {
        throw new SessionWorkspaceError("workspace_unavailable", "Project attachment ownership epoch is unavailable.");
      }
      const inspected = await localSessionRequest({ workspace, action: "inspect", approvedBaseDir: project.ownership.baseDir });
      onSessionInspection?.(inspected.machine);
      return resolved;
    }
    // A fresh provider has not adopted this retained handle. Report the same ownership refusal
    // as managed workspaces so callers request explicit reconnect. Actual project/proof failures
    // remain SessionWorkspaceError results after ownership or during explicit adoption.
    if (workspace.projectAttachment) throw new SandboxError("invalid_workspace", "Project attachment has not been adopted.");
    const ownership = this.created.get(resolved);
    if (
      ownership === undefined ||
      workspace.id !== ownership.workspaceId ||
      workspace.providerId !== this.providerId ||
      workspace.recoveryToken !== (this.sessionHandles.get(resolved)?.recoveryToken ?? ownership.recoveryToken)
    ) {
      throw new SandboxError("invalid_workspace", `Workspace is not owned by this provider: ${resolved}`);
    }
    if (await pathExists(path.join(ownership.baseDir, ".omega-session-ownership", `${workspace.id}.json`))) {
      const inspected = await localSessionRequest({ workspace, action: "inspect", approvedBaseDir: ownership.baseDir });
      onSessionInspection?.(inspected.machine);
    }
    let info;
    try {
      info = await lstat(resolved, { bigint: true });
    } catch {
      info = undefined;
    }
    if (
      info === undefined ||
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.dev.toString() !== ownership.device ||
      info.ino.toString() !== ownership.inode ||
      (await realpath(resolved)) !== resolved
    ) {
      throw new SandboxError("invalid_workspace", `Workspace rootDir is not a real owned directory: ${resolved}`);
    }
    return resolved;
  }
}

// PPOLL-SANDBOX: imports are hoisted; they sit here so the change leaves every earlier line where it was.
import { ownField } from "../../own-fields.js";
import { childEnvironment, hostVariable, ownOptionCopy } from "../../sandbox-request.js";
import { ownExecInput, SANDBOX_WORKSPACE_SPEC_FIELDS } from "./exec.js";

/**
 * The service input's `env` and `envPassthrough`, read as the container provider's service start reads them
 * ({@link restrictingEnvironmentRequest}, the rule {@link LocalServiceManager} applies to the input it is given): an `env`
 * map, an `envPassthrough` list or a name in it that only `Object.prototype` holds is absent, only the map's own entries
 * and the list's own elements count, and a Proxy that only its traps make answer either field is refused with
 * `invalid_service`, naming the field and never its value. `startService` reads them first, so a refused input starts
 * no task scope and no process, and a project-attached start passes them on past its `{ ...input }` copy, which keeps
 * own fields only (an `env` a class or base object held was dropped there).
 */
/**
 * Restore owner rwx permissions (`0o700`) on owned directories inside `rootDir` (without ever
 * following symlinks) before recursive `rm`, so untrusted sandbox code cannot DoS workspace
 * teardown via `chmod 000 sub` (F-102).
 */
async function makeTreeRemovable(rootDir: string): Promise<void> {
  if (process.platform === "win32") return;
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let st;
    try {
      st = await lstat(dir);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if ((st.mode & 0o700) !== 0o700) {
      await chmod(dir, 0o700).catch(() => undefined);
    }
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(path.join(dir, entry.name));
      }
    }
  }
}

function localServiceEnvironment(input: StartServiceInput): OwnEnvironmentRequest {
  return restrictingEnvironmentRequest(input, "The service input", (message) => new SandboxError("invalid_service", message));
}

// PPOLL-SANDBOX-c: imports are hoisted; this one sits here so the change leaves every earlier line where it was.
import { restrictingEnvironmentRequest, type OwnEnvironmentRequest } from "../../sandbox-request.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { runUnguarded, runWithDispatchAcknowledgement } from "./dispatch-authority.js";



import { snapshotTaskWorkspace } from "./task-workspace-snapshot.js";

installProviderOperationBoundaries(LocalSandboxProvider.prototype, LOCAL_PUBLIC_OPERATIONS);
