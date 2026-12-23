/**
 * item 3: `/cd <dir>` moves this chat to another folder and keeps its history.
 *
 * 1. The target must be an existing folder other than the current one.
 * 2. Directory trust is asked for the target, as a launch there would ask. A folder already saved as trusted
 *    is not asked again. If trust is declined (or nobody can answer), the chat stays where it is and
 *    nothing is written.
 * 3. The conversation so far is saved, then carried into the target folder's session store as a session
 *    of that folder (its `movedFrom` says where it came from).
 * 4. The chat relaunches in the target on the carried session (chat-relaunch.ts): `--workspace` and
 *    `--worktree` from the original launch are replaced, every other launch flag is kept.
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentSpec, JsonValue, Message } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { resolveChatUserId, resolveProjectId } from "./agent-runtime.js";
import { requestChatRelaunch } from "./chat-relaunch.js";
import { confirmProjectProviders, projectProviderEntries, projectProviderLine, type ProjectProviderEntry } from "../connect/project-provider-boundary.js"; import { printableText } from "./directory-trust-inventory.js";
import { describeTrustPersistFailure, directoryTrustAllowsRelaxations, recordDirectoryTrustDecision, resolveGitRoot } from "./directory-trust.js";
import { createForkedSession, openChatSessionStore, updateSessionMetadata } from "./session-controls.js";
import { confirmAddressed, withControlPrompt } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export const CD_COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";

/** Launch flags `/cd` replaces on relaunch; each takes a value. */
const CD_REPLACED_VALUE_FLAGS = ["--workspace", "--worktree", "--from", "--branch", "--session", "--trust-directory"] as const;

export interface CdSlashCommandInput {
  readonly io: ChatCommandIo;
  /** The session's control-prompt channel (its `confirm` is the approval card in the full-screen chat). */
  readonly promptIo: ChatCommandIo;
  readonly json: boolean;
  readonly isTty: boolean;
  /** The full-screen chat owns the keyboard: no line prompt there. */
  readonly inputLayer?: string;
  readonly workspaceRoot: string;
  /** The arguments this chat was launched with (without `chat`). */
  readonly launchArgs: readonly string[];
  readonly getSessionId: () => string;
  readonly getHistory: () => readonly Message[];
  readonly getAgentSpec: () => AgentSpec;
  /** Save the current transcript before leaving (best effort: the history is carried from memory either way). */
  readonly persistCurrent: () => Promise<unknown>;
  readonly env?: NodeJS.ProcessEnv;
  readonly getSignal?: () => AbortSignal | undefined;
}

/** The `omega chat` arguments for the relaunch in `target` on `sessionId`. Exported for tests. */
export function cdRelaunchArgs(launchArgs: readonly string[], target: string, sessionId: string): string[] {
  const out: string[] = [];
  for (let index = 0; index < launchArgs.length; index += 1) {
    const arg = launchArgs[index]!;
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if ((CD_REPLACED_VALUE_FLAGS as readonly string[]).includes(flag)) {
      if (!arg.includes("=") && launchArgs[index + 1] !== undefined && !launchArgs[index + 1]!.startsWith("--")) index += 1;
      continue;
    }
    if (flag === "--continue") {
      // `--continue [title]`: the optional title goes too.
      if (!arg.includes("=") && launchArgs[index + 1] !== undefined && !launchArgs[index + 1]!.startsWith("--")) index += 1;
      continue;
    }
    out.push(arg);
  }
  return [...out, "--workspace", target, "--session", sessionId];
}

/** Resolve the `/cd` argument against the current folder (`~` is the home folder). */
export function resolveCdTarget(raw: string, workspaceRoot: string, home: string = homedir()): string {
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  return path.resolve(workspaceRoot, expanded);
}

export function createCdSlashCommand<Ctx>(input: CdSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/cd",
    summary: "move this chat to another folder — /cd <dir>; asks for trust there and keeps the history",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const words = line.trim().split(/\s+/u).slice(1);
      const json = input.json || words.includes("--json");
      const rawTarget = words.filter((word) => word !== "--json").join(" ").trim();
      await runCd(input, rawTarget, json);
    }
  };
}

async function runCd(input: CdSlashCommandInput, rawTarget: string, json: boolean): Promise<void> {
  const env = input.env ?? input.io.env ?? process.env;
  const current = path.resolve(input.workspaceRoot);
  const say = (receipt: Record<string, unknown>, human: string): void => {
    writeOut(input.io, json ? `${JSON.stringify({ cd: receipt })}\n` : `${outsideLines([human], input.io.stdout)}\n`);
  };
  if (rawTarget.length === 0) {
    if (json) {
      writeOut(input.io, `${JSON.stringify({ commandError: { protocol: CD_COMMAND_ERROR_PROTOCOL, input: "/cd", token: "/cd", reason: "missing-arguments", detail: "missing folder", valid: ["/cd <dir>", "/cd <dir> --json"], current } })}\n`);
    } else {
      writeOut(input.io, wrapOutside(`\n  This chat is in ${printableName(current)}.\n  Move it with /cd <dir>: Omega asks for trust there and keeps the history.\n`, terminalColumns(input.io.stdout)));
    }
    return;
  }
  const target = resolveCdTarget(rawTarget, current);
  if (!isDirectory(target)) {
    say({ moved: false, reason: "not-a-folder", target, current }, `  Not moved: ${target} is not a folder. This chat stays in ${current}.`);
    return;
  }
  if (target === current) {
    say({ moved: false, reason: "already-here", target, current }, `  This chat is already in ${current}.`);
    return;
  }

  // Directory trust for the target, as a launch there would ask.
  if (!directoryTrustAllowsRelaxations({ workspaceRoot: target, env })) {
    const providers = projectProviderEntries(target, env); // read before the question: the answer covers what it shows
    const answer = await askTrust(input, target, json, providers);
    if (answer !== "yes") {
      say(
        { moved: false, reason: answer === "no" ? "trust-declined" : "no-answer", target, current },
        answer === "no"
          ? `  Not moved: ${target} was not trusted. This chat stays in ${current}.`
          : `  Not moved: nobody could answer the trust question here. Trust ${target} first (omega permissions trust-directory trusted, run there), then /cd again.`
      );
      return;
    }
    try {
      const gitRoot = resolveGitRoot(target);
      recordDirectoryTrustDecision({ workspaceRoot: target, decision: "trusted", sessionId: input.getSessionId(), ...(gitRoot !== undefined ? { gitRoot } : {}), env });
      confirmProjectProviders({ workspaceRoot: target, entries: providers, save: true, env });
    } catch (error) {
      say({ moved: false, reason: "trust-not-saved", detail: describeTrustPersistFailure(error), target, current }, `  Not moved: the trust decision for ${target} could not be saved (${describeTrustPersistFailure(error)}). This chat stays in ${current}.`);
      return;
    }
  }

  // Carry the conversation into the target folder's store.
  await input.persistCurrent().catch(() => undefined);
  const fromSession = input.getSessionId();
  const provisional = cdRelaunchArgs(input.launchArgs, target, fromSession);
  const store = openChatSessionStore(provisional, target);
  const projectId = resolveProjectId(provisional, target);
  const userId = resolveChatUserId(provisional);
  const history = input.getHistory();
  let carried = await createForkedSession(store, input.getAgentSpec(), fromSession, projectId, history, fromSession, userId);
  if (!carried.ok && carried.reason === "session_exists") {
    carried = await createForkedSession(store, input.getAgentSpec(), fromSession, projectId, history, "", userId);
  }
  if (!carried.ok) {
    say({ moved: false, reason: "history-not-carried", detail: carried.reason, target, current }, `  Not moved: the history could not be saved in ${target} (${carried.reason ?? "unknown error"}). This chat stays in ${current}.`);
    return;
  }
  if (carried.durableRunId !== undefined) {
    await updateSessionMetadata(store, carried.durableRunId, {
      movedFrom: { workspace: current, sessionId: fromSession } as unknown as JsonValue
    }).catch(() => undefined);
  }
  const args = cdRelaunchArgs(input.launchArgs, target, carried.sessionId);
  requestChatRelaunch({ args, cwd: target });
  say(
    { moved: true, from: current, target, sessionId: carried.sessionId, turns: carried.turns, relaunch: ["omega", "chat", ...args] },
    `  Moving this chat to ${target} (session ${carried.sessionId}, ${carried.turns} turn${carried.turns === 1 ? "" : "s"} kept). Restarting there…`
  );
}

async function askTrust(input: CdSlashCommandInput, target: string, json: boolean, providers: readonly ProjectProviderEntry[]): Promise<"yes" | "no" | "no-answer"> {
  const connects = providers.length > 0 ? ` Its .omega/models.json connects to: ${providers.map((entry) => printableText(projectProviderLine(entry))).join("; ")}.` : "";
  const signal = input.getSignal?.();
  if (input.promptIo.confirm !== undefined) {
    const approved = await confirmAddressed(input.promptIo, {
      command: `trust ${target} and move this chat there (/cd)${connects.length > 0 ? `.${connects}` : ""}`,
      risk: "moderate",
      factor: "directory_trust",
      // Once or deny only: a trust decision is never saved as an approval rule that answers it next time.
      grants: [],
      ...(signal !== undefined ? { signal } : {})
    }).catch(() => false);
    return approved ? "yes" : "no";
  }
  if (json || !input.isTty || input.inputLayer === "ink") {
    return "no-answer";
  }
  // The chat's own control-prompt channel only (no standalone stdin reader is opened here).
  const answer = await withControlPrompt(input.promptIo, {
    ...(signal !== undefined ? { signal } : {})
  }, (session) => session.readLine(() => {
    writeOut(input.io, wrapOutside(`\n  ${printableName(target)} is not trusted yet. Trusting it lets Omega read its AGENTS.md and project files and run its tools there.${connects}\n  Trust it and move this chat there? [y/N] › `, terminalColumns(input.io.stdout)));
  })).catch(() => undefined);
  if (answer === undefined) return "no-answer";
  return /^(y|yes)$/i.test(answer.trim()) ? "yes" : "no";
}

function isDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { outsideLines, printableName, terminalColumns, wrapOutside } from "../consent-text.js";
