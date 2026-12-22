const HEADLESS_EXIT_GRACE_MS = 2_000;

type ActiveResource = { readonly constructor?: { readonly name?: unknown } };

export interface HeadlessExitOptions {
  readonly enabled: boolean;
  readonly delayMs?: number;
  readonly getActiveHandles?: () => readonly ActiveResource[];
  readonly getActiveRequests?: () => readonly ActiveResource[];
  readonly exit?: (code: number) => never | void;
  readonly write?: (text: string) => void;
}

function resourceName(resource: ActiveResource, prefix: string): string {
  const name = resource.constructor?.name;
  return `${prefix}${typeof name === "string" && name.length > 0 ? name : "unknown"}`;
}

export function activeResourceNames(
  handles: readonly ActiveResource[],
  requests: readonly ActiveResource[] = [],
): readonly string[] {
  return [
    ...handles.map((handle) => resourceName(handle, "handle:")),
    ...requests.map((request) => resourceName(request, "request:")),
  ];
}

/**
 * Give a completed headless command a final chance to drain. The timer is unref'd so a clean command exits naturally;
 * when a child, socket or request keeps Node alive, the diagnostic and exit are deterministic instead of hanging CI.
 */
export function armHeadlessExit(
  options: HeadlessExitOptions,
): ReturnType<typeof setTimeout> | undefined {
  if (!options.enabled) return undefined;
  const runtimeProcess = process as NodeJS.Process & {
    _getActiveHandles?: () => ActiveResource[];
    _getActiveRequests?: () => ActiveResource[];
  };
  const getHandles = options.getActiveHandles ?? (() => runtimeProcess._getActiveHandles?.() ?? []);
  const getRequests =
    options.getActiveRequests ?? (() => runtimeProcess._getActiveRequests?.() ?? []);
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const write = options.write ?? ((text: string) => process.stderr.write(text));
  const timer = setTimeout(() => {
    const resources = activeResourceNames(getHandles(), getRequests());
    if (resources.length === 0) return;
    const code = typeof process.exitCode === "number" ? process.exitCode : 0;
    write(`omega: headless chat completed with open resources: ${resources.join(", ")}\n`);
    exit(code);
  }, options.delayMs ?? HEADLESS_EXIT_GRACE_MS);
  timer.unref();
  return timer;
}

const CHAT_VALUE_FLAGS = new Set([
  "--backend",
  "--model",
  "--session",
  "--continue",
  "--timeout",
  "--workspace",
  "--project",
  "--workspace-id",
  "--user",
  "--user-id",
  "--memory-store",
  "--session-store",
  "--learning",
  "--max-retries",
  "--max-turns",
  "--token-budget",
  "--cost-budget-usd",
  "--max-budget-usd",
  "--input-format",
  "--output-schema",
  "--trust-directory",
  "--forged-tool-store",
  "--mcp",
  "--brain-dir",
  "--atif-path",
  "--effort",
  "--reasoning-effort",
  "--context-window",
  "--max-output-tokens",
  "--permission-profile",
  "--sandbox-network",
  "--sandbox-egress-allowlist",
  "--org",
]);

function hasChatPromptArgument(args: readonly string[]): boolean {
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") return index + 1 < args.length;
    if (token.startsWith("--")) {
      if (!token.includes("=") && CHAT_VALUE_FLAGS.has(token) && !args[index + 1]?.startsWith("--"))
        index += 1;
      continue;
    }
    if (!token.startsWith("-")) return true;
  }
  return false;
}

export function isHeadlessChatLaunch(args: readonly string[]): boolean {
  if (args[0] !== "chat" || args.includes("--tui")) return false;
  if (
    args.includes("--json") ||
    args.includes("--events") ||
    args.includes("--classic") ||
    args.includes("--no-tui")
  )
    return true;
  return hasChatPromptArgument(args) || !process.stdin.isTTY || !process.stdout.isTTY;
}
