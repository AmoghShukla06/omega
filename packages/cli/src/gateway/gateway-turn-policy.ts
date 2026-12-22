/**
 * Two policies of the local `omega gateway` bot, kept pure so they are tested without a bot:
 *
 * - SESSION CONTINUITY. The bot drives one chat session per conversation (`gateway-sessions.ts`). A DM's
 *   session is named after the platform and the chat (`gateway-telegram-<id>`) and passed to the chat
 *   controller as `--session`, so a restart in the same working directory resumes the conversation.
 *   `--session <id>` picks another saved session for the single operator's DM; `--new-session` starts
 *   fresh conversations for this run. The gateway supplies one fresh id for that run so a rebuilt
 *   runner keeps the same conversation.
 * - FAILURE TEXT. A failed turn's decorated error can carry the provider's raw message, which can
 *   name the model endpoint's URL. The chat gets the fixed headline only; the full text goes to the
 *   bot's terminal.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { knownTurnFailureHeadline } from "../chat/turn-failure-headlines.js";

const FAILURE_HEADLINE = /^Message (failed|stopped)\b/u;
const TERMINAL_NOTE = "The details are in the bot's terminal.";

/** The stable session id for one platform and operator. */
export function gatewaySessionId(platform: string, operatorId: string): string {
  return `gateway-${platform}-${operatorId.replace(/[^A-Za-z0-9_-]/gu, "_")}`;
}

/**
 * The args the chat controller runs with: the gateway's own args plus `--session <stable id>`,
 * unless they already name a `--session`; `--new-session` drops the stable id unless the gateway gives
 * it a per-run fresh id.
 */
export function gatewayControllerArgs(args: readonly string[], stableSessionId: string, freshSessionId?: string): string[] {
  const own = args.filter((arg) => arg !== "--new-session");
  if (own.includes("--session")) return own;
  if (own.length !== args.length) {
    return freshSessionId === undefined ? own : [...own, "--session", freshSessionId];
  }
  return [...own, "--session", stableSessionId];
}

/** Every flag that takes a value and names the chat session, the memory project or a store. */
const SESSION_FLAGS = new Set(["--session"]);
const PROJECT_FLAGS = new Set(["--project", "--workspace-id"]);
const STORE_FLAGS = new Set(["--session-store", "--memory-store", "--brain-dir"]);

function withoutFlags(args: readonly string[], flags: ReadonlySet<string>, bare: ReadonlySet<string> = new Set()): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (flags.has(arg)) { i += 1; continue; }
    if (bare.has(arg)) continue;
    kept.push(arg);
  }
  return kept;
}

/**
 * The args for one sender's chat runner. `keepExplicitSession: false` drops a `--session <id>` the
 * operator passed (it names the operator's own DM session, not this one). `user` (set when the bot
 * admits more than one user) replaces `--project`/`--workspace-id` with the user's own project and
 * points the session store, the memory store and the society brain into the user's own directory
 * (the bot refuses `--solo` and the store flags with several users, so none is dropped silently), so one user's conversations, saved
 * facts and learned insights are not found from another user's chat.
 */
export function gatewaySenderArgs(
  args: readonly string[],
  options: { readonly keepExplicitSession: boolean; readonly user?: { readonly projectId: string; readonly dir: string } }
): string[] {
  const stripped = withoutFlags(args, new Set(["--turn-timeout"]));
  const own = options.keepExplicitSession ? stripped : withoutFlags(stripped, SESSION_FLAGS);
  if (options.user === undefined) return own;
  const { projectId, dir } = options.user;
  return [
    ...withoutFlags(own, new Set([...PROJECT_FLAGS, ...STORE_FLAGS]), new Set(["--solo"])),
    "--project", projectId,
    "--session-store", path.join(dir, "chat-sessions.json"),
    "--memory-store", path.join(dir, "chat-memory.json"),
    "--brain-dir", path.join(dir, "brain")
  ];
}

const cleanId = (value: string): string => value.replace(/[^A-Za-z0-9_-]/gu, "_");

/** A session id that is fresh for one gateway process but stable across that process's runner rebuilds. */
export function gatewayFreshSessionId(stableSessionId: string, runNonce: string): string {
  return `${stableSessionId}-run-${cleanId(runNonce)}`;
}

/** The memory project of one sender when the bot admits more than one user: `<project>-<platform>-user-<id>`. */
export function gatewaySenderProjectId(project: string, platform: string, userId: string): string {
  return `${project}-${cleanId(platform)}-user-${cleanId(userId)}`;
}

/**
 * The directory that holds one sender's stores when the bot admits more than one user:
 * `<omega home>/gateway/<workspace digest>/<platform>-user-<id>-<digest>`. It is under the Omega home, not in the
 * working directory, so the chat agent's file and shell tools (which act in the working directory) do not
 * reach one user's memory, sessions or brain from another user's chat. The digests keep two workspaces, and
 * two ids that clean to the same characters, apart.
 */
export function gatewaySenderDir(workspaceRoot: string, platform: string, userId: string, env: NodeJS.ProcessEnv = process.env): string {
  const digest = createHash("sha256").update(JSON.stringify([platform, userId])).digest("hex").slice(0, 8);
  const workspace = createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 8);
  return path.join(connectHomeDir(env), "gateway", workspace, `${cleanId(platform)}-user-${cleanId(userId)}-${digest}`);
}

/** A path with its nearest existing ancestor's symlinks resolved, so two paths compare as the filesystem sees them. */
function resolvedPath(target: string): string {
  const absolute = path.resolve(target);
  let existing = absolute;
  while (!existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  try {
    return path.join(realpathSync(existing), path.relative(existing, absolute));
  } catch {
    return absolute;
  }
}

/**
 * The per-user store root, `<omega home>/gateway`, when it lies inside the working directory (for example a
 * bot started from the home directory with `OMEGA_HOME` unset), else undefined. There the agent's file tools
 * could list every user's stores, so the bot refuses to start with more than one allowed user.
 */
export function gatewayStoreRootInside(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = path.join(connectHomeDir(env), "gateway");
  const relative = path.relative(resolvedPath(workspaceRoot), resolvedPath(root));
  const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return outside ? undefined : root;
}

/** Creates one sender's directory and every directory from `<home>/gateway` down as 0700, tightening any that is looser. */
export function ensureGatewaySenderDir(dir: string, home: string): void {
  const root = path.join(home, "gateway");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  let current = dir;
  for (;;) {
    chmodSync(current, 0o700);
    if (current === root || path.dirname(current) === current) break;
    current = path.dirname(current);
  }
}

/** What the bot answers, with more than one user, to a message that starts with `/`. */
export const GATEWAY_SLASH_REFUSAL =
  "Slash commands are turned off on this bot because it answers more than one user. Send your request as a plain message.";

/**
 * What the chat and the terminal get for a turn's reply. A reply that is not a failure goes to the
 * chat as it is. A failure keeps only an exact first line from the shared closed set, otherwise a fixed fallback.
 * `log` holds the full decorated reply; the terminal note is used only for a nonempty details line,
 * never for the withholding notice.
 */
export function chatReplyForFailedTurn(reply: string): { readonly chat: string; readonly log?: string } {
  if (!FAILURE_HEADLINE.test(reply)) return { chat: reply };
  const lines = reply.split("\n");
  const headline = knownTurnFailureHeadline(lines[0] ?? "")
    ?? (/^Message stopped/u.test(reply) ? "Message stopped." : "Message failed.");
  const hasDetails = lines.some((line) => line.startsWith("details: ") && line.slice("details: ".length).trim().length > 0);
  return { chat: hasDetails ? `${headline} ${TERMINAL_NOTE}` : headline, log: reply };
}
