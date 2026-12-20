import type { DurableRunRecord } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { CHAT_SESSION_LIST_DEFAULT_LIMIT, formatSessionList, type ChatSessionStatus } from "./session-controls.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { formatLiveSessions, listLiveSessions } from "./live-sessions.js";
import { resolveChatColor } from "./theme.js";
import { chatOutputColumns } from "./terminal-io.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface SessionsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly projectId: string;
  readonly sessionId: string;
  /** The chat's user: only that user's sessions are listed. */
  readonly userId?: string;
  readonly listSessions: () => Promise<readonly DurableRunRecord[]>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** `/sessions live` reads the running chats from the Omega home of this environment. */
  readonly env?: NodeJS.ProcessEnv;
}

export function createSessionsSlashCommand<Ctx>(input: SessionsSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/sessions",
    summary: "list this project's resumable sessions (newest first)",
    source: "builtin",
    match: (line) => slashToken(line) === "/sessions",
    run: async (line) => {
      const parsed = parseJsonOnlySessionsArgs(line, input.json);
      if (parsed.ok && parsed.live) {
        const entries = listLiveSessions({ env: input.env ?? input.io.env ?? process.env });
        writeOut(input.io, parsed.json ? `${JSON.stringify({ liveSessions: entries })}\n` : formatLiveSessions(entries, { currentPid: process.pid }));
        return;
      }
      if (!parsed.ok) {
        writeOut(input.io, formatSessionsArgumentError(line, parsed.args, parsed.json));
        return;
      }
      let sessionRecords: readonly DurableRunRecord[] = [];
      try {
        sessionRecords = await input.listSessions();
      } catch {
        sessionRecords = [];
      }
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      writeOut(input.io, formatSessionList(
        sessionRecords,
        input.projectId,
        input.sessionId,
        parsed.json,
        {
          color: resolveChatColor(input.io),
          ...(chatOutputColumns(input.io) !== undefined ? { width: chatOutputColumns(input.io)! - 4 } : {}),
          ...(workflow !== undefined ? { workflow } : {}),
          ...(input.userId !== undefined ? { userId: input.userId } : {}),
          ...(parsed.status !== undefined ? { status: parsed.status } : {}),
          liveSessions: listLiveSessions({ env: input.env ?? input.io.env ?? process.env, prune: false }),
          // QA #18: the human list shows the newest sessions only; `--all` lifts the cap.
          ...(parsed.all ? {} : { limit: CHAT_SESSION_LIST_DEFAULT_LIMIT })
        }
      ));
    }
  };
}

const SESSION_STATUSES: readonly ChatSessionStatus[] = ["active", "waiting", "idle", "failed"];

function parseJsonOnlySessionsArgs(
  line: string,
  globalJson: boolean
):
  | { readonly ok: true; readonly json: boolean; readonly all: boolean; readonly live: boolean; readonly status?: ChatSessionStatus }
  | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const all = args.includes("--all");
  const statusIndex = args.indexOf("--status");
  const statusValue = statusIndex >= 0 ? args[statusIndex + 1] : undefined;
  const status = SESSION_STATUSES.includes(statusValue as ChatSessionStatus) ? statusValue as ChatSessionStatus : undefined;
  const consumed = new Set(["--json", "--all"]);
  if (statusIndex >= 0) {
    consumed.add("--status");
    if (statusValue !== undefined) consumed.add(statusValue);
  }
  const extras = args.filter((arg) => !consumed.has(arg));
  if (statusIndex >= 0 && status === undefined) {
    return { ok: false, json, args: args.join(" ") };
  }
  if (extras.length === 0) {
    return { ok: true, json, all, live: false, ...(status !== undefined ? { status } : {}) };
  }
  if (extras.length === 1 && (extras[0] === "live" || extras[0] === "--live") && !all && status === undefined) {
    return { ok: true, json, all: false, live: true };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatSessionsArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/sessions",
    reason: "unexpected-arguments",
    args,
    valid: ["--json", "--all", "--status active|waiting|idle|failed", "live"],
    examples: ["/sessions --json", "/sessions --status active", "/sessions --all", "/sessions live"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /sessions only accepts --json, --all, --status <status> and live.",
    `  Extra arguments: ${args}`,
    "  Try: /sessions --all",
    "  Search: /help sessions",
    ""
  ].join("\n");
}
