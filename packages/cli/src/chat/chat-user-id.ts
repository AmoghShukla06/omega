/**
 * `omega chat --user <id>` (alias `--user-id`): one user's memory and saved sessions inside one project.
 *
 * The project (`--project`) stays the outer boundary. With a user named:
 *  - every RunInput the chat builds carries `userId`, so automatic writes stamp the owner and recall carries it;
 *  - `remember` writes scope "user" with that owner (a workspace record naming an owner is still admitted to a query
 *    naming no owner, so a per-user fact cannot live at workspace scope);
 *  - saved sessions carry metadata `userId`, and only a chat naming the same user lists, searches or restores them.
 *
 * Absent flag: no user, and every input, policy and record the chat builds is the one it built before this flag.
 */

/** The launch flags that name the chat's user; `--user-id` is the alias. */
export const CHAT_USER_FLAGS: readonly string[] = ["--user", "--user-id"];

/** A user id: 1 to 128 of letters, digits, `.`, `_`, `@` and `-`, after trimming. */
export const CHAT_USER_ID_PATTERN = /^[A-Za-z0-9._@-]{1,128}$/;

/** The session-record metadata key holding the user a saved session belongs to. */
export const CHAT_SESSION_USER_METADATA_KEY = "userId";

/**
 * The refusal envelope (RL refusal spec r2): a code, a cause and a next step.
 *
 * Local stand-in for the Core `refusal()` constructor (fleet #20208): swap {@link chatRefusal} for it once that
 * constructor is at this base; the shape is the same.
 */
export interface ChatRefusal {
  readonly kind: "policy" | "setup" | "trust" | "limit" | "auth" | "input";
  readonly code: string;
  readonly cause: string;
  readonly next: string;
  /** Repo-relative docs/public-docs page that explains the refusal. */
  readonly docs?: string;
  readonly retryable?: boolean;
}

/** Build a refusal envelope. Local stand-in for Core `refusal()` (fleet #20208); same fields. */
export function chatRefusal(
  code: string,
  cause: string,
  next: string,
  kind: ChatRefusal["kind"],
  extra: { readonly docs?: string; readonly retryable?: boolean } = {}
): ChatRefusal {
  return {
    kind, code, cause, next,
    ...(extra.docs !== undefined ? { docs: extra.docs } : {}),
    ...(extra.retryable !== undefined ? { retryable: extra.retryable } : {})
  };
}

/** The chat flag reference, named in the `--user` refusals. */
const CHAT_USER_REFUSAL_DOCS = "https://docs.futureagi.com/docs/omega/chat";

export const MEMORY_CHAT_USER_ID_INVALID = "MEMORY_CHAT_USER_ID_INVALID";
export const MEMORY_CHAT_USER_ID_CONFLICT = "MEMORY_CHAT_USER_ID_CONFLICT";

export type ChatUserIdResolution =
  | { readonly ok: true; readonly userId: string | undefined }
  | { readonly ok: false; readonly refusal: ChatRefusal };

/**
 * Read `--user <id>` / `--user=<id>` and the `--user-id` alias from launch args.
 *
 * Absent: `{ ok: true, userId: undefined }`. A flag with no value, an empty or blank value, or a value outside
 * {@link CHAT_USER_ID_PATTERN} after trimming is refused; so are two different ids.
 */
export function parseChatUserId(args: readonly string[]): ChatUserIdResolution {
  let found: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    const separator = token.indexOf("=");
    const flag = separator < 0 ? token : token.slice(0, separator);
    if (!CHAT_USER_FLAGS.includes(flag)) continue;
    const raw = separator < 0 ? args[index + 1] : token.slice(separator + 1);
    if (separator < 0 && raw !== undefined && !raw.startsWith("--")) index += 1;
    const value = raw === undefined || (separator < 0 && raw.startsWith("--")) ? "" : raw.trim();
    if (!CHAT_USER_ID_PATTERN.test(value)) {
      return {
        ok: false,
        refusal: chatRefusal(
          MEMORY_CHAT_USER_ID_INVALID,
          `${flag} needs a user id of 1 to 128 letters, digits, dots, underscores, at signs or hyphens.`,
          "Pass --user <id>, for example --user dana, or leave the flag off for a chat with no user.",
          "input",
          { docs: CHAT_USER_REFUSAL_DOCS, retryable: false }
        )
      };
    }
    if (found !== undefined && found !== value) {
      return {
        ok: false,
        refusal: chatRefusal(
          MEMORY_CHAT_USER_ID_CONFLICT,
          "--user and --user-id name two different user ids; a chat has one user.",
          "Pass one --user <id> for this chat.",
          "input",
          { docs: CHAT_USER_REFUSAL_DOCS, retryable: false }
        )
      };
    }
    found = value;
  }
  return { ok: true, userId: found };
}

/** The refusal for these launch args, or undefined when the user flags are absent or valid. */
export function chatUserIdLaunchRefusal(args: readonly string[]): ChatRefusal | undefined {
  const resolution = parseChatUserId(args);
  return resolution.ok ? undefined : resolution.refusal;
}

/**
 * The refusal as the CLI prints it: two lines, `<cause>` then `Next: <next>` (stderr), or with `--json` one line
 * `{"refusal": {code, cause, next, kind}}`.
 */
export function formatChatRefusal(refusal: ChatRefusal, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ refusal })}\n`;
  }
  return `${refusal.cause}\nNext: ${refusal.next}\n`;
}

/**
 * Saved-session admission by user, mirroring the session-scope memory law (memory.ts:12976-12979): a record's user
 * must equal the chat's user, a record with no user counting as equal only to a chat with no user.
 */
export function sessionUserMatches(recordUserId: string | undefined, userId: string | undefined): boolean {
  const recordUser = recordUserId === undefined || recordUserId.length === 0 ? undefined : recordUserId;
  const chatUser = userId === undefined || userId.length === 0 ? undefined : userId;
  return recordUser === chatUser;
}
