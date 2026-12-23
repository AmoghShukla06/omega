import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatEditDelta, ChatCommandIo } from "./types.js";
import {
  computeLineDiff,
  renderReadOnlyEditDiffCard
} from "./edit-diff.js";
import { offeredChatCommands } from "./command-retirement.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { chatStyle, sectionRule } from "./theme.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const DIFF_PROTOCOL = "omega-chat-diff/v0";
const DIFF_REVIEW_PROTOCOL = "omega-chat-diff-review/v0";

export interface DiffSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getDeltas: () => readonly ChatEditDelta[];
  readonly getColor: () => boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatDiffReviewGuidance {
  readonly protocol: typeof DIFF_REVIEW_PROTOCOL;
  readonly status: "no-edits" | "reviewable";
  readonly writeGate: "file writes are apply/reject reviewed before landing";
  readonly inspectCommand: "/diff --json";
  readonly recoverCommands: readonly ["/undo --json", "/redo --json"];
  readonly verifyCommands: readonly ["/test [command]", "/release checklist --json"];
  readonly handoffCommands: readonly string[];
  readonly safety: {
    readonly modelTurn: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly readsFiles: false;
  };
}

export function createDiffSlashCommand<Ctx>(input: DiffSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/diff",
    summary: "show changed files or focus one agent edit",
    source: "builtin",
    match: (line) => slashToken(line) === "/diff",
    run: (line) => {
      const parsed = parseDiffArgs(line, input.json);
      writeOut(input.io, formatRecentEditDiffs(input.getDeltas(), parsed.json, input.getColor(), diffWorkflow(input), parsed.path));
    }
  };
}

export function formatRecentEditDiffs(
  deltas: readonly ChatEditDelta[],
  json: boolean,
  color: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  requestedPath?: string
): string {
  const normalizedRequestedPath = requestedPath === undefined ? undefined : normalizeDiffPath(requestedPath);
  const changedFiles = collapseDeltasByPath(deltas);
  const recent = normalizedRequestedPath === undefined
    ? changedFiles
    : changedFiles.filter((delta) => normalizeDiffPath(delta.path) === normalizedRequestedPath);
  if (normalizedRequestedPath !== undefined && recent.length === 0) {
    return formatMissingDiffPath(deltas, requestedPath ?? normalizedRequestedPath, json, color);
  }
  const rows = recent.map((delta) => {
    const diff = computeLineDiff(delta.before ?? "", delta.after);
    return {
      path: delta.path,
      isNew: delta.before === null,
      removed: diff.removed,
      added: diff.added
    };
  });
  if (json) {
    return `${JSON.stringify({
      protocol: DIFF_PROTOCOL,
      generatedAt: new Date().toISOString(),
      count: rows.length,
      ...(requestedPath !== undefined ? { path: requestedPath } : {}),
      diff: rows,
      review: buildDiffReviewGuidance(rows.length),
      ...(workflow !== undefined ? { workflow } : {}),
      modelTurn: false,
      next: {
        undo: "/undo --json",
        redo: "/redo --json",
        context: "/context --json",
        test: "/test [command]",
        release: "/release checklist --json",
        handoff: "/handoff --json"
      }
    })}\n`;
  }
  const s = chatStyle(color);
  if (recent.length === 0) {
    return [
      "",
      `  ${sectionRule("recent agent edits · 0", 60, s)}`,
      `  ${s.muted("No agent edits in this session yet.")}`,
      ...(workflow !== undefined ? [`  ${s.muted(`Workflow: ${formatWorkflowCockpitSummary(workflow)}`)}`] : []),
      `  ${s.muted("Next: /workflow context-diff --json -> /code <task> -> /diff --json")}`,
      ""
    ].join("\n");
  }
  const rendered = recent
    .map((delta) => renderReadOnlyEditDiffCard(delta.path, computeLineDiff(delta.before ?? "", delta.after), delta.before === null, color))
    .join("");
  return [
    "",
    `  ${sectionRule(`recent agent edits · ${recent.length}`, 60, s)}${rendered}`,
    `  ${s.muted(requestedPath === undefined ? "Focus a file with: /diff <path>" : `Focused file: ${requestedPath}`)}`,
    "",
    `  ${s.muted("review loop:")}`,
    ...(workflow !== undefined ? [`    ${s.muted("workflow")} ${formatWorkflowCockpitSummary(workflow)}`] : []),
    `    ${s.muted("writes were apply/reject gated before landing")}`,
    `    ${s.muted("recover")}  /undo --json -> /redo --json`,
    // OT-FIX-TUI-1-c: `/release checklist` is a maintainer command; without OMEGA_MAINTAINER=1 the loop names /test only.
    `    ${s.muted("verify")}   ${offeredChatCommands(["/test [command]", "/release checklist --json"]).join(" -> ")}`,
    `    ${s.muted("handoff")}  ${CHAT_MANUAL_HANDOFF_COMMANDS.join(" -> ")}`,
    ""
  ].join("\n");
}

function buildDiffReviewGuidance(count: number): ChatDiffReviewGuidance {
  return {
    protocol: DIFF_REVIEW_PROTOCOL,
    status: count === 0 ? "no-edits" : "reviewable",
    writeGate: "file writes are apply/reject reviewed before landing",
    inspectCommand: "/diff --json",
    recoverCommands: ["/undo --json", "/redo --json"],
    verifyCommands: ["/test [command]", "/release checklist --json"],
    handoffCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
    safety: {
      modelTurn: false,
      runsShell: false,
      writes: false,
      readsFiles: false
    }
  };
}

function diffWorkflow(input: DiffSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function parseDiffArgs(
  line: string,
  globalJson: boolean
): { readonly json: boolean; readonly path?: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const path = args.filter((arg) => arg !== "--json").join(" ").trim();
  return path.length > 0 ? { json, path } : { json };
}

// One row per file, first-seen order: the first edit's before against the latest edit's after,
// so a file edited several times shows every change, not only the last one.
function collapseDeltasByPath(deltas: readonly ChatEditDelta[]): ChatEditDelta[] {
  const byPath = new Map<string, ChatEditDelta>();
  for (const delta of deltas) {
    const key = normalizeDiffPath(delta.path);
    const first = byPath.get(key);
    byPath.set(key, first === undefined ? delta : { ...first, after: delta.after });
  }
  return [...byPath.values()];
}

function normalizeDiffPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\/+/, "");
}

function formatMissingDiffPath(
  deltas: readonly ChatEditDelta[],
  requestedPath: string,
  json: boolean,
  color: boolean
): string {
  const paths = [...new Set(deltas.map((delta) => delta.path))];
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        token: "/diff",
        reason: "path-not-found",
        path: requestedPath,
        available: paths
      }
    })}\n`;
  }
  const s = chatStyle(color);
  return [
    "",
    `  ${s.muted(`No agent edit recorded for ${requestedPath}.`)}`,
    paths.length > 0
      ? `  ${s.muted(`Changed files: ${paths.join(", ")}`)}`
      : `  ${s.muted("No agent edits in this session yet.")}`,
    `  ${s.muted("Try: /diff <path> or /diff")}`,
    ""
  ].join("\n");
}
