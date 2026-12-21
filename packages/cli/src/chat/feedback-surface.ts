import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { handleFeedbackCommand, type ChatFeedbackItem, type ChatOperatorState } from "./operator-state.js";
import { loadLocalDiagnostics } from "./local-diagnostics.js";
import { writeFeedbackPack, type WrittenFeedbackPack } from "./local-feedback-pack.js";
import type { ChatCommandIo } from "./types.js";
import { truncateText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface FeedbackSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly state: ChatOperatorState;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Workspace root — required for `/feedback export` (writes the pack under `.omega/`). */
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly sessionId?: string;
  readonly getModel?: () => string | undefined;
  readonly getProviderId?: () => string | undefined;
  readonly appVersion?: string;
}

interface ParsedFeedbackArgs {
  readonly note: string;
  readonly json: boolean;
  /** True when the invocation is `/feedback export …` (build the redacted local pack). */
  readonly exportPack: boolean;
}

export function createFeedbackSlashCommand<Ctx>(input: FeedbackSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/feedback",
    summary: "record operator feedback \u2014 /feedback <note>; /feedback export bundles a redacted local pack",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseFeedbackArgs(input, line);
      if (parsed.exportPack) {
        writeOut(input.io, formatFeedbackExport(input, parsed.json));
        return;
      }
      writeOut(input.io, formatFeedbackCommand(input, parsed.note, parsed.json));
    }
  };
}

/**
 * Build + write the redacted, local-only feedback pack and describe it. Reuses the proof-pack export
 * pattern (protocol + content + integrity hash) via {@link writeFeedbackPack}; the pack embeds the
 * session feedback notes and the local diagnostics ledger, every free-text field REDACTED. Nothing is
 * uploaded — the file is written under `.omega/` for the operator to inspect and share by hand.
 */
function formatFeedbackExport(input: FeedbackSlashCommandInput, json: boolean): string {
  const workspaceRoot = input.workspaceRoot;
  if (workspaceRoot === undefined) {
    const message = "feedback export needs a workspace — run inside an Omega project.";
    return json ? `${JSON.stringify({ feedbackExport: { ok: false, error: message } })}\n` : `\n  ${message}\n`;
  }
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const session = {
    ...(input.sessionId !== undefined ? { id: input.sessionId } : {}),
    ...(input.getModel?.() !== undefined ? { model: input.getModel() as string } : {}),
    ...(input.getProviderId?.() !== undefined ? { provider: input.getProviderId() as string } : {})
  };
  const written = writeFeedbackPack({
    workspaceRoot,
    feedbackItems: input.state.feedbackItems.map(({ id, text, createdAt }) => ({ id, text, createdAt })),
    diagnostics: loadLocalDiagnostics(workspaceRoot, env),
    now: now(),
    ...(Object.keys(session).length > 0 ? { session } : {}),
    ...(input.appVersion !== undefined ? { appVersion: input.appVersion } : {})
  });
  return json ? `${JSON.stringify({ feedbackExport: { ok: true, ...writtenPackJson(written) } })}\n` : formatFeedbackExportHuman(written);
}

function writtenPackJson(written: WrittenFeedbackPack): {
  readonly file: string;
  readonly pack: WrittenFeedbackPack["pack"];
} {
  return { file: written.relativePath, pack: written.pack };
}

function formatFeedbackExportHuman(written: WrittenFeedbackPack): string {
  const { pack } = written;
  const diag = pack.diagnostics;
  return (
    `\n  feedback pack written — redacted, local only. Nothing was uploaded.\n` +
    `    file: ${written.relativePath}\n` +
    `    ${pack.feedback.length} note${pack.feedback.length === 1 ? "" : "s"} · ${diag.count} diagnostic entr${diag.count === 1 ? "y" : "ies"} · ${pack.redaction.redactedFields} field${pack.redaction.redactedFields === 1 ? "" : "s"} redacted\n` +
    `    integrity: sha256 ${pack.integrity.hash.slice(0, 12)}…\n` +
    `    Open the file to inspect exactly what it contains before you share it.\n`
  );
}

function formatFeedbackCommand(input: FeedbackSlashCommandInput, note: string, json: boolean): string {
  const workflow = feedbackWorkflowCockpit(input).workflow;
  if (workflow === undefined) {
    return handleFeedbackCommand(note, input.state, json);
  }
  if (note.length === 0) {
    const items = input.state.feedbackItems.map(({ id, text, createdAt }) => ({ id, text, createdAt }));
    if (json) {
      return `${JSON.stringify({ feedback: { items, workflow } })}\n`;
    }
    const workflowLine = `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
    if (items.length === 0) {
      return `\n  No feedback recorded in this session.\n${workflowLine}`;
    }
    return `\n  feedback (${items.length}):\n${workflowLine}${items.map((item) => `    ${item.id}  ${item.text}`).join("\n")}\n`;
  }
  const item: ChatFeedbackItem = {
    id: `fb-${input.state.feedbackItems.length + 1}`,
    text: truncateText(note, 500),
    createdAt: new Date().toISOString()
  };
  input.state.feedbackItems.push(item);
  return json
    ? `${JSON.stringify({ feedback: { ok: true, item, workflow } })}\n`
    : `\n  feedback recorded: ${item.id}\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`;
}

function feedbackWorkflowCockpit(input: Pick<FeedbackSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function parseFeedbackArgs(input: FeedbackSlashCommandInput, line: string): ParsedFeedbackArgs {
  const token = slashToken(line);
  const args = token.length > 0 ? line.trim().slice(token.length).trim().split(/\s+/).filter(Boolean) : [];
  const control = parseJsonControlArgs(args);
  const exportPack = control.bodyArgs.length > 0 && control.bodyArgs[0]?.toLowerCase() === "export";
  return {
    json: input.json || control.json,
    note: control.bodyArgs.join(" "),
    exportPack
  };
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}
