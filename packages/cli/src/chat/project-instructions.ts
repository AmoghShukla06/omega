import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { loadInstructionFiles } from "../instruction-files.js";
import { regExpReplace } from "../own-fields.js";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { pickChatConfig, projectChatConfigPath, readJsonFileSafely, setupInstructionProvenance, type ChatConfig } from "./config.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const PROJECT_INSTRUCTION_PROTOCOL = "omega-chat-project-instructions/v0";
const GUIDANCE_PROTOCOL = "omega-chat-guidance/v0";
const GUIDANCE_PRECEDENCE = [
  "system/developer instructions",
  "setup and user instructions",
  "project files and scoped rules",
  "loaded skills and runbooks (guidance only)"
] as const;
const MAX_SOURCE_CHARS = 8_000;
const MAX_TOTAL_CHARS = 24_000;
const PREVIEW_CHARS = 360;

export interface ChatProjectInstructionSource {
  readonly layer?: string;
  readonly kind: "setup-config" | "file";
  readonly title: string;
  readonly path?: string;
  readonly chars: number;
  readonly included: boolean;
  readonly truncated?: boolean;
  readonly omittedReason?: string;
  readonly preview: string;
  readonly content?: string;
}

export interface ChatProjectInstructionStatus {
  readonly protocol: typeof PROJECT_INSTRUCTION_PROTOCOL;
  readonly status: "active" | "none";
  readonly appliedChars: number;
  readonly sources: readonly ChatProjectInstructionSource[];
  readonly next: readonly string[];
}

export interface ProjectInstructionInput {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  /** Already-resolved Omega home (as returned by connectHomeDir). */
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly touchedPaths?: readonly string[];
  readonly config: ChatConfig;
  /**
   * Directory-trust gate (`directoryTrustAllowsRelaxations`). When `false` (the directory is reduced, or has no
   * trust decision), repo instruction FILES (AGENTS.md/CLAUDE.md/…) are recorded for transparency but WITHHELD
   * from the system prompt — the prompt-injection defense the trust ceremony promises. The user file's setup note is
   * kept; the repo config's is withheld. Required: leaving it out fails typecheck, and only `true` reads as trusted.
   */
  readonly trustAllowsFileInstructions: boolean;
}

export interface ProjectInstructionSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getStatus: () => ChatProjectInstructionStatus;
  readonly reload?: () => ChatProjectInstructionStatus;
  /** Rows for the learned skills and runbooks visible in this session's guidance index. */
  readonly getLearnedSkillRows?: () => readonly string[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createProjectInstructionSlashCommand<Ctx>(
  input: ProjectInstructionSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/instructions",
    aliases: ["/project-instructions", "/rules", "/guidance"],
    summary: "show or reload project instructions applied to the chat agent",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseProjectInstructionArgs(line, input.json);
      const workflow = projectInstructionWorkflowCockpit(input);
      const guidance = slashToken(line)?.toLowerCase() === "/guidance";
      if (!parsed.ok) {
        writeOut(input.io, formatProjectInstructionArgumentError(line, parsed.token, parsed.args, parsed.json, workflow));
        return;
      }
      const status = parsed.reload && input.reload !== undefined ? input.reload() : input.getStatus();
      if (guidance) {
        writeOut(input.io, formatGuidanceStatus(status, parsed.json, {
          reloaded: parsed.reload,
          skillRows: input.getLearnedSkillRows?.() ?? [],
          ...(workflow !== undefined ? { workflow } : {})
        }));
        return;
      }
      writeOut(input.io, formatProjectInstructionStatus(status, parsed.json, {
        reloaded: parsed.reload,
        ...(workflow !== undefined ? { workflow } : {})
      }));
    }
  };
}

export function collectProjectInstructions(input: ProjectInstructionInput): ChatProjectInstructionStatus {
  const sources: ChatProjectInstructionSource[] = [];
  let appliedChars = 0;
  const homeDir = input.homeDir ?? connectHomeDir(input.env);
  const trusted = input.trustAllowsFileInstructions === true;
  // The effective config includes project overrides, which must not silence the user's own file.
  const caps = trusted ? input.config.instructions : pickChatConfig(readJsonFileSafely(path.join(homeDir, "config.json"))).instructions;
  const maxFileChars = caps?.maxFileChars ?? MAX_SOURCE_CHARS;
  const maxTotalChars = caps?.maxTotalChars ?? MAX_TOTAL_CHARS;
  const setupNote = setupInstructions(input, homeDir, trusted);
  const setup = normalizeInstructionText(setupNote.text);
  const cappedSetup = setup.slice(0, Math.min(maxFileChars, maxTotalChars)).trimEnd();
  // In reduced mode the user's file is budgeted before the setup note.
  const reservedSetupChars = trusted ? cappedSetup.length : 0;

  const files = loadInstructionFiles({
    workspaceRoot: input.workspaceRoot,
    cwd: input.cwd ?? input.workspaceRoot,
    homeDir,
    trusted,
    maxFileChars,
    maxTotalChars: maxTotalChars - reservedSetupChars
  });
  for (const source of [...files.sources, ...files.rulesFor(input.touchedPaths ?? [])]) {
    // An import's content is already counted and rendered in its parent. Only its receipt is separate.
    appliedChars += source.content?.length ?? 0;
    sources.push({ ...source, kind: "file", title: source.path, preview: previewInstruction(source.content ?? "") });
  }

  const setupSources: ChatProjectInstructionSource[] = [];
  if (setup.length > 0) {
    const content = cappedSetup.slice(0, maxTotalChars - appliedChars).trimEnd();
    appliedChars += content.length;
    setupSources.push({
      kind: "setup-config",
      title: "setup.projectInstructions",
      chars: setup.length,
      included: content.length > 0,
      preview: previewInstruction(content),
      ...(content.length === 0 ? { omittedReason: "over the size cap" } : { content }),
      ...(content.length > 0 && content.length < setup.length ? { truncated: true } : {})
    });
  }
  if (setupNote.withheld) {
    // As for a withheld file: a receipt with no content and no size.
    setupSources.push({
      kind: "setup-config",
      title: "setup.projectInstructions",
      path: ".omega/chat.config.json",
      chars: 0,
      included: false,
      omittedReason: "not trusted",
      preview: ""
    });
  }
  sources.unshift(...setupSources);

  return {
    protocol: PROJECT_INSTRUCTION_PROTOCOL,
    status: sources.some((source) => source.included) ? "active" : "none",
    appliedChars,
    sources,
    next: sources.some((source) => source.included)
      ? ["/instructions --json", "/setup wizard"]
      : ["/setup wizard", "create AGENTS.md"]
  };
}

export function projectInstructionSystemText(status: ChatProjectInstructionStatus): string | undefined {
  const included = status.sources.filter((source) => source.included && source.content !== undefined);
  if (included.length === 0) {
    return undefined;
  }
  return [
    "Project instructions below are loaded from Omega chat setup and local repo instruction files.",
    "Follow them when they are compatible with higher-priority system/developer instructions and safety policy.",
    "",
    ...included.flatMap((source) => {
      // The provider sees the user's own file as ~/.omega/AGENTS.md; /instructions keeps the absolute path.
      const shown = source.layer === "user" ? "~/.omega/AGENTS.md" : undefined;
      return [
        `## ${shown ?? source.title}`,
        ...(source.path !== undefined ? [`Source: ${shown ?? source.path}`] : []),
        source.content ?? ""
      ];
    })
  ].join("\n");
}

export function formatProjectInstructionStatus(
  status: ChatProjectInstructionStatus,
  json: boolean,
  options: { readonly reloaded?: boolean; readonly workflow?: ChatWorkflowCockpitSummary } = {}
): string {
  if (json) {
    return `${JSON.stringify({
      projectInstructions: {
        protocol: status.protocol,
        ...(options.reloaded === true ? { reloaded: true } : {}),
        status: status.status,
        appliedChars: status.appliedChars,
        sources: status.sources.map((source) => ({
          kind: source.kind,
          title: source.title,
          ...(source.layer !== undefined ? { layer: source.layer } : {}),
          ...(source.path !== undefined ? { path: source.path } : {}),
          chars: source.chars,
          included: source.included,
          ...(source.truncated === true ? { truncated: true } : {}),
          ...(source.omittedReason !== undefined ? { omittedReason: source.omittedReason } : {}),
          preview: source.preview
        })),
        ...(options.workflow !== undefined ? { workflow: options.workflow } : {}),
        next: status.next
      }
    })}\n`;
  }
  if (status.sources.length === 0 && status.status === "none") {
    return [
      "",
      `  project instructions${options.reloaded === true ? " reloaded" : ""}: none loaded`,
      "    setup config : not set",
      "    repo files    : no AGENTS.md / CLAUDE.md / .omega/instructions.md found",
      ...(options.workflow !== undefined ? [`    workflow      : ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
      "    next          : /setup wizard or create AGENTS.md",
      ""
    ].join("\n");
  }
  const rows = status.sources.length > 0
    ? status.sources.map((source) => {
      const marker = source.included ? "applied" : "skipped";
      const truncated = source.truncated === true ? " · truncated" : "";
      const reason = source.omittedReason !== undefined ? ` · ${source.omittedReason}` : "";
      const location = source.path !== undefined ? ` · ${source.path}` : "";
      return `    ${marker.padEnd(7)} ${source.layer ?? source.title}${location} · ${source.chars} chars${truncated}${reason}`;
    }).join("\n")
    : "    none";
  const previews = status.sources
    .filter((source) => source.included && source.preview.length > 0)
    .slice(0, 3)
    .map((source) => `    ${source.title}: ${source.preview}`)
    .join("\n");
  return [
    "",
    `  project instructions${options.reloaded === true ? " reloaded" : ""}: ${status.status} · ${status.appliedChars} chars applied`,
    rows,
    ...(previews.length > 0 ? ["    preview:", previews] : []),
    ...(options.workflow !== undefined ? [`    workflow      : ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
    `    next          : ${status.next.join(" · ")}`,
    ""
  ].join("\n");
}

export interface ChatGuidanceFormatOptions {
  readonly reloaded?: boolean;
  readonly skillRows: readonly string[];
  readonly workflow?: ChatWorkflowCockpitSummary;
}

/** Render the one-turn guidance inventory without changing the existing /instructions contract. */
export function formatGuidanceStatus(
  status: ChatProjectInstructionStatus,
  json: boolean,
  options: ChatGuidanceFormatOptions
): string {
  const skills = options.skillRows.map(sanitizeGuidanceRow);
  const projectInstructions = {
    protocol: status.protocol,
    status: status.status,
    appliedChars: status.appliedChars,
    sources: status.sources.map((source) => ({
      kind: source.kind,
      title: source.title,
      ...(source.layer !== undefined ? { layer: source.layer } : {}),
      ...(source.path !== undefined ? { path: source.path } : {}),
      chars: source.chars,
      included: source.included,
      ...(source.truncated === true ? { truncated: true } : {}),
      ...(source.omittedReason !== undefined ? { omittedReason: source.omittedReason } : {}),
      preview: source.preview
    })),
    next: status.next
  };
  const active = status.status === "active" || skills.length > 0;
  if (json) {
    return `${JSON.stringify({
      guidance: {
        protocol: GUIDANCE_PROTOCOL,
        ...(options.reloaded === true ? { reloaded: true } : {}),
        status: active ? "active" : "none",
        scope: "current turn",
        precedence: GUIDANCE_PRECEDENCE,
        projectInstructions,
        skills,
        ...(options.workflow !== undefined ? { workflow: options.workflow } : {})
      }
    })}\n`;
  }
  const instructionRows = status.sources.length > 0
    ? status.sources.map((source) => {
      const marker = source.included ? "applied" : "skipped";
      const truncated = source.truncated === true ? " · truncated" : "";
      const reason = source.omittedReason !== undefined ? ` · ${source.omittedReason}` : "";
      const location = source.path !== undefined ? ` · ${source.path}` : "";
      return `    ${marker.padEnd(7)} ${source.layer ?? source.title}${location} · ${source.chars} chars${truncated}${reason}`;
    })
    : ["    none"];
  return [
    "",
    `  guidance${options.reloaded === true ? " reloaded" : ""}: ${active ? "active" : "none"} · current turn`,
    `    precedence : ${GUIDANCE_PRECEDENCE.join(" > ")}`,
    "    instructions:",
    ...instructionRows,
    "    skills and runbooks:",
    ...(skills.length > 0 ? skills.map((row) => `    ${row}`) : ["    none loaded"]),
    ...(options.workflow !== undefined ? [`    workflow      : ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
    "    /guidance --json shows the same inventory as structured data",
    ""
  ].join("\n");
}

function sanitizeGuidanceRow(row: string): string {
  return regExpReplace(row, /[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/**
 * The repo instruction files a trusted directory would load, by workspace-relative name only, for the trust card's
 * preview and the trust inventory. It runs the layered loader twice and opens no repo file:
 *
 *   - as an untrusted directory, where every root, folder and local file and every rule is a receipt with no content;
 *   - as a trusted directory with a size cap of zero, where the loader makes each check it makes before a read (a
 *     file whose target is outside the workspace, a secret or internal target, a hard link) and then stops at the cap.
 *
 * A root, folder or local file is listed when the trusted run admits it, so a file the loader refuses (GEMINI.md
 * linked to a file outside the folder) is left out, as the prompt leaves it out. What only a file's text decides is
 * not checked, since no file is read: an empty file, a second name for a file already loaded, and the size budget.
 * A rule is listed by its untrusted receipt, without the trusted run's checks: whether a rule applies depends on its
 * scope, which only its text says. The user layer is left out: the loader gets no home directory, so no user-home
 * file is opened or listed.
 */
export function discoverInstructionFiles(workspaceRoot: string, cwd: string = workspaceRoot): string[] {
  const receipts = loadInstructionFiles({ workspaceRoot, cwd, trusted: false }).sources
    .filter((source) => source.layer !== "user" && source.omittedReason === "not trusted");
  const admitted = new Set(loadInstructionFiles({ workspaceRoot, cwd, trusted: true, maxFileChars: 0, maxTotalChars: 0 }).sources
    .filter((source) => source.layer !== "user" && source.omittedReason === "over the size cap")
    .map((source) => source.path));
  return [...new Set(receipts.filter((source) => source.layer.startsWith("rule ") || admitted.has(source.path)).map((source) => source.path))];
}

/**
 * The config merge lets the repo's own `.omega/chat.config.json` set `setup.projectInstructions`. Outside a trusted
 * directory only the user's file supplies the note; the repo's value is withheld. The merge records the origin, and
 * the repo file is read as well, so a config copied or loaded before that file changed is not taken as the user's. A
 * setup object with no record (a copy or a rebuilt object) fails closed: its note counts as the repo's unless the
 * user's file holds the same text, and only the user's file supplies the note.
 */
function setupInstructions(input: ProjectInstructionInput, homeDir: string, trusted: boolean): { readonly text: string; readonly withheld: boolean } {
  const merged = input.config.setup?.projectInstructions ?? "";
  if (trusted) return { text: merged, withheld: false };
  const recorded = setupInstructionProvenance(input.config);
  const repoFile = pickChatConfig(readJsonFileSafely(projectChatConfigPath(input.workspaceRoot))).setup?.projectInstructions;
  if (recorded !== undefined && recorded.project === undefined && repoFile === undefined) return { text: merged, withheld: false };
  if (recorded === undefined && normalizeInstructionText(merged).length === 0 && repoFile === undefined) return { text: "", withheld: false };
  const user = recorded !== undefined ? recorded.user : pickChatConfig(readJsonFileSafely(path.join(homeDir, "config.json"))).setup?.projectInstructions;
  const unattributed = recorded === undefined && normalizeInstructionText(merged) !== normalizeInstructionText(user ?? "") ? normalizeInstructionText(merged) : "";
  const repo = normalizeInstructionText(recorded?.project ?? "") || normalizeInstructionText(repoFile ?? "") || unattributed;
  return { text: user ?? "", withheld: repo.length > 0 };
}

function normalizeInstructionText(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function previewInstruction(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  const preview = collapsed.length > PREVIEW_CHARS ? `${collapsed.slice(0, PREVIEW_CHARS - 1)}…` : collapsed;
  // The preview reaches terminals: show control characters escaped (the prompt keeps the text as written).
  return preview.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function parseProjectInstructionArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean; readonly reload: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json" && arg !== "reload" && arg !== "refresh");
  const reloadArgs = args.filter((arg) => arg === "reload" || arg === "refresh");
  if (extras.length === 0 && reloadArgs.length <= 1) {
    return { ok: true, json, reload: reloadArgs.length === 1 };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/instructions",
    args: args.join(" ")
  };
}

function formatProjectInstructionArgumentError(
  line: string,
  token: string,
  args: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["reload", "refresh", "--json"],
    examples: ["/instructions --json", "/instructions reload --json", "/rules refresh --json"],
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} accepts reload, refresh, or --json.`,
    `  Extra arguments: ${args}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Try: /instructions reload --json",
    ""
  ].join("\n");
}

function projectInstructionWorkflowCockpit(
  input: Pick<ProjectInstructionSlashCommandInput, "getLastWorkflowReceipt">
): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}
