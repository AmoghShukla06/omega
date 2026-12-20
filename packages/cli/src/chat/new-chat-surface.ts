import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  formatChatResetOutcomeLines,
  chatResetOutcomeJson,
  type NewChatResetTarget
} from "./new-chat-reset-copy.js";
import { buildCarryForwardBrief, carryBriefPreview } from "./new-chat-carry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const NEW_CHAT_PROTOCOL = "omega-chat-new/v0";

export interface NewChatSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** Returns where the reset landed so the receipt can describe the real outcome. */
  readonly resetChat: (carryBrief?: string) => Promise<NewChatResetTarget | void>;
  readonly getHistory?: () => readonly import("@omega/core").Message[];
  readonly getSessionId?: () => string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createNewChatSlashCommand<Ctx>(input: NewChatSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/new",
    aliases: ["/reset"],
    summary: "start a fresh in-session conversation (memory stays); --carry previews and seeds a reviewed brief",
    source: "builtin",
    match: (line) => ["/new", "/reset"].includes(slashToken(line)),
    run: async (line) => {
      const parsed = parseNewChatArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatNewChatArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      if (parsed.carry && parsed.brief === undefined) {
        const brief = buildCarryForwardBrief(input.getHistory?.() ?? [], input.getSessionId?.() ?? "current session");
        writeOut(input.io, carryBriefPreview(brief, parsed.json));
        return;
      }
      const workflowReceipt = input.getLastWorkflowReceipt?.();
      const workflow = workflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(workflowReceipt)
        : undefined;
      const reset = (await input.resetChat(parsed.brief)) ?? undefined;
      writeOut(input.io, formatNewChatReceipt(parsed.json, workflow, reset));
    }
  };
}

function formatNewChatReceipt(
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  reset?: NewChatResetTarget
): string {
  if (json) {
    return `${JSON.stringify({
      new: {
        protocol: NEW_CHAT_PROTOCOL,
        historyCleared: true,
        memoryPreserved: true,
        transcriptReset: true,
        modelTurn: false,
        ...chatResetOutcomeJson(reset),
        ...(workflow !== undefined ? { workflow, workflowCleared: true } : {})
      }
    })}\n`;
  }
  return [
    "",
    ...formatChatResetOutcomeLines("New chat context started.", reset),
    ...(workflow !== undefined
      ? [
        `  Prior workflow: ${formatWorkflowCockpitSummary(workflow)}`,
        "  Workflow receipt cleared for new chat context."
      ]
      : []),
    ""
  ].join("\n");
}

function parseNewChatArgs(
  line: string,
  globalJson: boolean
):
  | { readonly ok: true; readonly json: boolean; readonly carry: boolean; readonly brief?: string }
  | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const carry = args.includes("--carry");
  const briefIndex = args.indexOf("--brief");
  const invalid = args.filter((arg, index) => arg !== "--json" && arg !== "--carry" && index !== briefIndex && (briefIndex < 0 || index < briefIndex));
  if (briefIndex >= 0 && args.slice(briefIndex + 1).filter((arg) => arg !== "--json").length === 0) {
    invalid.push("--brief");
  }
  if (!carry && briefIndex < 0 && args.filter((arg) => arg !== "--json").length === 0) {
    return { ok: true, json, carry: false };
  }
  if (carry && invalid.length === 0) {
    const brief = briefIndex >= 0
      ? args.slice(briefIndex + 1).filter((arg) => arg !== "--json").join(" ").trim()
      : undefined;
    return { ok: true, json, carry: true, ...(brief !== undefined ? { brief } : {}) };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/new",
    args: args.join(" ")
  };
}

function formatNewChatArgumentError(line: string, token: string, args: string, json: boolean): string {
  const helpToken = token.slice(1);
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    valid: ["--json", "--carry", "--carry --brief <edited brief>"],
    examples: ["/new --json", "/new --carry --json", "/new --carry --brief Goal: continue the rollback work --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} arguments are invalid.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} --carry --brief <edited brief> --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
