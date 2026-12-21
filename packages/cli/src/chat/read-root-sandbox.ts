import os from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  type SandboxBoundedDirectoryListing,
  type SandboxBoundedListEntriesOptions,
  type SandboxDirectoryEntry,
  type SandboxListEntriesOptions
} from "@omega/core";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { chatSandboxPolicy, type ChatSandboxPolicyOptions } from "./sandbox-policy.js";

export interface ReadRootSandboxOptions {
  readonly primaryRoot: string;
  readonly getExtraReadDirs?: () => readonly string[];
  readonly containerFullAccess?: boolean;
  readonly policyOptions?: ChatSandboxPolicyOptions;
  /** Named values selected for this chat session. Values never come from project files. */
  readonly chatSecretEnv?: Readonly<Record<string, string>>;
}

export class ReadRootSandbox extends LocalSandbox {
  private readonly primaryRoot: string;
  private readonly containerFullAccess: boolean;
  private readonly getExtraReadDirs: () => readonly string[];
  private readonly chatSecretEnv = new Map<string, string>();

  constructor(options: ReadRootSandboxOptions) {
    const primaryRoot = path.resolve(options.primaryRoot);
    super(chatSandboxPolicy(primaryRoot, {
      ...(options.policyOptions ?? {}),
      ...(options.containerFullAccess === true ? { containerFullAccess: true } : {})
    }));
    this.primaryRoot = primaryRoot;
    this.containerFullAccess = options.containerFullAccess === true;
    this.getExtraReadDirs = options.getExtraReadDirs ?? (() => []);
    const selectedNames = new Set(options.policyOptions?.secretEnv ?? Object.keys(options.chatSecretEnv ?? {}));
    for (const [name, value] of Object.entries(options.chatSecretEnv ?? {})) {
      if (!selectedNames.has(name)) continue;
      this.chatSecretEnv.set(name, value);
      registerHeldSecretValues([value]);
    }
  }

  /** Add one approved named secret to this session's shell environment. */
  setChatSecret(name: string, value: string): void {
    this.chatSecretEnv.set(name, value);
    registerHeldSecretValues([value]);
  }

  // Every way output leaves `run` is masked: the result and the streamed chunks (background shell jobs
  // keep those and hand them to the model through shell_output).
  override async run(command: Parameters<LocalSandbox["run"]>[0]): ReturnType<LocalSandbox["run"]> {
    const selected = Object.fromEntries(this.chatSecretEnv);
    const values = [...this.chatSecretEnv.values()];
    const stdout = command.onStdoutChunk === undefined ? undefined : createSecretChunkMasker(values, command.onStdoutChunk);
    const stderr = command.onStderrChunk === undefined ? undefined : createSecretChunkMasker(values, command.onStderrChunk);
    const result = await super.run({
      ...command,
      env: { ...selected, ...(command.env ?? {}) },
      ...(stdout !== undefined ? { onStdoutChunk: stdout.push } : {}),
      ...(stderr !== undefined ? { onStderrChunk: stderr.push } : {})
    });
    await Promise.all([stdout?.flush(), stderr?.flush()]);
    return { ...result, stdout: maskSecretValues(result.stdout, values), stderr: maskSecretValues(result.stderr, values) };
  }

  /**
   * This subclass widens READS to the operator-added dirs, so the published confinement report must
   * widen with it — otherwise `/sandbox` would understate what the file tools actually reach.
   */
  protected override fileToolReadRoots(): readonly string[] {
    return [this.primaryRoot, ...this.extraReadRoots()];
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
    const candidates: string[] = [...this.getExtraReadDirs()];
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

function maskSecretValues(text: string, values: readonly string[]): string {
  return values
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length)
    .reduce((output, value) => output.split(value).join("[redacted]"), text);
}

/**
 * Mask `values` in a stream of chunks before `forward` sees them. A value can arrive split across two
 * chunks, so the last (longest value - 1) characters are held until the next chunk or `flush`, and a
 * value that straddles the cut is held whole.
 */
export function createSecretChunkMasker(
  values: readonly string[],
  forward: (chunk: string) => void | Promise<void>
): { readonly push: (chunk: string) => void | Promise<void>; readonly flush: () => void | Promise<void> } {
  const secrets = values.filter((value) => value.length > 0);
  const hold = Math.max(0, ...secrets.map((value) => value.length - 1));
  let pending = "";
  const emit = (text: string): void | Promise<void> => (text.length === 0 ? undefined : forward(maskSecretValues(text, secrets)));
  return {
    push: (chunk) => {
      if (secrets.length === 0) return forward(chunk);
      const buffer = pending + chunk;
      let cut = Math.max(0, buffer.length - hold);
      for (let moved = true; moved && cut > 0;) {
        moved = false;
        for (const value of secrets) {
          for (let at = buffer.indexOf(value, Math.max(0, cut - value.length + 1)); at !== -1 && at < cut; at = buffer.indexOf(value, at + 1)) {
            if (at + value.length > cut) {
              cut = at;
              moved = true;
            }
          }
        }
      }
      pending = buffer.slice(cut);
      return emit(buffer.slice(0, cut));
    },
    flush: () => {
      const rest = pending;
      pending = "";
      return emit(rest);
    }
  };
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
