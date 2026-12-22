import { parseChatUserId } from "./chat-user-id.js";
import { valueAfter } from "./utils.js";

/**
 * The launch flags that pick which record a session resumes: where it is stored, and the project
 * (`resolveProjectId`) a saved record must match. A resume without them finds no record.
 */
const SESSION_LOCATION_FLAGS = [
  "--workspace",
  "--session-store",
  "--memory-store",
  "--project",
  "--workspace-id",
] as const;

/**
 * The command that reopens this session: `omega chat --session <id>` plus the launch's own store
 * location and project flags, its `--user` (`parseChatUserId`, which also reads `--user-id` and `--user=<id>`), and
 * `extraFlags` (e.g. `--backend`/`--model`). It names the session, not `--continue`, which opens
 * whichever session in the project was saved last.
 */
export function chatSessionResumeCommand(
  args: readonly string[],
  sessionId: string,
  extraFlags: readonly string[] = [],
): string {
  const flags = [...SESSION_LOCATION_FLAGS, ...extraFlags].flatMap((flag) => {
    const value = valueAfter(args, flag);
    return value === undefined ? [] : [flag, shellWord(value)];
  });
  const parsedUser = parseChatUserId(args);
  const user =
    parsedUser.ok && parsedUser.userId !== undefined
      ? ["--user", shellWord(parsedUser.userId)]
      : [];
  return ["omega chat --session", shellWord(sessionId), ...flags, ...user].join(" ");
}

/** A flag value as a shell word: bare when it is plain, single-quoted otherwise. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:@+=-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}
