import os from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  type SandboxBoundedDirectoryListing,
  type SandboxBoundedListEntriesOptions,
  type SandboxDirectoryEntry,
  type SandboxListEntriesOptions
} from "@omega/core";
import { chatSandboxPolicy, type ChatSandboxPolicyOptions } from "./sandbox-policy.js";

export interface ReadRootSandboxOptions {
  readonly primaryRoot: string;
  readonly getExtraReadDirs?: () => readonly string[];
  /** Session-scoped roots granted file-tool writes by the operator. */
  readonly getExtraWritableDirs?: () => readonly string[];
  readonly containerFullAccess?: boolean;
  readonly policyOptions?: ChatSandboxPolicyOptions;
}

export class ReadRootSandbox extends LocalSandbox {
  private readonly primaryRoot: string;
  private readonly containerFullAccess: boolean;
  private readonly getExtraReadDirs: () => readonly string[];
  private readonly getExtraWritableDirs: () => readonly string[];
  private readonly policyOptions: ChatSandboxPolicyOptions;

  constructor(options: ReadRootSandboxOptions) {
    const primaryRoot = path.resolve(options.primaryRoot);
    const policyOptions = {
      ...(options.policyOptions ?? {}),
      ...(options.containerFullAccess === true ? { containerFullAccess: true } : {})
    };
    super(chatSandboxPolicy(primaryRoot, policyOptions));
    this.primaryRoot = primaryRoot;
    this.containerFullAccess = options.containerFullAccess === true;
    this.getExtraReadDirs = options.getExtraReadDirs ?? (() => []);
    this.getExtraWritableDirs = options.getExtraWritableDirs ?? (() => []);
    this.policyOptions = policyOptions;
  }

  /**
   * This subclass widens READS to the operator-added dirs, so the published confinement report must
   * widen with it — otherwise `/sandbox` would understate what the file tools actually reach.
   */
  protected override fileToolReadRoots(): readonly string[] {
    return [this.primaryRoot, ...this.extraReadRoots()];
  }

  /** The dynamic writable roots are explicit session grants, not the read-only `/add-dir` roots. */
  protected extraWritableRoots(): readonly string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    for (const entry of this.getExtraWritableDirs()) {
      if (entry.trim().length === 0) continue;
      const root = path.resolve(this.primaryRoot, entry);
      if (root === this.primaryRoot || seen.has(root)) continue;
      seen.add(root);
      roots.push(root);
    }
    return roots;
  }

  override async writeFile(filePath: string, content: string): Promise<void> {
    const root = this.writableRootFor(filePath);
    return root === undefined
      ? super.writeFile(filePath, content)
      : this.withExtraWritableRoot(root, this.absolutePath(filePath), (sandbox, routedPath) => sandbox.writeFile(routedPath, content));
  }

  override async writeFileBytes(filePath: string, content: Uint8Array): Promise<void> {
    const root = this.writableRootFor(filePath);
    return root === undefined
      ? super.writeFileBytes(filePath, content)
      : this.withExtraWritableRoot(root, this.absolutePath(filePath), (sandbox, routedPath) => sandbox.writeFileBytes(routedPath, content));
  }

  override async deleteFile(filePath: string): Promise<void> {
    const root = this.writableRootFor(filePath);
    return root === undefined
      ? super.deleteFile(filePath)
      : this.withExtraWritableRoot(root, this.absolutePath(filePath), (sandbox, routedPath) => sandbox.deleteFile(routedPath));
  }

  override async moveFile(from: string, to: string, options = {}): Promise<void> {
    const root = this.commonWritableRoot(from, to);
    return root === undefined
      ? super.moveFile(from, to, options)
      : this.withExtraWritableRoot(root, this.absolutePath(from), (sandbox, fromPath) => sandbox.moveFile(fromPath, this.absolutePath(to), options));
  }

  override async copyFile(from: string, to: string, options = {}): Promise<void> {
    const root = this.commonWritableRoot(from, to);
    return root === undefined
      ? super.copyFile(from, to, options)
      : this.withExtraWritableRoot(root, this.absolutePath(from), (sandbox, fromPath) => sandbox.copyFile(fromPath, this.absolutePath(to), options));
  }

  override async deleteDirectory(dirPath: string, options = {}): Promise<void> {
    const root = this.writableRootFor(dirPath);
    return root === undefined
      ? super.deleteDirectory(dirPath, options)
      : this.withExtraWritableRoot(root, this.absolutePath(dirPath), (sandbox, routedPath) => sandbox.deleteDirectory(routedPath, options));
  }

  private absolutePath(requestedPath: string): string {
    return path.isAbsolute(requestedPath) ? path.resolve(requestedPath) : path.resolve(this.primaryRoot, requestedPath);
  }

  private writableRootFor(requestedPath: string): string | undefined {
    const resolved = this.absolutePath(requestedPath);
    return this.extraWritableRoots().find((root) => isPathInsideRoot(root, resolved));
  }

  private commonWritableRoot(from: string, to: string): string | undefined {
    const fromRoot = this.writableRootFor(from);
    const toRoot = this.writableRootFor(to);
    return fromRoot !== undefined && fromRoot === toRoot ? fromRoot : undefined;
  }

  private async withExtraWritableRoot<T>(
    root: string,
    requestedPath: string,
    operation: (sandbox: LocalSandbox, routedPath: string) => Promise<T>
  ): Promise<T> {
    if (!isPathInsideRoot(root, requestedPath)) {
      throw new Error(`Sandbox writable root escape: ${requestedPath}`);
    }
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, this.policyOptions));
    try {
      return await operation(sandbox, path.relative(root, requestedPath));
    } finally {
      await sandbox.dispose();
    }
  }

  override async readFile(filePath: string): Promise<string> {
    let primaryError: unknown;
    try {
      return await super.readFile(filePath);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(filePath, primaryError, (sandbox, routedPath) => sandbox.readFile(routedPath));
  }

  // The file-ops floor (dca0ef79) made file_read/file_list PREFER readFileBytes/listEntries when the
  // sandbox offers them; LocalSandbox does, so without these overrides the preferred methods bypass
  // the extra-read-root fallback entirely and `/sandbox-add-read-dir` silently stops working.
  override async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    let primaryError: unknown;
    try {
      return await super.readFileBytes(filePath, maxBytes);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(
      filePath,
      primaryError,
      (sandbox, routedPath) => sandbox.readFileBytes(routedPath, maxBytes)
    );
  }

  override async listFiles(dirPath: string): Promise<string[]> {
    let primaryError: unknown;
    try {
      return await super.listFiles(dirPath);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(dirPath, primaryError, (sandbox, routedPath) => sandbox.listFiles(routedPath));
  }

  override async listEntries(
    dirPath: string,
    options?: SandboxListEntriesOptions
  ): Promise<readonly SandboxDirectoryEntry[]> {
    let primaryError: unknown;
    try {
      return await super.listEntries(dirPath, options);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(
      dirPath,
      primaryError,
      (sandbox, routedPath) => sandbox.listEntries(routedPath, options)
    );
  }

  override async listEntriesBounded(
    dirPath: string,
    options: SandboxBoundedListEntriesOptions
  ): Promise<SandboxBoundedDirectoryListing> {
    let primaryError: unknown;
    try {
      return await super.listEntriesBounded(dirPath, options);
    } catch (error) {
      primaryError = error;
    }
    return this.withExtraReadRoot(
      dirPath,
      primaryError,
      (sandbox, routedPath) => sandbox.listEntriesBounded(routedPath, options)
    );
  }

  private async withExtraReadRoot<T>(
    requestedPath: string,
    primaryError: unknown,
    operation: (sandbox: LocalSandbox, routedPath: string) => Promise<T>
  ): Promise<T> {
    let lastExtraError: unknown;
    for (const root of this.extraReadRoots()) {
      const routedPath = routePathInsideRoot(this.primaryRoot, root, requestedPath);
      if (routedPath === undefined) {
        continue;
      }
      try {
        return await operation(
          new LocalSandbox(chatSandboxPolicy(root, this.containerFullAccess ? { containerFullAccess: true } : {})),
          routedPath
        );
      } catch (error) {
        lastExtraError = error;
      }
    }
    throw lastExtraError ?? primaryError;
  }

  protected extraReadRoots(): readonly string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    const candidates: string[] = [...this.getExtraReadDirs(), ...this.getExtraWritableDirs()];
    if (this.containerFullAccess) {
      candidates.push(os.tmpdir(), "/tmp");
    }
    for (const entry of candidates) {
      if (entry.trim().length === 0) {
        continue;
      }
      const root = path.resolve(this.primaryRoot, entry);
      if (root === this.primaryRoot || seen.has(root)) {
        continue;
      }
      seen.add(root);
      roots.push(root);
    }
    return roots;
  }
}

export function createReadRootSandbox(options: ReadRootSandboxOptions): ReadRootSandbox {
  return new ReadRootSandbox(options);
}

function routePathInsideRoot(primaryRoot: string, root: string, requestedPath: string): string | undefined {
  const resolved = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(primaryRoot, requestedPath);
  return isPathInsideRoot(root, resolved) ? resolved : undefined;
}

function isPathInsideRoot(root: string, resolved: string): boolean {
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}
