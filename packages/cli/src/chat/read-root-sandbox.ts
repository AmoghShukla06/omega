import os from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  type SandboxBoundedDirectoryListing,
  type SandboxBoundedListEntriesOptions,
  type SandboxDirectoryEntry,
  type SandboxListEntriesOptions,
  type SandboxSearchProtection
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

  /**
   * The primary root's rule, with the reads the operator allowed inside the workspace: a protected folder added as a read
   * dir is searched as `file_read` reads it, under that dir's own rules. A search never leaves the primary root.
   */
  override async searchProtection(searchPath: string): Promise<SandboxSearchProtection | undefined> {
    const allowed = await this.allowedInsideWorkspace();
    if (allowed.length === 0) return super.searchProtection(searchPath);
    const allowedPath = async (filePath: string): Promise<boolean> => {
      const resolved = path.resolve(this.primaryRoot, filePath);
      for (const { root, protection } of allowed) {
        if (isPathInsideRoot(root, resolved) && await protection?.protectedPathOf(resolved) === undefined) return true;
      }
      return false;
    };
    const resolvedSearch = path.resolve(this.primaryRoot, searchPath);
    let primary: SandboxSearchProtection | undefined;
    try {
      primary = await super.searchProtection(searchPath);
    } catch (error) {
      const within = allowed.find(({ root }) => isPathInsideRoot(root, resolvedSearch));
      if (within === undefined) throw error;
      // Refused by the primary rules only: the added dir answers for everything below the search path.
      const own = await within.sandbox.searchProtection(resolvedSearch).catch(() => { throw error; });
      return {
        excluded: (own?.excluded ?? []).map((entry) => ({ ...entry, fromRoot: `${path.relative(this.primaryRoot, resolvedSearch)}/${entry.fromSearch}` })),
        protectedPathOf: async (filePath) => own?.protectedPathOf(path.resolve(this.primaryRoot, filePath)),
        readAllowed: true
      };
    }
    if (primary === undefined) return undefined;
    const rule = primary.protectedPathOf;
    return {
      // An entry that holds an allowed dir is walked; the check of each result decides what is shown from it.
      excluded: primary.excluded.filter((entry) => !allowed.some(({ root }) => isPathInsideRoot(path.join(this.primaryRoot, entry.fromRoot), root))),
      protectedPathOf: async (filePath) => {
        const refused = await rule(filePath);
        return refused === undefined || await allowedPath(filePath) ? undefined : refused;
      }
    };
  }

  /** The operator's read dirs inside the primary root, each with the rules `file_read` applies in it. */
  private async allowedInsideWorkspace(): Promise<readonly { readonly root: string; readonly sandbox: LocalSandbox; readonly protection: SandboxSearchProtection | undefined }[]> {
    const roots = this.extraReadRoots().filter((root) => isPathInsideRoot(this.primaryRoot, root));
    const allowed = await Promise.all(roots.map(async (root) => {
      const sandbox = new LocalSandbox(chatSandboxPolicy(root, this.containerFullAccess ? { containerFullAccess: true } : {}));
      try {
        return [{ root, sandbox, protection: await sandbox.searchProtection(root) }];
      } catch {
        return []; // Gone, or a home credential store: file_read refuses it too.
      }
    }));
    return allowed.flat();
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
