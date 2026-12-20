/** The exit status used when a headless chat run reaches its wall-clock limit. */
export const CHAT_TIMEOUT_EXIT_CODE = 124;

const MAX_TIMEOUT_MS = 2_147_483_647;
const DURATION_UNITS = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const;

export interface ChatTimeoutSpec {
  readonly milliseconds?: number;
  readonly error?: string;
}

/** Parse `--timeout <duration>` from a chat launch, including the `--timeout=<duration>` spelling. */
export function parseChatTimeout(args: readonly string[]): ChatTimeoutSpec {
  const token = args.find((arg) => arg === "--timeout" || arg.startsWith("--timeout="));
  if (token === undefined) return {};
  const raw =
    token === "--timeout" ? args[args.indexOf(token) + 1] : token.slice("--timeout=".length);
  if (raw === undefined || raw.startsWith("--")) {
    return { error: "omega chat did not start: --timeout needs a duration such as 30s or 5m." };
  }
  const match = /^(\d+)(ms|s|m|h|d)$/u.exec(raw.trim());
  if (match === null) {
    return {
      error: `omega chat did not start: invalid --timeout duration "${raw}"; use a positive duration such as 30s or 5m.`,
    };
  }
  const value = Number(match[1]) * DURATION_UNITS[match[2] as keyof typeof DURATION_UNITS];
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    return {
      error: "omega chat did not start: --timeout must be between 1ms and 24d 20h 31m 23s.",
    };
  }
  return { milliseconds: value };
}

export function formatChatTimeout(milliseconds: number): string {
  if (milliseconds % 86_400_000 === 0) return `${milliseconds / 86_400_000}d`;
  if (milliseconds % 3_600_000 === 0) return `${milliseconds / 3_600_000}h`;
  if (milliseconds % 60_000 === 0) return `${milliseconds / 60_000}m`;
  if (milliseconds % 1_000 === 0) return `${milliseconds / 1_000}s`;
  return `${milliseconds}ms`;
}
