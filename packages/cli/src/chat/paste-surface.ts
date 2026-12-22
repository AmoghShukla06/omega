import { spawnSync } from "node:child_process";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { isSshSession } from "./clipboard-delivery.js";

const PASTE_PROTOCOL = "omega-chat-paste/v0";

type PasteReceiptStatus = "pasted" | "empty" | "unavailable";

export type ChatClipboardReader = () => string | undefined;

export interface PasteSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly readClipboard?: ChatClipboardReader;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface PasteCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly readClipboard?: ChatClipboardReader;
  readonly workflow?: ChatWorkflowCockpitSummary;
}

export function createPasteSlashCommand<Ctx>(input: PasteSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/paste",
    summary: "paste clipboard contents into the next prompt",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/paste",
    run: (line) => {
      const parsed = parsePasteArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatPasteArgumentError(line, parsed.args, parsed.json));
        return;
      }
      const workflow = pasteWorkflow(input);
      handlePasteCommand({
        io: input.io,
        json: parsed.json,
        ...(input.readClipboard !== undefined ? { readClipboard: input.readClipboard } : {}),
        ...(workflow !== undefined ? { workflow } : {})
      });
    }
  };
}

export function handlePasteCommand(input: PasteCommandInput): void {
  const read = input.readClipboard ?? defaultClipboardReader;
  const workflow = input.workflow !== undefined ? { workflow: input.workflow } : {};
  let text: string | undefined;
  try {
    text = read();
  } catch {
    text = undefined;
  }
  if (text === undefined) {
    writeOut(input.io, formatPasteReceipt({
      json: input.json,
      ok: false,
      status: "unavailable",
      reason: "clipboard_unavailable",
      ...workflow
    }));
    return;
  }
  if (text.length === 0) {
    writeOut(input.io, formatPasteReceipt({
      json: input.json,
      ok: false,
      status: "empty",
      reason: "clipboard_empty",
      ...workflow
    }));
    return;
  }
  writeOut(input.io, formatPasteReceipt({
    json: input.json,
    ok: true,
    status: "pasted",
    text,
    chars: text.length,
    ...workflow
  }));
}

/** The system TEXT clipboard (pbpaste; darwin-only today). Shared with the TUI's Ctrl-V (I6). */
export function defaultClipboardReader(): string | undefined {
  if (process.platform !== "darwin" || isSshSession()) {
    return undefined;
  }
  const result = spawnSync("pbpaste", [], { encoding: "utf8" });
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") {
    return undefined;
  }
  return result.stdout;
}

function formatPasteReceipt(input: {
  readonly json: boolean;
  readonly ok: boolean;
  readonly status: PasteReceiptStatus;
  readonly text?: string;
  readonly chars?: number;
  readonly reason?: string;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): string {
  if (input.json) {
    return `${JSON.stringify({
      paste: {
        protocol: PASTE_PROTOCOL,
        command: "/paste --json",
        ok: input.ok,
        status: input.status,
        target: "next_prompt",
        ...(input.chars !== undefined ? { chars: input.chars } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
        readFromClipboard: input.ok,
        modelTurn: false
      }
    })}\n`;
  }
  const workflow = input.workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`
    : "";
  if (input.ok && input.text !== undefined) {
    return `\n  Clipboard contents (${input.chars ?? 0} chars) — copy into the next prompt:${workflow}\n\n${input.text}\n`;
  }
  if (input.status === "empty") {
    return `\n  Clipboard is empty; nothing to paste.${workflow}\n`;
  }
  return `\n  Clipboard unavailable. Paste manually into the next prompt, or check terminal clipboard access.${workflow}\n`;
}

function pasteWorkflow(input: PasteSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function parsePasteArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return { ok: false, json, args: args.join(" ") };
}

function formatPasteArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/paste",
    reason: "unexpected-arguments",
    args,
    valid: ["--json"],
    examples: ["/paste", "/paste --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /paste only accepts --json.",
    `  Extra arguments: ${args}`,
    "  Try: /paste | /paste --json",
    "  Search: /help paste",
    ""
  ].join("\n");
}
