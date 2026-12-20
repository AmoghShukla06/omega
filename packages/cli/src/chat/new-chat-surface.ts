import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  formatChatResetOutcomeLines,
  chatResetOutcomeJson,
  type NewChatResetTarget
} from "./new-chat-reset-copy.js";
import { buildCarryForwardBrief, carryBriefPreview } from "./new-chat-carry.js";
import type { ChatCommandIo } from "./types.js";
import type { ChatPlanAdoptionResult } from "./plan-file.js";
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
  /** Optional plan adoption performed after the reset creates/binds the fresh session. */
  readonly adoptPlan?: (sourceSessionId: string) => Promise<ChatPlanAdoptionResult> | ChatPlanAdoptionResult;
  readonly refreshPlanContext?: () => Promise<void> | void;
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
      const adopted = parsed.planSessionId !== undefined && input.adoptPlan !== undefined
        ? await input.adoptPlan(parsed.planSessionId)
        : undefined;
      if (adopted?.ok === true) await input.refreshPlanContext?.();
      writeOut(input.io, formatNewChatReceipt(parsed.json, workflow, reset, adopted));
    }
  };
}

function formatNewChatReceipt(
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  reset?: NewChatResetTarget,
  adopted?: ChatPlanAdoptionResult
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
        ...(adopted !== undefined ? { plan: adopted } : {}),
        ...(workflow !== undefined ? { workflow, workflowCleared: true } : {})
      }
    })}\n`;
  }
  return [
    "",
    ...formatChatResetOutcomeLines("New chat context started.", reset),
    ...(adopted !== undefined ? [adopted.ok ? `  Adopted saved plan from session ${adopted.sourceSessionId}.` : `  Could not adopt saved plan: ${adopted.reason ?? "unknown error"}.`] : []),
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
  | { readonly ok: true; readonly json: boolean; readonly carry: boolean; readonly brief?: string; readonly planSessionId?: string }
  | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const body = args.filter((arg) => arg !== "--json");
  const briefIndex = body.indexOf("--brief");
  const flags = briefIndex >= 0 ? body.slice(0, briefIndex) : body;
  const brief = briefIndex >= 0 ? body.slice(briefIndex + 1).join(" ").trim() : undefined;
  const carry = flags.includes("--carry");
  const planIndex = flags.indexOf("--adopt-plan");
  const planSessionId = planIndex >= 0 ? flags[planIndex + 1] : undefined;
  const unknown = flags.filter((arg, index) => arg !== "--carry" && (planIndex < 0 || (index !== planIndex && index !== planIndex + 1)));
  const planOk = planIndex < 0 || (planSessionId !== undefined && !planSessionId.startsWith("--"));
  const briefOk = brief === undefined || (carry && brief.length > 0);
  if (unknown.length === 0 && planOk && briefOk) {
    return {
      ok: true,
      json,
      carry,
      ...(brief !== undefined ? { brief } : {}),
      ...(planSessionId !== undefined ? { planSessionId } : {})
    };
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
    valid: ["--json", "--carry", "--carry --brief <edited brief>", "--adopt-plan <session-id>"],
    examples: [
      "/new --json",
      "/new --carry --json",
      "/new --carry --brief Goal: continue the rollback work --json",
      "/new --adopt-plan chat-123 --json"
    ]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} arguments are invalid.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} --carry --brief <edited brief> --json`,
    `  Adopt a saved plan: ${token} --adopt-plan <session-id> --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
