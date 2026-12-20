import { execFile as nodeExecFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { DurableRunStore, JsonValue, LocalSandbox, SandboxRunCommand } from "@omega/core";
import type { ChatCommandIo } from "./types.js";
import { launchFlagValue } from "./workspace-launch-flags.js";

/** Durable metadata key for the runtime that owns a chat session's commands and files. */
export const CHAT_WORKSPACE_RUNTIME_METADATA_KEY = "workspaceRuntime" as const;
export const CHAT_WORKSPACE_RUNTIME_PROTOCOL = "omega-chat-workspace-runtime/v1" as const;

export type WorkspaceRuntime =
  { readonly kind: "native" } | { readonly kind: "wsl"; readonly distro: string };

export interface WorkspaceRuntimeMetadata {
  readonly protocol: typeof CHAT_WORKSPACE_RUNTIME_PROTOCOL;
  readonly kind: WorkspaceRuntime["kind"];
  readonly distro?: string;
}

type ExecFile = (
  file: string,
  args: readonly string[],
  options: { readonly encoding: "utf8" },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const execFile = promisify(nodeExecFile) as unknown as ExecFile;
const WORKSPACE_RUNTIME_FLAGS = ["--workspace-runtime"] as const;

export function workspaceRuntimeArg(args: readonly string[]): string | undefined {
  for (const flag of WORKSPACE_RUNTIME_FLAGS) {
    const value = launchFlagValue(args, flag);
    if (value.present) return value.value;
  }
  return undefined;
}

/** Parse and validate the stable, user-facing runtime value without touching the host. */
export function parseWorkspaceRuntimeValue(value: string): WorkspaceRuntime {
  const normalized = value.trim();
  if (normalized.toLowerCase() === "native") return { kind: "native" };
  if (normalized.toLowerCase().startsWith("wsl:")) {
    const distro = normalized.slice(normalized.indexOf(":") + 1).trim();
    if (distro.length > 0) return { kind: "wsl", distro };
  }
  throw new Error(`--workspace-runtime must be native or wsl:<distribution>, not "${value}".`);
}

/** `wsl.exe -l -q` emits NUL-separated names on some Windows builds and CRLF on others. */
export function parseWslDistributionList(output: string): string[] {
  const names = output
    .replace(/\uFEFF/g, "")
    .replace(/\u0000/g, "")
    .split(/\r?\n/u)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return [...new Set(names)];
}

export async function listWslDistributions(
  platform = process.platform,
  run: ExecFile = execFile,
): Promise<readonly string[]> {
  if (platform !== "win32") return [];
  try {
    const result = await run("wsl.exe", ["--list", "--quiet"], { encoding: "utf8" });
    return parseWslDistributionList(result.stdout);
  } catch {
    return [];
  }
}

export async function resolveWorkspaceRuntimeValue(
  value: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly listDistributions?: () => Promise<readonly string[]>;
  } = {},
): Promise<WorkspaceRuntime> {
  const runtime = parseWorkspaceRuntimeValue(value);
  if (runtime.kind === "native") return runtime;
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    throw new Error(
      "WSL runtimes are available only on Windows; use --workspace-runtime native here.",
    );
  }
  const distributions = await (
    options.listDistributions ?? (() => listWslDistributions(platform))
  )();
  const selected = distributions.find(
    (name) => name.toLowerCase() === runtime.distro.toLowerCase(),
  );
  if (selected === undefined) {
    const available = distributions.length > 0 ? distributions.join(", ") : "none detected";
    throw new Error(
      `WSL distribution "${runtime.distro}" was not found. Available distributions: ${available}.`,
    );
  }
  return { kind: "wsl", distro: selected };
}

export function workspaceRuntimeMetadata(runtime: WorkspaceRuntime): WorkspaceRuntimeMetadata {
  return {
    protocol: CHAT_WORKSPACE_RUNTIME_PROTOCOL,
    kind: runtime.kind,
    ...(runtime.kind === "wsl" ? { distro: runtime.distro } : {}),
  };
}

export function restoreWorkspaceRuntime(value: unknown): WorkspaceRuntime | undefined {
  if (typeof value === "string") {
    try {
      return parseWorkspaceRuntimeValue(value);
    } catch {
      return undefined;
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.protocol !== CHAT_WORKSPACE_RUNTIME_PROTOCOL ||
    (record.kind !== "native" && record.kind !== "wsl")
  )
    return undefined;
  if (record.kind === "native") return { kind: "native" };
  return typeof record.distro === "string" && record.distro.trim().length > 0
    ? { kind: "wsl", distro: record.distro.trim() }
    : undefined;
}

export async function persistWorkspaceRuntime(
  store: DurableRunStore,
  recordId: string,
  runtime: WorkspaceRuntime,
): Promise<void> {
  await store.update(recordId, {
    metadata: {
      [CHAT_WORKSPACE_RUNTIME_METADATA_KEY]: workspaceRuntimeMetadata(
        runtime,
      ) as unknown as JsonValue,
    },
  });
}

/** Find a saved runtime for an explicit `--session`; a new session starts native until it is saved. */
export async function resolveWorkspaceRuntimeForLaunch(
  args: readonly string[],
  workspaceRoot: string,
  io: ChatCommandIo,
): Promise<WorkspaceRuntime> {
  const explicit = workspaceRuntimeArg(args);
  if (explicit !== undefined) return resolveWorkspaceRuntimeValue(explicit);
  const sessionId = launchFlagValue(args, "--session").value;
  if (sessionId === undefined) return { kind: "native" };
  const [{ openChatSessionStore }, { resolveProjectId }] = await Promise.all([
    import("./session-controls.js"),
    import("./agent-runtime.js"),
  ]);
  const store = io.sessionStore ?? openChatSessionStore(args, workspaceRoot);
  let restored: WorkspaceRuntime | undefined;
  try {
    const projectId = resolveProjectId(args, workspaceRoot);
    const record = (await store.list())
      .filter((candidate) => {
        const metadata = candidate.metadata;
        return metadata?.chatSessionId === sessionId && metadata?.projectId === projectId;
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    restored = restoreWorkspaceRuntime(record?.metadata?.[CHAT_WORKSPACE_RUNTIME_METADATA_KEY]);
  } catch {
    return { kind: "native" };
  }
  return restored === undefined
    ? { kind: "native" }
    : resolveWorkspaceRuntimeValue(workspaceRuntimeDisplayValue(restored));
}

export function workspaceRuntimeDisplayValue(runtime: WorkspaceRuntime): string {
  return runtime.kind === "native" ? "native" : `wsl:${runtime.distro}`;
}

export function workspaceRuntimeStatusLabel(runtime: WorkspaceRuntime): string {
  return runtime.kind === "native" ? "native" : `WSL · ${runtime.distro}`;
}

export function windowsPathToWsl(value: string): string {
  const drivePath = /^([A-Za-z]):[\\/](.*)$/u.exec(value);
  if (drivePath !== null) {
    const tail = drivePath[2]!.replace(/[\\/]+/g, "/");
    return `/mnt/${drivePath[1]!.toLowerCase()}/${tail}`;
  }
  return value.replace(/\\/g, "/");
}

/** Convert one governed command to the selected distro while keeping the host sandbox as the policy gate. */
export function workspaceRuntimeCommand(
  command: SandboxRunCommand,
  runtime: WorkspaceRuntime,
  workspaceRoot: string,
  platform = process.platform,
): SandboxRunCommand {
  if (runtime.kind === "native") return command;
  if (platform !== "win32") throw new Error("WSL runtimes are available only on Windows.");
  const hostCwd =
    command.cwd === undefined
      ? workspaceRoot
      : platform === "win32"
        ? path.win32.resolve(workspaceRoot, command.cwd)
        : path.resolve(workspaceRoot, command.cwd);
  return {
    ...command,
    command: "wsl.exe",
    args: [
      "--distribution",
      runtime.distro,
      "--cd",
      windowsPathToWsl(hostCwd),
      "--",
      command.command,
      ...(command.args ?? []),
    ],
    cwd: workspaceRoot,
  };
}

/** Wrap a session sandbox in place so every shell, git, and terminal command uses the chosen runtime. */
export function wrapSandboxForWorkspaceRuntime<T extends LocalSandbox>(
  sandbox: T,
  runtime: WorkspaceRuntime,
  workspaceRoot: string,
  platform = process.platform,
): T {
  if (runtime.kind === "native") return sandbox;
  const run = sandbox.run.bind(sandbox);
  sandbox.run = ((command: SandboxRunCommand) =>
    run(workspaceRuntimeCommand(command, runtime, workspaceRoot, platform))) as T["run"];
  return sandbox;
}
