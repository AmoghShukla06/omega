import type { MemoryRecord, MemoryStore } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_CHECK_COMMAND
} from "./setup-wizard.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const PROJECT_INIT_PROTOCOL = "omega-chat-project-init/v0";
const PROJECT_INIT_COMMAND = "/init --json";
const PROJECT_INIT_MEMORY_TAGS = ["project", "init", "structure"] as const;
const PROJECT_INIT_INSTRUCTION_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".omega/instructions.md"
] as const;
const PROJECT_INIT_NEXT = [
  "/instructions --json",
  "/onboarding --json",
  "/setup questions --json",
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  "/readiness --json"
] as const;

export interface ProjectInitSandbox {
  listFiles(path: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
  writeFile?(path: string, content: string): Promise<void>;
}

export interface ProjectInitAgentsConfirmRequest {
  readonly path: "AGENTS.md";
  readonly overwrite: boolean;
  readonly proposedContent: string;
  readonly existingContent?: string;
}

export interface ProjectInitSlashCommandInput {
  readonly sandbox: ProjectInitSandbox;
  readonly memory: MemoryStore;
  readonly agentId: string;
  readonly projectId: string;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** Optional flags supplied via slash line; populated by createProjectInitSlashCommand. */
  readonly writeAgents?: boolean;
  readonly yes?: boolean;
  readonly overwrite?: boolean;
  /** Optional explicit review/confirm callback before writing or overwriting AGENTS.md. */
  readonly confirmWriteAgentsMd?: (request: ProjectInitAgentsConfirmRequest) => Promise<boolean>;
  /** The session's live directory-trust gate; absent means instruction excerpts are withheld. */
  readonly getTrustAllowsFileInstructions?: () => boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface ChatProjectInitAgentsOutcome {
  readonly path: "AGENTS.md";
  readonly existedBefore: boolean;
  readonly status: "created" | "overwritten" | "offered" | "skipped-existing" | "declined" | "failed" | "withheld";
  readonly written: boolean;
  readonly preview?: string;
  readonly reason?: string;
}

export interface ChatProjectInitReceipt {
  readonly protocol: typeof PROJECT_INIT_PROTOCOL;
  readonly ok: true;
  readonly command: typeof PROJECT_INIT_COMMAND;
  readonly status: "initialized" | "already-exists";
  readonly project: string;
  readonly target: {
    readonly path: ".";
    readonly kind: "workspace-root";
  };
  readonly scan: {
    readonly path: ".";
    readonly entries: number;
    readonly entryLimit: 200;
    readonly truncated: boolean;
    readonly directories: number;
    readonly files: number;
    readonly signals: number;
  };
  readonly writes: {
    readonly memory: {
      readonly scope: "workspace";
      readonly workspaceId: string;
      readonly kind: "project-init";
      readonly tags: typeof PROJECT_INIT_MEMORY_TAGS;
      readonly status: "created" | "skipped-existing" | "failed";
      readonly created: number;
      readonly skipped: number;
      readonly failed: number;
      readonly recordId?: string;
      readonly reason?: string;
    };
    readonly agentsMd?: ChatProjectInitAgentsOutcome;
  };
  readonly instructions: {
    readonly status: "detected" | "missing" | "withheld";
    readonly files: readonly {
      readonly path: string;
      readonly chars: number;
      readonly preview: string;
    }[];
    readonly appliedBy: "/instructions --json";
    readonly next: readonly string[];
  };
  readonly counts: {
    readonly created: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly safety: {
    readonly writes: true;
    readonly writeTargets: readonly ("workspace-memory" | "AGENTS.md")[];
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly networkCall: false;
    readonly modelTurn: false;
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: {
    readonly instructions: "/instructions --json";
    readonly onboarding: "/onboarding --json";
    readonly questions: "/setup questions --json";
    readonly bootstrap: typeof CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND;
    readonly plan: typeof CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
    readonly apply: typeof CHAT_SETUP_APPLY_COMMAND;
    readonly check: typeof CHAT_SETUP_CHECK_COMMAND;
    readonly readiness: "/readiness --json";
    readonly sequence: typeof PROJECT_INIT_NEXT;
  };
}

export function createProjectInitSlashCommand<Ctx>(
  input: ProjectInitSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/init",
    summary: "scan the project, seed project memory, and offer a reviewed AGENTS.md",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/init",
    run: async (line) => {
      const parsed = parseProjectInitArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatProjectInitArgumentError(line, parsed.args, parsed.json, projectInitWorkflowCockpit(input)));
        return;
      }
      await handleProjectInitCommand({
        ...input,
        json: parsed.json,
        ...(parsed.writeAgents ? { writeAgents: true } : {}),
        ...(parsed.yes ? { yes: true } : {}),
        ...(parsed.overwrite ? { overwrite: true } : {}),
      });
    }
  };
}

export function generateAgentsMdFromScan(input: {
  readonly projectId: string;
  readonly dirs: readonly string[];
  readonly files: readonly string[];
  readonly packageName?: string;
  readonly scripts?: Readonly<Record<string, string>>;
}): string {
  const title = input.packageName ?? input.projectId;
  const dirList = input.dirs.slice(0, 12).join(", ") || "(root files only)";
  const fileList = input.files.slice(0, 12).join(", ") || "(none)";
  const lines = [
    `# AGENTS.md — ${title}`,
    "",
    "Repository instructions generated from `/init` project scan. Review and customize as needed.",
    "",
    "## Layout",
    `- Top-level directories: ${dirList}`,
    `- Top-level files: ${fileList}`,
  ];
  const scriptKeys = input.scripts !== undefined ? Object.keys(input.scripts) : [];
  if (scriptKeys.length > 0) {
    lines.push("", "## Scripts & Verification");
    for (const key of ["build", "typecheck", "lint", "test", "dev"]) {
      const cmd = input.scripts !== undefined && Object.hasOwn(input.scripts, key) ? input.scripts[key] : undefined;
      if (typeof cmd === "string" && cmd.trim().length > 0) {
        lines.push(`- \`${key}\`: \`${cmd.trim()}\``);
      }
    }
    const extra = scriptKeys.filter((k) => !["build", "typecheck", "lint", "test", "dev"].includes(k)).slice(0, 4);
    for (const key of extra) {
      const cmd = input.scripts !== undefined && Object.hasOwn(input.scripts, key) ? input.scripts[key] : undefined;
      if (typeof cmd === "string" && cmd.trim().length > 0) {
        lines.push(`- \`${key}\`: \`${cmd.trim()}\``);
      }
    }
  } else {
    lines.push("", "## Working Conventions", "- Run project build and tests before finishing changes.");
  }
  lines.push("");
  return lines.join("\n");
}

export async function handleProjectInitCommand(input: ProjectInitSlashCommandInput): Promise<void> {
  const workflow = projectInitWorkflowCockpit(input);
  let entries: string[] = [];
  try {
    entries = await input.sandbox.listFiles(".");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    writeOut(
      input.io,
      input.json
        ? `${JSON.stringify({ init: "failed", error: detail, ...(workflow !== undefined ? { workflow } : {}) })}\n`
        : `\n  \u26a0 /init could not scan the project: ${detail}${workflow !== undefined ? `\n  Workflow: ${formatWorkflowCockpitSummary(workflow)}` : ""}\n`
    );
    return;
  }

  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries.slice(0, 200)) {
    try {
      await input.sandbox.listFiles(entry);
      dirs.push(entry);
    } catch {
      files.push(entry);
    }
  }

  const signals: string[] = [];
  const instructionFiles: Array<ChatProjectInitReceipt["instructions"]["files"][number]> = [];
  let packageName: string | undefined;
  let packageScripts: Record<string, string> | undefined;
  const readManifest = async (name: string, take: number): Promise<void> => {
    try {
      const raw = await input.sandbox.readFile(name);
      if (name === "package.json") {
        try {
          const parsedPkg = JSON.parse(raw) as { name?: unknown; scripts?: unknown };
          if (typeof parsedPkg.name === "string" && parsedPkg.name.trim().length > 0) {
            packageName = parsedPkg.name.trim();
          }
          if (parsedPkg.scripts !== null && typeof parsedPkg.scripts === "object" && !Array.isArray(parsedPkg.scripts)) {
            const cleanScripts: Record<string, string> = {};
            for (const [k, v] of Object.entries(parsedPkg.scripts as Record<string, unknown>)) {
              if (typeof v === "string") cleanScripts[k] = v;
            }
            packageScripts = cleanScripts;
          }
        } catch {
          // Malformed JSON still yields raw header lines below.
        }
      }
      const head = raw.split("\n").slice(0, take).join(" ").replace(/\s+/g, " ").trim();
      if (head.length > 0) {
        signals.push(`${name}: ${head.slice(0, 300)}`);
      }
    } catch {
      // Absent or unreadable; skip.
    }
  };
  let cachedAgentsContent: string | undefined;
  const readInstructionSignal = async (name: string): Promise<void> => {
    try {
      const raw = await input.sandbox.readFile(name);
      if (name === "AGENTS.md") cachedAgentsContent = raw;
      const normalized = raw.replace(/\s+/g, " ").trim();
      if (normalized.length === 0) {
        return;
      }
      instructionFiles.push({
        path: name,
        chars: raw.length,
        preview: normalized.slice(0, 180)
      });
      signals.push(`${name}: ${normalized.slice(0, 300)}`);
    } catch {
      // Optional instruction file; skip.
    }
  };

  const readmeName = files.find((file) => /^readme(\.md|\.txt)?$/i.test(file));
  if (readmeName !== undefined) {
    await readManifest(readmeName, 6);
  }
  for (const manifest of ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml"]) {
    if (files.includes(manifest)) {
      await readManifest(manifest, 8);
    }
  }
  // Persisted summaries can be recalled into later turns, so instruction excerpts need the same
  // gate as the session's instruction loader. Keep the names-only scan above independent of trust.
  const trustAllowsFileInstructions = input.getTrustAllowsFileInstructions?.() === true;
  if (trustAllowsFileInstructions) {
    for (const instructionFile of PROJECT_INIT_INSTRUCTION_FILES) {
      await readInstructionSignal(instructionFile);
    }
  }

  const summary =
    `Project structure (from /init): directories: ${dirs.slice(0, 40).join(", ") || "(none)"}. ` +
    `top-level files: ${files.slice(0, 40).join(", ") || "(none)"}.` +
    (signals.length > 0 ? ` Signals \u2014 ${signals.join(" | ")}` : "");

  const memoryWrite = await writeProjectInitMemory(input, summary);
  const agentsExistedBefore = entries.includes("AGENTS.md");
  const proposedAgentsMd = generateAgentsMdFromScan({
    projectId: input.projectId,
    dirs,
    files,
    ...(packageName !== undefined ? { packageName } : {}),
    ...(packageScripts !== undefined ? { scripts: packageScripts } : {}),
  });
  const agentsOutcome = await maybeOfferOrWriteAgentsMd(input, {
    proposedContent: proposedAgentsMd,
    existedBefore: agentsExistedBefore,
    existingContent: trustAllowsFileInstructions ? cachedAgentsContent : undefined,
  });

  if ((agentsOutcome.status === "created" || agentsOutcome.status === "overwritten") && trustAllowsFileInstructions) {
    const existingIndex = instructionFiles.findIndex((f) => f.path === "AGENTS.md");
    const entry = {
      path: "AGENTS.md",
      chars: proposedAgentsMd.length,
      preview: proposedAgentsMd.replace(/\s+/g, " ").trim().slice(0, 180),
    };
    if (existingIndex >= 0) {
      instructionFiles[existingIndex] = entry;
    } else {
      instructionFiles.unshift(entry);
    }
  }

  const receipt = buildProjectInitReceipt({
    input,
    entries,
    directories: dirs.length,
    files: files.length,
    signals: signals.length,
    instructionFiles,
    trustAllowsFileInstructions,
    memoryWrite,
    agentsOutcome
  });

  if (input.json) {
    writeOut(
      input.io,
      `${JSON.stringify({
        init: "ok",
        directories: dirs.length,
        files: files.length,
        signals: signals.length,
        projectInit: receipt
      })}\n`
    );
    return;
  }

  const memoryOutcome = memoryWrite.status === "created"
    ? "initialized project memory (saved)"
    : memoryWrite.status === "skipped-existing"
      ? "project memory not saved: a summary already exists"
      : "project memory not saved: write failed";
  const instructionOutcome = !trustAllowsFileInstructions
    ? "not read because directory trust withholds instruction files"
    : instructionFiles.length > 0
      ? `${instructionFiles.map((file) => file.path).join(", ")} detected`
      : "no AGENTS.md or CLAUDE.md detected";
  const agentsLines = formatAgentsMdOutcomeLines(agentsOutcome, proposedAgentsMd);
  writeOut(
    input.io,
    `\n  \u270e ${memoryOutcome} \u00b7 ${dirs.length} dirs, ${files.length} files` +
      `${signals.length > 0 ? `, ${signals.length} signal(s)` : ""} scanned.\n` +
      "  Project scan complete; inspect stored records with /memory.\n" +
      `  Instructions: ${instructionOutcome}.\n` +
      agentsLines +
      `${receipt.workflow !== undefined ? `  Workflow: ${formatWorkflowCockpitSummary(receipt.workflow)}\n` : ""}` +
      "  Next: /instructions --json -> /onboarding --json -> /setup next --json\n"
  );
}

async function askAgentsConfirm(
  input: ProjectInitSlashCommandInput,
  request: ProjectInitAgentsConfirmRequest
): Promise<boolean | undefined> {
  if (input.confirmWriteAgentsMd !== undefined) {
    return await input.confirmWriteAgentsMd(request);
  }
  if (input.io.confirm !== undefined) {
    return await input.io.confirm({
      command: request.overwrite
        ? "Overwrite existing AGENTS.md with scanned project draft?"
        : "Write AGENTS.md from scanned project draft?",
      risk: "moderate",
      kind: "file_edit",
      tool: "init_agents_md",
      grants: [],
      workspaceContained: true,
      detail: request.proposedContent,
    });
  }
  return undefined;
}

async function maybeOfferOrWriteAgentsMd(
  input: ProjectInitSlashCommandInput,
  params: {
    readonly proposedContent: string;
    readonly existedBefore: boolean;
    readonly existingContent: string | undefined;
  }
): Promise<ChatProjectInitAgentsOutcome> {
  const { existedBefore } = params;
  if (input.sandbox.writeFile === undefined) {
    return {
      path: "AGENTS.md",
      existedBefore,
      status: existedBefore ? "skipped-existing" : "offered",
      written: false,
      preview: params.proposedContent,
      reason: existedBefore
        ? "existing AGENTS.md preserved (no write capability attached)"
        : "draft generated; no file-write sandbox attached",
    };
  }

  // Never overwrite an existing AGENTS.md without asking or receiving explicit --overwrite approval.
  if (existedBefore) {
    const wantsInteractive =
      !input.json &&
      (input.confirmWriteAgentsMd !== undefined || input.io.confirm !== undefined) &&
      (input.writeAgents === true || input.overwrite === true);
    const wantsExplicitNonInteractiveOverwrite = input.overwrite === true && input.yes === true;
    if (wantsInteractive) {
      const approved = await askAgentsConfirm(input, {
        path: "AGENTS.md",
        overwrite: true,
        proposedContent: params.proposedContent,
        ...(params.existingContent !== undefined ? { existingContent: params.existingContent } : {}),
      });
      if (approved !== true) {
        return {
          path: "AGENTS.md",
          existedBefore: true,
          status: "declined",
          written: false,
          preview: params.proposedContent,
          reason: "kept existing AGENTS.md after review",
        };
      }
      try {
        await input.sandbox.writeFile("AGENTS.md", params.proposedContent);
        return {
          path: "AGENTS.md",
          existedBefore: true,
          status: "overwritten",
          written: true,
          preview: params.proposedContent,
        };
      } catch (error) {
        return {
          path: "AGENTS.md",
          existedBefore: true,
          status: "failed",
          written: false,
          preview: params.proposedContent,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (wantsExplicitNonInteractiveOverwrite) {
      try {
        await input.sandbox.writeFile("AGENTS.md", params.proposedContent);
        return {
          path: "AGENTS.md",
          existedBefore: true,
          status: "overwritten",
          written: true,
          preview: params.proposedContent,
        };
      } catch (error) {
        return {
          path: "AGENTS.md",
          existedBefore: true,
          status: "failed",
          written: false,
          preview: params.proposedContent,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return {
      path: "AGENTS.md",
      existedBefore: true,
      status: "skipped-existing",
      written: false,
      preview: params.proposedContent,
      reason: "AGENTS.md already exists and is never overwritten without asking (/init --agents --overwrite to replace after review)",
    };
  }

  // New AGENTS.md (does not exist yet)
  const canConfirm = !input.json && (input.confirmWriteAgentsMd !== undefined || input.io.confirm !== undefined);
  if (canConfirm) {
    const approved = await askAgentsConfirm(input, {
      path: "AGENTS.md",
      overwrite: false,
      proposedContent: params.proposedContent,
    });
    if (approved !== true) {
      return {
        path: "AGENTS.md",
        existedBefore: false,
        status: "declined",
        written: false,
        preview: params.proposedContent,
        reason: "user declined writing AGENTS.md after review",
      };
    }
    try {
      await input.sandbox.writeFile("AGENTS.md", params.proposedContent);
      return {
        path: "AGENTS.md",
        existedBefore: false,
        status: "created",
        written: true,
        preview: params.proposedContent,
      };
    } catch (error) {
      return {
        path: "AGENTS.md",
        existedBefore: false,
        status: "failed",
        written: false,
        preview: params.proposedContent,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (input.writeAgents === true && input.yes === true) {
    try {
      await input.sandbox.writeFile("AGENTS.md", params.proposedContent);
      return {
        path: "AGENTS.md",
        existedBefore: false,
        status: "created",
        written: true,
        preview: params.proposedContent,
      };
    } catch (error) {
      return {
        path: "AGENTS.md",
        existedBefore: false,
        status: "failed",
        written: false,
        preview: params.proposedContent,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    path: "AGENTS.md",
    existedBefore: false,
    status: "offered",
    written: false,
    preview: params.proposedContent,
    reason: "draft AGENTS.md shown; approve interactively or pass /init --agents --yes to write",
  };
}

function formatAgentsMdOutcomeLines(
  outcome: ChatProjectInitAgentsOutcome,
  proposedContent: string
): string {
  const indentedPreview = proposedContent
    .trimEnd()
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  if (outcome.status === "created") {
    return `  AGENTS.md: created after review.\n${indentedPreview}\n`;
  }
  if (outcome.status === "overwritten") {
    return `  AGENTS.md: overwritten after explicit confirmation.\n${indentedPreview}\n`;
  }
  if (outcome.status === "declined") {
    return `  AGENTS.md: ${outcome.existedBefore ? "kept existing file untouched (overwrite declined)" : "not written (declined after review)"}.\n`;
  }
  if (outcome.status === "skipped-existing") {
    return `  AGENTS.md: existing file kept untouched (${outcome.reason ?? "already exists"}).\n`;
  }
  if (outcome.status === "failed") {
    return `  AGENTS.md: write failed (${outcome.reason ?? "unknown error"}).\n`;
  }
  return `  AGENTS.md (proposed draft — review before writing with /init --agents --yes):\n${indentedPreview}\n`;
}

async function writeProjectInitMemory(
  input: ProjectInitSlashCommandInput,
  summary: string
): Promise<ChatProjectInitReceipt["writes"]["memory"]> {
  const existing = await findExistingProjectInitMemory(input.memory, input.projectId);
  if (existing !== undefined) {
    return {
      scope: "workspace",
      workspaceId: input.projectId,
      kind: "project-init",
      tags: PROJECT_INIT_MEMORY_TAGS,
      status: "skipped-existing",
      created: 0,
      skipped: 1,
      failed: 0,
      recordId: existing.id,
      reason: "workspace project-init memory already exists"
    };
  }

  try {
    const record = await input.memory.put({
      scope: "workspace",
      agentId: input.agentId,
      workspaceId: input.projectId,
      content: summary,
      tags: [...PROJECT_INIT_MEMORY_TAGS],
      importance: 0.7,
      metadata: { projectId: input.projectId, kind: "project-init" }
    });
    return {
      scope: "workspace",
      workspaceId: input.projectId,
      kind: "project-init",
      tags: PROJECT_INIT_MEMORY_TAGS,
      status: "created",
      created: 1,
      skipped: 0,
      failed: 0,
      recordId: record.id
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      scope: "workspace",
      workspaceId: input.projectId,
      kind: "project-init",
      tags: PROJECT_INIT_MEMORY_TAGS,
      status: "failed",
      created: 0,
      skipped: 0,
      failed: 1,
      reason: detail
    };
  }
}

async function findExistingProjectInitMemory(
  memory: MemoryStore,
  projectId: string
): Promise<MemoryRecord | undefined> {
  try {
    const records = await memory.list("workspace", { identity: { workspaceId: projectId } });
    return records.find((record) =>
      record.workspaceId === projectId &&
      record.metadata?.projectId === projectId &&
      record.metadata?.kind === "project-init" &&
      (record.tags ?? []).includes("init")
    );
  } catch {
    return undefined;
  }
}

function buildProjectInitReceipt(input: {
  readonly input: ProjectInitSlashCommandInput;
  readonly entries: readonly string[];
  readonly directories: number;
  readonly files: number;
  readonly signals: number;
  readonly instructionFiles: ChatProjectInitReceipt["instructions"]["files"];
  readonly trustAllowsFileInstructions: boolean;
  readonly memoryWrite: ChatProjectInitReceipt["writes"]["memory"];
  readonly agentsOutcome: ChatProjectInitAgentsOutcome;
}): ChatProjectInitReceipt {
  const workflow = projectInitWorkflowCockpit(input.input);
  const agentsWritten = input.agentsOutcome.written;
  const writeTargets: readonly ("workspace-memory" | "AGENTS.md")[] = agentsWritten
    ? ["workspace-memory", "AGENTS.md"]
    : ["workspace-memory"];
  return {
    protocol: PROJECT_INIT_PROTOCOL,
    ok: true,
    command: PROJECT_INIT_COMMAND,
    status: input.memoryWrite.status === "skipped-existing" && !agentsWritten ? "already-exists" : "initialized",
    project: input.input.projectId,
    target: {
      path: ".",
      kind: "workspace-root"
    },
    scan: {
      path: ".",
      entries: input.entries.length,
      entryLimit: 200,
      truncated: input.entries.length > 200,
      directories: input.directories,
      files: input.files,
      signals: input.signals
    },
    writes: {
      memory: input.memoryWrite,
      agentsMd: input.agentsOutcome
    },
    instructions: {
      status: !input.trustAllowsFileInstructions ? "withheld" : input.instructionFiles.length > 0 ? "detected" : "missing",
      files: input.instructionFiles,
      appliedBy: "/instructions --json",
      next: !input.trustAllowsFileInstructions || input.instructionFiles.length > 0
        ? ["/instructions --json", "/onboarding --json", "/setup next --json"]
        : ["/instructions --json", "/init --agents", "/onboarding --json", "/setup next --json"]
    },
    counts: {
      created: input.memoryWrite.created + (input.agentsOutcome.status === "created" ? 1 : 0),
      skipped: input.memoryWrite.skipped + (input.agentsOutcome.status === "skipped-existing" || input.agentsOutcome.status === "declined" ? 1 : 0),
      failed: input.memoryWrite.failed + (input.agentsOutcome.status === "failed" ? 1 : 0)
    },
    safety: {
      writes: true,
      writeTargets,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      networkCall: false,
      modelTurn: false
    },
    ...(workflow !== undefined ? { workflow } : {}),
    next: {
      instructions: "/instructions --json",
      onboarding: "/onboarding --json",
      questions: "/setup questions --json",
      bootstrap: CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      plan: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
      apply: CHAT_SETUP_APPLY_COMMAND,
      check: CHAT_SETUP_CHECK_COMMAND,
      readiness: "/readiness --json",
      sequence: PROJECT_INIT_NEXT
    }
  };
}

function parseProjectInitArgs(
  line: string,
  globalJson: boolean
):
  | { readonly ok: true; readonly json: boolean; readonly writeAgents: boolean; readonly yes: boolean; readonly overwrite: boolean }
  | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1).filter((arg) => arg.length > 0);
  const json = globalJson || args.includes("--json");
  const writeAgents = args.includes("--agents") || args.includes("--write-agents");
  const yes = args.includes("--yes");
  const overwrite = args.includes("--overwrite");
  const validFlags = new Set(["--json", "--agents", "--write-agents", "--yes", "--overwrite"]);
  const extras = args.filter((arg) => !validFlags.has(arg));
  if (extras.length === 0) {
    return { ok: true, json, writeAgents, yes, overwrite };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatProjectInitArgumentError(
  line: string,
  args: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/init",
    reason: "unexpected-arguments",
    args,
    valid: ["--json", "--agents", "--write-agents", "--yes", "--overwrite"],
    examples: ["/init --json", "/init --agents --yes"],
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /init accepts only --json, --agents, --yes, or --overwrite.",
    `  Extra arguments: ${args}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Try: /init --json",
    ""
  ].join("\n");
}

function projectInitWorkflowCockpit(input: ProjectInitSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}
