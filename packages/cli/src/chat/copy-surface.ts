import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  clipboardDeliveryLanded,
  deliverClipboardText,
  describeClipboardDelivery,
  type ClipboardDelivery
} from "./clipboard-delivery.js";
import {
  codeBlockChooseHeader,
  codeBlockFirstLine,
  codeBlockLabel,
  codeBlockListRow,
  codeBlockNoneMessage,
  codeBlockOutOfRangeMessage,
  selectCodeBlock,
  type CodeBlock
} from "./code-blocks.js";
import type { ChatMessagingHandoffPath } from "./connection-surface.js";
import { replaceControlCharsWithSpaces, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const COPY_PROTOCOL = "omega-chat-copy/v0";

type CopyReceiptStatus = "copied" | "empty" | "fallback-ready" | "failed";
type CopyTarget = "assistant_reply" | "context" | "code_block";

export interface ChatCopyReleasePackageSequenceReference {
  readonly protocol: "omega-chat-m1-release-package-sequence/v0";
  readonly command: "/release package --json";
  readonly path: "releasePackage.finalSequence";
  readonly commands: readonly [
    "/release run --json",
    "/release evidence --json",
    "/release package --json",
    "/release package-proof --json",
    "/release package-evidence --json",
    "/copy-context --json",
    "/handoff --json",
    "/sessions --json",
    "/channels --json",
    "/notifications --json"
  ];
  readonly afterRunProofCommand: "/release package --json";
  readonly runnerDisposition: "after-run-proof";
}

export interface CopySlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getText: (ordinal: number) => string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface CopyCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly text: string;
  readonly label?: string;
  readonly emptyReason?: string;
  readonly target?: CopyTarget;
  readonly command?: string;
  readonly sourceCommand?: string;
  readonly next?: readonly string[];
  readonly ordinal?: number;
  readonly releasePackageSequence?: ChatCopyReleasePackageSequenceReference;
  readonly messagingHandoff?: ChatMessagingHandoffPath;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly includeFallbackTextInJson?: boolean;
}

export function createCopySlashCommand<Ctx>(input: CopySlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/copy",
    summary: "copy the latest or Nth-latest assistant reply, or one code block from the latest reply",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/copy",
    run: async (line) => {
      const parsed = parseCopyArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatCopyArgumentError(line, parsed.args, parsed.json));
        return;
      }
      const workflow = copyWorkflow(input);
      if (parsed.code) {
        await copyCodeBlock(input, parsed.json, parsed.codeOrdinal, workflow);
        return;
      }
      const ordinal = parsed.ordinal;
      await handleCopyCommand({
        io: input.io,
        json: parsed.json,
        text: input.getText(ordinal),
        label: formatCopyLabel(ordinal),
        emptyReason: "no_assistant_reply",
        target: "assistant_reply",
        command: ordinal === 1 ? "/copy --json" : `/copy ${ordinal} --json`,
        ordinal,
        ...(workflow !== undefined ? { workflow } : {})
      });
    }
  };
}

export async function handleCopyCommand(input: CopyCommandInput): Promise<void> {
  const label = input.label ?? "latest assistant reply";
  const emptyReason = input.emptyReason ?? "no_assistant_reply";
  const target = input.target ?? "assistant_reply";
  const metadata = {
    ...(input.command !== undefined ? { command: input.command } : {}),
    ...(input.sourceCommand !== undefined ? { sourceCommand: input.sourceCommand } : {}),
    ...(input.next !== undefined ? { next: input.next } : {}),
    ...(input.ordinal !== undefined ? { ordinal: input.ordinal } : {}),
    ...(input.releasePackageSequence !== undefined ? { releasePackageSequence: input.releasePackageSequence } : {}),
    ...(input.messagingHandoff !== undefined ? { messagingHandoff: input.messagingHandoff } : {}),
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {})
  };
  if (input.text.length === 0) {
    writeOut(input.io, formatCopyReceipt({
      json: input.json,
      ok: false,
      status: "empty",
      target,
      reason: emptyReason,
      label,
      ...metadata
    }));
    return;
  }
  // OMEGA-QA-043 — this surface emits the SSH/tmux-safe OSC-52 escape and must then report that
  // route honestly. It deliberately does NOT spawn the OS clipboard bridges: `/copy-context --json`
  // is a scripting path whose contract is to carry the text in `fallbackText`, and spawning
  // pbcopy/xclip from here would both change what the command does and write to a real clipboard
  // during tests. Sharing the PROBE, not the side effects, is what stops the two from disagreeing.
  const delivery: ClipboardDelivery = input.json !== true && input.io.isTty === true
    ? emitOsc52Only(input.io, input.text)
    : "none";
  if (input.io.copyText !== undefined) {
    try {
      await input.io.copyText(input.text);
      writeOut(input.io, formatCopyReceipt({
        json: input.json,
        ok: true,
        status: "copied",
        target,
        chars: input.text.length,
        label,
        ...metadata
      }));
      return;
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).slice(0, 100);
      writeOut(input.io, formatCopyReceipt({
        json: input.json,
        ok: false,
        status: input.includeFallbackTextInJson === true ? "fallback-ready" : "failed",
        target,
        reason: detail,
        label,
        fallbackText: input.text,
        fallbackTextInJson: input.includeFallbackTextInJson === true,
        ...metadata
      }));
      return;
    }
  }
  // Only OSC-52 can have carried it here, and only when it was actually emitted. Saying
  // "Clipboard bridge unavailable" right after emitting it is the contradiction this fixes.
  if (clipboardDeliveryLanded(delivery)) {
    writeOut(input.io, formatCopyReceipt({
      json: input.json,
      ok: true,
      status: "copied",
      target,
      chars: input.text.length,
      label,
      delivery,
      ...metadata
    }));
    return;
  }
  writeOut(input.io, formatCopyReceipt({
    json: input.json,
    ok: false,
    status: input.includeFallbackTextInJson === true ? "fallback-ready" : "failed",
    target,
    reason: "clipboard_unavailable",
    chars: input.text.length,
    label,
    delivery,
    fallbackText: input.text,
    fallbackTextInJson: input.includeFallbackTextInJson === true,
    ...metadata
  }));
}

/**
 * Emit the OSC-52 set-clipboard escape and report whether it actually went out. Uses the shared
 * module's sequence builder (and its size cap) so both copy surfaces agree on when OSC-52 applies.
 */
function emitOsc52Only(io: ChatCommandIo, text: string): ClipboardDelivery {
  try {
    return deliverClipboardText(text, {
      spawn: (() => ({ status: 1, error: new Error("bridges not used by this surface") })) as never,
      writeEscape: (sequence: string) => { writeOut(io, sequence); }
    });
  } catch {
    // Fail-soft: OSC 52 is best-effort; the fallback path below still carries the text.
    return "none";
  }
}

function formatCopyReceipt(input: {
  readonly json: boolean;
  readonly ok: boolean;
  readonly status: CopyReceiptStatus;
  readonly target: CopyTarget;
  readonly label: string;
  readonly chars?: number;
  readonly reason?: string;
  readonly fallbackText?: string;
  readonly fallbackTextInJson?: boolean;
  readonly command?: string;
  readonly sourceCommand?: string;
  readonly next?: readonly string[];
  readonly ordinal?: number;
  readonly releasePackageSequence?: ChatCopyReleasePackageSequenceReference;
  readonly messagingHandoff?: ChatMessagingHandoffPath;
  readonly workflow?: ChatWorkflowCockpitSummary;
  /** Which route carried the text — the receipt may claim no more than this (OMEGA-QA-043). */
  readonly delivery?: ClipboardDelivery;
}): string {
  if (input.json) {
    return `${JSON.stringify({
      copy: {
        protocol: COPY_PROTOCOL,
        ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
        ...(input.command !== undefined ? { command: input.command } : {}),
        ok: input.ok,
        status: input.status,
        target: input.target,
        ...(input.chars !== undefined ? { chars: input.chars } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.fallbackTextInJson === true && input.fallbackText !== undefined
          ? { fallbackText: input.fallbackText, fallbackTextChars: input.fallbackText.length }
          : {}),
        ...(input.sourceCommand !== undefined ? { sourceCommand: input.sourceCommand } : {}),
        ...(input.next !== undefined ? { next: input.next } : {}),
        ...(input.ordinal !== undefined ? { ordinal: input.ordinal } : {}),
        ...(input.releasePackageSequence !== undefined ? { releasePackageSequence: input.releasePackageSequence } : {}),
        ...(input.messagingHandoff !== undefined ? { messagingHandoff: input.messagingHandoff } : {}),
        ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
        copiedToClipboard: input.ok,
        fallbackReady: input.status === "fallback-ready",
        modelTurn: false
      }
    })}\n`;
  }
  const messaging = formatCopyMessagingHandoff(input.messagingHandoff);
  const workflow = input.workflow !== undefined
    ? `\n  Workflow: ${formatWorkflowCockpitSummary(input.workflow)}`
    : "";
  if (input.ok) {
    // Name the route only when it is not the plain OS clipboard, so the common case stays short.
    const how = input.delivery === "osc52" ? ` — ${describeClipboardDelivery(input.delivery)}` : "";
    return `\n  Copied ${input.label} (${input.chars ?? 0} chars)${how}.${workflow}${messaging}\n`;
  }
  if (input.reason === "clipboard_unavailable" && input.fallbackText !== undefined) {
    return `\n  ${describeClipboardDelivery("none")}. ${input.label}:${workflow}${messaging}\n\n${input.fallbackText}\n`;
  }
  if (input.reason === "no_assistant_reply" || input.reason === "no_context") {
    return `\n  Nothing to copy yet (${input.label} is empty).${workflow}\n`;
  }
  if (input.reason === "no_code_blocks") {
    return `\n  ${codeBlockNoneMessage()}${workflow}\n`;
  }
  if (input.reason === "no_such_code_block") {
    return `\n  ${input.label}${workflow}\n`;
  }
  return `\n  Could not copy to clipboard: ${input.reason ?? "unknown"}${workflow}${messaging}\n`;
}

function formatCopyMessagingHandoff(messagingHandoff: ChatMessagingHandoffPath | undefined): string {
  return messagingHandoff === undefined
    ? ""
    : `\n  Messaging handoff: ${messagingHandoff.path.join(" -> ")}; delivery=${messagingHandoff.delivery}; live=${messagingHandoff.liveDelivery}`;
}

function copyWorkflow(input: CopySlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

type ParsedCopyArgs =
  | { readonly ok: true; readonly json: boolean; readonly code: false; readonly ordinal: number }
  | { readonly ok: true; readonly json: boolean; readonly code: true; readonly codeOrdinal?: number }
  | { readonly ok: false; readonly json: boolean; readonly args: string };

function parseCopyArgs(line: string, globalJson: boolean): ParsedCopyArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json, code: false, ordinal: 1 };
  }
  if (extras[0]?.toLowerCase() === "code" && extras.length <= 2) {
    if (extras.length === 1) {
      return { ok: true, json, code: true };
    }
    const codeOrdinal = positiveOrdinal(extras[1]);
    if (codeOrdinal !== undefined) {
      return { ok: true, json, code: true, codeOrdinal };
    }
  }
  if (extras.length === 1) {
    const ordinal = positiveOrdinal(extras[0]);
    if (ordinal !== undefined) {
      return { ok: true, json, code: false, ordinal };
    }
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function positiveOrdinal(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9]\d*$/u.test(value)) return undefined;
  const ordinal = Number(value);
  return Number.isSafeInteger(ordinal) ? ordinal : undefined;
}

/**
 * `/copy code [n]` — copy one fenced code block of the latest reply. One block, or a chosen `n`, is
 * copied through the same delivery as `/copy` (the injected copier, else the OSC 52 escape); several
 * blocks and no `n` print a numbered list and copy nothing.
 */
async function copyCodeBlock(
  input: CopySlashCommandInput,
  json: boolean,
  ordinal: number | undefined,
  workflow: ChatWorkflowCockpitSummary | undefined
): Promise<void> {
  const command = ordinal === undefined ? "/copy code --json" : `/copy code ${ordinal} --json`;
  const reply = input.getText(1);
  const base = {
    io: input.io,
    json,
    target: "code_block" as const,
    command,
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (reply.length === 0) {
    await handleCopyCommand({ ...base, text: "", label: "latest assistant reply", emptyReason: "no_assistant_reply" });
    return;
  }
  const selection = selectCodeBlock(reply, ordinal);
  if (selection.kind === "none") {
    await handleCopyCommand({ ...base, text: "", label: "latest assistant reply", emptyReason: "no_code_blocks" });
    return;
  }
  if (selection.kind === "out-of-range") {
    await handleCopyCommand({
      ...base,
      text: "",
      label: codeBlockOutOfRangeMessage(selection.ordinal, selection.total),
      emptyReason: "no_such_code_block"
    });
    return;
  }
  if (selection.kind === "choose") {
    writeOut(input.io, formatCodeBlockChoice(selection.blocks, json, command, workflow));
    return;
  }
  await handleCopyCommand({
    ...base,
    text: selection.block.code,
    label: codeBlockLabel(selection.block, selection.total)
  });
}

function terminalSafeLine(text: string): string {
  return replaceControlCharsWithSpaces(sanitizeExternalTerminalText(text));
}

function formatCodeBlockChoice(
  blocks: readonly CodeBlock[],
  json: boolean,
  command: string,
  workflow: ChatWorkflowCockpitSummary | undefined
): string {
  if (json) {
    return `${JSON.stringify({
      copy: {
        protocol: COPY_PROTOCOL,
        command,
        ok: false,
        status: "choose",
        target: "code_block",
        reason: "several_code_blocks",
        blocks: blocks.map((block) => ({
          n: block.n,
          ...(block.lang !== undefined ? { lang: block.lang } : {}),
          lines: block.lines,
          firstLine: codeBlockFirstLine(block)
        })),
        next: blocks.map((block) => `/copy code ${block.n}`),
        ...(workflow !== undefined ? { workflow } : {}),
        copiedToClipboard: false,
        fallbackReady: false,
        modelTurn: false
      }
    })}\n`;
  }
  const rows = blocks.map((block) => `  ${codeBlockListRow(block, terminalSafeLine)}`);
  const cockpit = workflow !== undefined ? `\n  Workflow: ${formatWorkflowCockpitSummary(workflow)}` : "";
  return `\n  ${codeBlockChooseHeader(blocks.length)}\n${rows.join("\n")}${cockpit}\n`;
}

function formatCopyArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/copy",
    reason: "unexpected-arguments",
    args,
    valid: ["[N]", "--json", "N --json", "code [N]"],
    examples: ["/copy", "/copy --json", "/copy 2", "/copy 2 --json", "/copy code", "/copy code 2"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /copy only accepts an optional positive response number, code [N], and --json.",
    `  Extra arguments: ${args}`,
    "  Try: /copy | /copy --json | /copy 2 --json | /copy code 2",
    "  Search: /help copy",
    ""
  ].join("\n");
}

function formatCopyLabel(ordinal: number): string {
  return ordinal === 1 ? "latest assistant reply" : `${formatOrdinal(ordinal)} latest assistant reply`;
}

function formatOrdinal(value: number): string {
  const mod100 = value % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${value}th`;
  }
  switch (value % 10) {
    case 1:
      return `${value}st`;
    case 2:
      return `${value}nd`;
    case 3:
      return `${value}rd`;
    default:
      return `${value}th`;
  }
}
