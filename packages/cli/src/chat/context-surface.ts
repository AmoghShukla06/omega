import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LocalSandbox, MemoryBlock, MemoryStore } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { offeredCommandLine } from "./command-retirement.js";
import { buildMessagingHandoffPath } from "./connection-surface.js";
import { handleCopyCommand, type ChatCopyReleasePackageSequenceReference } from "./copy-surface.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  buildWorkspaceMap,
  formatWorkspaceMap,
  handleDropPinnedContext,
  handlePinCommand,
  handleSaveLatestAssistant,
  isWorkspaceMapAutoContextPath,
  loadPromptFromFile,
  pinContextPaths,
  type ChatWorkspaceMap,
  type ChatPinnedContext,
  type ChatPinContextResult
} from "./context-files.js";
import {
  formatContextSnapshot,
  renderContextSnapshotText,
  type ChatContextMemoryBlocks,
  type ChatContextRepairLink,
  type ChatContextSnapshot
} from "./status-formatters.js";
import {
  buildChatRouteCommandPolicy,
  type ChatRouteCommandPolicy
} from "./route-command-policy.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary, formatWorkflowCockpitSummaryForUser,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatInputCostPreview } from "./input-cost-preview.js";
import type { ChatCommandIo } from "./types.js";
import { importAutoMemory, inspectAutoMemorySources, type AutoMemoryImportResult, type AutoMemoryPlatform, type AutoMemoryStatus } from "./memory-import-surface.js";
import { writeOut } from "./utils.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { extractChatShareWorkflow, isChatShareHtml } from "./share-surface.js";
import { isSavedWorkflowName, parseSavedWorkflowValue } from "./saved-workflows.js";

interface ContextTurnContext {
  pendingTurnInput: string | undefined;
}

interface ParsedContextArgs {
  readonly token: string;
  readonly input: string;
  readonly rawArgs: string;
  readonly args: readonly string[];
  readonly json: boolean;
}

type JsonOnlyContextArgs =
  | { readonly ok: true; readonly json: boolean }
  | { readonly ok: false; readonly token: string; readonly input: string; readonly args: string; readonly json: boolean };

type ContextCommandArgs =
  | { readonly ok: true; readonly json: boolean; readonly mode: "snapshot" | "all" | "next" | "release"; readonly input: string }
  | { readonly ok: false; readonly token: string; readonly input: string; readonly args: string; readonly json: boolean };

type MapContextArgs =
  | { readonly ok: true; readonly json: boolean; readonly query?: string }
  | { readonly ok: false; readonly token: string; readonly input: string; readonly args: string; readonly json: boolean; readonly usage: string };

type RequiredContextArgs =
  | { readonly ok: true; readonly json: boolean; readonly args: readonly string[] }
  | { readonly ok: false; readonly token: string; readonly input: string; readonly args: string; readonly json: boolean; readonly detail: string; readonly valid: readonly string[]; readonly examples: readonly string[] };

type ChatImportScanMode = "status" | "claude" | "codex" | "agents";

interface ChatImportStatusRow {
  readonly id: string;
  readonly platform: "claude" | "codex" | "agents";
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly status: "present" | "missing" | "unreadable";
  readonly entries?: number;
  readonly importCommand?: string;
  readonly error?: string;
}

interface ChatImportStatusReceipt {
  readonly protocol: "omega-chat-import-status/v0";
  readonly command: "/import status --json";
  readonly aliases: readonly ["/import claude --json", "/import codex --json", "/import agents --json"];
  readonly invokedAs: string;
  readonly mode: ChatImportScanMode;
  readonly summary: {
    readonly scanned: number;
    readonly present: number;
    readonly missing: number;
    readonly unreadable: number;
    readonly fileImportPreserved: true;
  };
  readonly rows: readonly ChatImportStatusRow[];
  readonly autoMemory?: AutoMemoryStatus;
  readonly next: readonly string[];
  readonly safety: {
    readonly commandOnly: true;
    readonly modelTurn: false;
    readonly readsKnownSetupMetadata: true;
    readonly readsFileContents: false;
    readonly readsSecrets: false;
    readonly writes: false;
    readonly runsShell: false;
    readonly liveNetwork: false;
  };
}

const COPY_CONTEXT_RELEASE_PACKAGE_SEQUENCE: ChatCopyReleasePackageSequenceReference = {
  protocol: "omega-chat-m1-release-package-sequence/v0",
  command: "/release package --json",
  path: "releasePackage.finalSequence",
  commands: [
    "/release run --json",
    "/release evidence --json",
    "/release package --json",
    "/release package-proof --json",
    "/release package-evidence --json",
    ...CHAT_MANUAL_HANDOFF_COMMANDS
  ],
  afterRunProofCommand: "/release package --json",
  runnerDisposition: "after-run-proof"
};

const OSS_RELEASE_CONTEXT_PATHS = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "docs/OPEN-CORE-BOUNDARY.md",
  "docs/REPOSITORY-MIGRATION.md"
] as const;

export interface ContextSlashCommandsInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly sandbox: LocalSandbox;
  /** The repo root and governed memory store used by `/import <provider> memory`; `/import <share.html>` checks trust for the same root. */
  readonly workspaceRoot?: string;
  readonly projectId?: string;
  readonly memory?: MemoryStore;
  readonly pinnedContexts: ChatPinnedContext[];
  readonly persistPinnedContexts?: () => Promise<void>;
  readonly getSnapshot: () => ChatContextSnapshot;
  readonly getLatestAssistantMessage: () => string;
  readonly recordFileUndo?: (delta: { readonly path: string; readonly before: string | null; readonly beforeBytes?: Uint8Array; readonly after: string }) => void;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /**
   * (b): the project's memory blocks for the default `/context` view. `undefined` from the call means the
   * memory store has no `listBlocks`, so its blocks are not readable; with no reader, `/context` prints no memory line.
   */
  readonly listMemoryBlocks?: () => Promise<readonly MemoryBlock[] | undefined>;
  /** whether each turn sends the project blocks to the model, and the per-turn cap; absent reads as not sent. */
  readonly getMemoryBlockSend?: () => ChatMemoryBlockSendSetting;
  readonly previewInputCost?: (input: string) => Promise<ChatInputCostPreview | undefined>;
}

interface ChatContextNextReceipt {
  readonly protocol: "omega-chat-context-next/v0";
  readonly command: "/context next --json";
  readonly aliases: readonly ["/context repair --json", "/context progress --json", "/context todo --json"];
  readonly sourceCommand: "/context --json";
  readonly status: ChatContextSnapshot["contextPack"]["status"];
  readonly m1Blocker: boolean;
  readonly pinnedContexts: number;
  readonly sourceRefs: number;
  readonly omittedItems: number;
  readonly nextCommand: string;
  readonly repairLinks: readonly ChatContextRepairLink[];
  readonly recommendations: {
    readonly status: "available" | "not-needed" | "empty-workspace";
    readonly sourceCommand: "/map --json";
    readonly commands: readonly ChatContextNextRecommendation[];
  };
  readonly commandGroups: {
    readonly inspect: readonly string[];
    readonly addContext: readonly string[];
    readonly proveM1: readonly string[];
    readonly handoff: readonly string[];
  };
  readonly bridge: ChatContextRemediationBridge;
  readonly releasePackageSequence: ChatCopyReleasePackageSequenceReference;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

interface ChatReleaseContextReceipt {
  readonly protocol: "omega-chat-release-context/v0";
  readonly command: "/context release --json";
  readonly aliases: readonly ["/context m1 --json"];
  readonly sourceCommand: "/context --json";
  readonly paths: typeof OSS_RELEASE_CONTEXT_PATHS;
  readonly pinned: ChatPinContextResult;
  readonly next: readonly ["/context --json", "/map --json", "/handoff next --json", "/progress --json"];
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly mutatesPinnedContext: true;
    readonly workspaceOnly: true;
  };
}

interface ChatContextAllAliasReceipt {
  readonly protocol: "omega-chat-context-all-alias/v0";
  readonly command: "/context all --json";
  readonly invokedAs: string;
  readonly sourceCommand: "/context --json";
  readonly mode: "full-context-snapshot";
  readonly includes: readonly ["context"];
  readonly execution: {
    readonly modelTurn: false;
    readonly pendingTurnQueued: false;
  };
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly mutatesPinnedContext: false;
    readonly modelTurn: false;
  };
}

interface ChatContextNextRecommendation {
  readonly id: string;
  readonly command: string;
  readonly reason: string;
  readonly source: "workspace-map";
  readonly path?: string;
}

interface ChatContextRemediationBridge {
  readonly protocol: "omega-chat-context-remediation-bridge/v0";
  readonly command: "/context next --json";
  readonly sourceCommand: "/context --json";
  readonly status: ChatContextSnapshot["contextPack"]["status"];
  readonly m1Blocker: boolean;
  readonly nextCommand: string;
  readonly counts: {
    readonly pinnedContexts: number;
    readonly sourceRefs: number;
    readonly omittedItems: number;
    readonly recommendations: number;
    readonly repairLinks: number;
  };
  readonly commandQueue: {
    readonly mode: "context-remediation";
    readonly commands: readonly string[];
    readonly inspectCommands: readonly string[];
    readonly contextMutationCommands: readonly string[];
    readonly promptContextReferenceCommands: readonly string[];
    readonly clipboardCommands: readonly string[];
    readonly commandPolicy: ChatRouteCommandPolicy;
    readonly topLevelCommandNotRun: true;
  };
  readonly commandPlans: readonly ChatContextRemediationCommandPlan[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly commandExecution: false;
    readonly topLevelCommandNotRun: true;
    readonly contextMutationExecuted: false;
    readonly promptInjected: false;
    readonly clipboardWritten: false;
  };
}

interface ChatContextRemediationCommandPlan {
  readonly position: number;
  readonly command: string;
  readonly disposition:
    | "safe-inspect"
    | "requires-context-mutation"
    | "requires-prompt-context-reference"
    | "requires-clipboard"
    | "requires-model-workflow";
  readonly kind:
    | "chat-command-only"
    | "chat-stateful"
    | "prompt-context-reference"
    | "clipboard-side-effect"
    | "model-workflow";
  readonly reason: string;
  readonly execution: "not-run";
}

interface SharedPageImportArgs {
  readonly path: string;
  readonly force: boolean;
  readonly json: boolean;
}

function parseSharedPageImportArgs(line: string, globalJson: boolean): SharedPageImportArgs | undefined {
  const parsed = parseContextArgs(line);
  if (parsed.token !== "/import") return undefined;
  const args = [...parsed.args];
  let force = false;
  for (let index = args.length - 1; index >= 0; index -= 1) {
    if (args[index] === "--force") {
      force = true;
      args.splice(index, 1);
    }
  }
  if (args.length !== 1 || !args[0]?.toLowerCase().endsWith(".html")) return undefined;
  return { path: args[0], force, json: globalJson || parsed.json };
}

async function writeImportedWorkflow(workspaceRoot: string, destination: string, content: string, force: boolean): Promise<void> {
  const target = path.resolve(workspaceRoot, destination);
  const omegaDir = path.dirname(path.dirname(target));
  const workflowDir = path.dirname(target);
  for (const directory of [omegaDir, workflowDir]) {
    try {
      const stat = await lstat(directory);
      if (stat.isSymbolicLink()) throw new Error(`${directory} is a symlink`);
      if (!stat.isDirectory()) throw new Error(`${directory} is not a directory`);
    } catch (error) {
      if (error instanceof Error && !/ENOENT/u.test(error.message)) throw error;
    }
  }
  await mkdir(workflowDir, { recursive: true });
  try {
    const stat = await lstat(target);
    if (stat.isSymbolicLink()) throw new Error(`${destination} is a symlink`);
    if (!stat.isFile()) throw new Error(`${destination} is not a regular file`);
    if (!force) throw new Error(`${destination} already exists`);
  } catch (error) {
    if (error instanceof Error && !/ENOENT/u.test(error.message)) throw error;
  }
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function importSharedWorkflow(input: ContextSlashCommandsInput, args: SharedPageImportArgs): Promise<boolean> {
  let html: string;
  try {
    html = await input.sandbox.readFile(args.path);
  } catch {
    return false;
  }
  if (!isChatShareHtml(html)) return false;
  const writeReceipt = (payload: Record<string, unknown>, human: string): void => {
    writeOut(input.io, args.json ? `${JSON.stringify({ importWorkflow: payload })}\n` : human);
  };
  const rawWorkflow = extractChatShareWorkflow(html);
  if (rawWorkflow === undefined) {
    writeReceipt({ ok: false, reason: "no_workflow", path: args.path }, `\n  This share has no workflow to import: ${args.path}.\n`);
    return true;
  }
  const loaded = parseSavedWorkflowValue(rawWorkflow);
  if (!loaded.ok) {
    writeReceipt({ ok: false, reason: loaded.reason, path: args.path, error: loaded.detail }, `\n  Workflow not imported: ${loaded.detail}\n`);
    return true;
  }
  const workflowName = typeof loaded.workflow.name === "string"
    ? loaded.workflow.name
    : typeof loaded.workflow.id === "string" ? loaded.workflow.id : "";
  if (!isSavedWorkflowName(workflowName)) {
    writeReceipt({ ok: false, reason: "invalid_name", path: args.path, name: workflowName }, `\n  Workflow not imported: its name must be lower-case letters, digits and dashes, starting with a letter (at most 48).\n`);
    return true;
  }
  const workspaceRoot = input.workspaceRoot ?? input.io.workspace ?? process.cwd();
  const env = input.io.env ?? process.env;
  if (!directoryTrustAllowsRelaxations({ workspaceRoot, env })) {
    writeReceipt({ ok: false, reason: "directory_reduced", path: args.path, name: workflowName }, `\n  Workflow not imported: this directory is not trusted. Run /trust, then import the page again.\n`);
    return true;
  }
  const destination = `.omega/workflows/${workflowName}.workflow.json`;
  const destinationPath = path.join(workspaceRoot, destination);
  let existing = false;
  try {
    const stat = await lstat(destinationPath);
    existing = stat.isFile() || stat.isSymbolicLink();
  } catch (error) {
    if (!(error instanceof Error && /ENOENT/u.test(error.message))) throw error;
  }
  if (existing && !args.force) {
    writeReceipt({ ok: false, reason: "file_exists", path: args.path, destination }, `\n  Workflow not imported: ${destination} already exists. Use /import ${args.path} --force to replace it.\n`);
    return true;
  }
  if (input.io.confirm === undefined) {
    writeReceipt({ ok: false, reason: "confirmation_required", path: args.path, destination }, `\n  Workflow found as /${workflowName}. Run this import in an interactive chat to approve writing ${destination}.\n`);
    return true;
  }
  const approved = await input.io.confirm({
    command: `install /${workflowName} to ${destination}`,
    risk: "high",
    factor: "workflow_import",
    kind: "file_edit",
    detail: `Install the validated workflow from ${args.path} as /${workflowName}.`,
    grants: [],
    workspaceContained: true
  });
  if (!approved) {
    writeReceipt({ ok: false, reason: "declined", path: args.path, destination }, `\n  Workflow not imported: installation was declined.\n`);
    return true;
  }
  try {
    await writeImportedWorkflow(workspaceRoot, destination, `${JSON.stringify(loaded.workflow, null, 2)}\n`, args.force);
    writeReceipt({ ok: true, path: args.path, destination, command: `/${workflowName}` }, `\n  Imported /${workflowName} to ${destination}. Restart chat to load the saved workflow command.\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    writeReceipt({ ok: false, reason: "write_failed", path: args.path, destination, error: detail }, `\n  Workflow not imported: could not write ${destination} (${detail}).\n`);
  }
  return true;
}

export function createContextSlashCommands<Ctx extends ContextTurnContext>(
  input: ContextSlashCommandsInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/context",
      summary: "show current chat context snapshot",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseContextCommandArgs(line, input.json);
        if (!parsed.ok) {
          writeOut(input.io, formatContextArgumentError(parsed));
          return;
        }
        const snapshot = workflowContextSnapshot(input);
        if (parsed.mode === "next") {
          const map = await buildWorkspaceMap(input.sandbox, undefined, { waitForInventory: false });
          writeOut(input.io, formatContextNext(snapshot, parsed.json, map));
          return;
        }
        if (parsed.mode === "release") {
          writeOut(input.io, await handleReleaseContext(input, parsed.json));
          return;
        }
        if (parsed.mode === "all") {
          writeOut(input.io, formatContextAllSnapshot(snapshot, parsed.json, parsed.input));
          return;
        }
        writeOut(input.io, formatContextSnapshot(snapshot, parsed.json, await readContextMemoryBlocks(input, snapshot.projectId)));
      }
    },
    {
      name: "/copy-context",
      summary: "copy current chat context snapshot",
      acceptsArgs: true,
      source: "builtin",
      match: (line) => slashToken(line) === "/copy-context",
      run: async (line) => {
        const parsed = parseJsonOnlyContextArgs(line, input.json, "/copy-context");
        if (!parsed.ok) {
          writeOut(input.io, formatContextArgumentError(parsed));
          return;
        }
        const snapshot = workflowContextSnapshot(input);
        await handleCopyCommand({
          io: input.io,
          json: parsed.json,
          text: renderContextSnapshotText(snapshot),
          label: "current chat context",
          emptyReason: "no_context",
          target: "context",
          command: "/copy-context --json",
          sourceCommand: "/context --json",
          next: ["/handoff --json", "/readiness --json", "/release --json"],
          releasePackageSequence: COPY_CONTEXT_RELEASE_PACKAGE_SEQUENCE,
          messagingHandoff: buildMessagingHandoffPath(),
          ...(snapshot.workflow !== undefined ? { workflow: snapshot.workflow } : {}),
          includeFallbackTextInJson: true
        });
      }
    },
    {
      name: "/add",
      summary: "pin workspace file/dir into future turns \u2014 /add <path...>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseRequiredContextArgs(line, input.json, {
          detail: "missing path",
          valid: ["/add <path...>", "/add <path...> --json"],
          examples: ["/add src/index.ts", "/add docs --json"]
        });
        if (!parsed.ok) {
          writeOut(input.io, formatContextRequiredArgumentError(parsed));
          return;
        }
        const workflow = contextWorkflow(input);
        await handlePinCommand(
          parsed.args,
          "editable",
          input.pinnedContexts,
          input.sandbox,
          input.io,
          parsed.json,
          workflow !== undefined ? { workflow } : {}
        );
        await input.persistPinnedContexts?.();
      }
    },
    {
      name: "/mention",
      summary: "pin mentioned workspace file/dir as read-only context \u2014 /mention <path...>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseRequiredContextArgs(line, input.json, {
          detail: "missing path",
          valid: ["/mention <path...>", "/mention <path...> --json"],
          examples: ["/mention src/index.ts", "/mention docs --json"]
        });
        if (!parsed.ok) {
          writeOut(input.io, formatContextRequiredArgumentError(parsed));
          return;
        }
        const workflow = contextWorkflow(input);
        await handlePinCommand(
          normalizeMentionArgs(parsed.args),
          "read-only",
          input.pinnedContexts,
          input.sandbox,
          input.io,
          parsed.json,
          workflow !== undefined ? { workflow } : {}
        );
        await input.persistPinnedContexts?.();
      }
    },
    {
      name: "/read-only",
      aliases: ["/readonly"],
      summary: "pin file/dir as read-only context \u2014 /read-only <path...>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseRequiredContextArgs(line, input.json, {
          detail: "missing path",
          valid: ["/read-only <path...>", "/readonly <path...>", "/read-only <path...> --json"],
          examples: ["/read-only README.md", "/readonly docs --json"]
        });
        if (!parsed.ok) {
          writeOut(input.io, formatContextRequiredArgumentError(parsed));
          return;
        }
        const workflow = contextWorkflow(input);
        await handlePinCommand(
          parsed.args,
          "read-only",
          input.pinnedContexts,
          input.sandbox,
          input.io,
          parsed.json,
          workflow !== undefined ? { workflow } : {}
        );
        await input.persistPinnedContexts?.();
      }
    },
    {
      name: "/drop",
      summary: "remove pinned context \u2014 /drop <path|all>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseRequiredContextArgs(line, input.json, {
          detail: "missing target",
          valid: ["/drop <path|all>", "/drop <path|all> --json"],
          examples: ["/drop src/index.ts", "/drop all --json"]
        });
        if (!parsed.ok) {
          writeOut(input.io, formatContextRequiredArgumentError(parsed));
          return;
        }
        const workflow = contextWorkflow(input);
        writeOut(input.io, handleDropPinnedContext(
          parsed.args.join(" "),
          input.pinnedContexts,
          parsed.json,
          workflow !== undefined ? { workflow } : {}
        ));
        await input.persistPinnedContexts?.();
      }
    },
    {
      name: "/map",
      summary: "show workspace file + symbol map",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        await runMapCommand(input, line);
      }
    },
    {
      name: "/map-refresh",
      summary: "refresh and show workspace file + symbol map",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        await runMapCommand(input, line);
      }
    },
    {
      name: "/load",
      summary: "load a workspace file as the next prompt \u2014 /load <path>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line, ctx) => {
        await loadPromptIntoTurn(input, line, "/load", "load", ctx);
      }
    },
    {
      name: "/save",
      summary: "save latest assistant reply \u2014 /save <path> [--force]",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => {
        const parsed = parseRequiredContextArgs(line, input.json, {
          detail: "missing path",
          valid: ["/save <path>", "/save <path> --force", "/save <path> --json"],
          examples: ["/save notes/reply.md", "/save notes/reply.md --force", "/save answer.txt --json"]
        });
        if (!parsed.ok) {
          writeOut(input.io, formatContextRequiredArgumentError(parsed));
          return;
        }
        const workflow = contextWorkflow(input);
        let start = 0;
        let end = parsed.args.length;
        let force = false;
        let jsonFlag = parsed.json;
        while (start < end && (parsed.args[start] === "--force" || parsed.args[start] === "--json")) {
          if (parsed.args[start] === "--force") force = true;
          else jsonFlag = true;
          start += 1;
        }
        while (end > start && (parsed.args[end - 1] === "--force" || parsed.args[end - 1] === "--json")) {
          if (parsed.args[end - 1] === "--force") force = true;
          else jsonFlag = true;
          end -= 1;
        }
        const targetPath = parsed.args.slice(start, end).join(" ");
        await handleSaveLatestAssistant(
          targetPath,
          input.getLatestAssistantMessage(),
          input.sandbox,
          input.io,
          jsonFlag,
          {
            ...(workflow !== undefined ? { workflow } : {}),
            ...(force ? { force: true } : {}),
            ...(input.recordFileUndo !== undefined ? { recordUndo: input.recordFileUndo } : {})
          }
        );
      }
    },
    {
      name: "/import",
      summary: "import a workspace file, or inspect Claude/Codex/AGENTS import setup - /import <path|status|claude|codex|agents>",
      acceptsArgs: true,
      source: "builtin",
      run: async (line, ctx) => {
        const memoryMode = parseImportMemoryMode(line);
        if (memoryMode !== undefined) {
          await runAutoMemoryImport(input, memoryMode.platform, memoryMode.json);
          return;
        }
        const statusMode = parseImportStatusMode(line);
        if (statusMode !== undefined) {
          const receipt = await buildChatImportStatusReceipt(input.sandbox, statusMode.mode, statusMode.invokedAs, input.workspaceRoot, input.io.env);
          writeOut(input.io, formatChatImportStatusReceipt(receipt, input.json || statusMode.json));
          return;
        }
        const sharedPage = parseSharedPageImportArgs(line, input.json);
        if (sharedPage !== undefined && await importSharedWorkflow(input, sharedPage)) return;
        await loadPromptIntoTurn(input, line, "/import", "import", ctx);
      }
    }
  ];
}

function workflowContextSnapshot(input: ContextSlashCommandsInput): ChatContextSnapshot {
  const snapshot = input.getSnapshot();
  const workflow = contextWorkflow(input);
  return workflow !== undefined ? { ...snapshot, workflow } : snapshot;
}

function contextWorkflow(input: ContextSlashCommandsInput): ChatWorkflowCockpitSummary | undefined {
  return input.getLastWorkflowReceipt !== undefined
    ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
    : undefined;
}

async function buildChatImportStatusReceipt(
  sandbox: LocalSandbox,
  mode: ChatImportScanMode,
  invokedAs: string,
  workspaceRoot?: string,
  env?: NodeJS.ProcessEnv
): Promise<ChatImportStatusReceipt> {
  const root = await listKnownImportDirectory(sandbox, ".");
  const claude = await listKnownImportDirectory(sandbox, ".claude");
  const codex = await listKnownImportDirectory(sandbox, ".codex");
  const allRows: ChatImportStatusRow[] = [
    fileImportRow("agents-md", "agents", "AGENTS.md", root, "/import AGENTS.md"),
    fileImportRow("claude-md", "claude", "CLAUDE.md", root, "/import CLAUDE.md"),
    directoryImportRow("claude-dir", "claude", ".claude", claude),
    childFileImportRow("claude-settings", "claude", ".claude/settings.json", claude),
    directoryImportRow("codex-dir", "codex", ".codex", codex),
    childFileImportRow("codex-config", "codex", ".codex/config.toml", codex),
    childFileImportRow("codex-agents", "codex", ".codex/AGENTS.md", codex, "/import .codex/AGENTS.md")
  ];
  const rows = mode === "status" ? allRows : allRows.filter((row) => row.platform === mode);
  const autoMemory = workspaceRoot === undefined
    ? undefined
    : await inspectAutoMemorySources(workspaceRoot, env ?? process.env);
  return {
    protocol: "omega-chat-import-status/v0",
    command: "/import status --json",
    aliases: ["/import claude --json", "/import codex --json", "/import agents --json"],
    invokedAs,
    mode,
    summary: {
      scanned: rows.length,
      present: rows.filter((row) => row.status === "present").length,
      missing: rows.filter((row) => row.status === "missing").length,
      unreadable: rows.filter((row) => row.status === "unreadable").length,
      fileImportPreserved: true
    },
    rows,
    ...(autoMemory !== undefined && (mode === "status" || mode === "claude" || mode === "codex") ? { autoMemory } : {}),
    next: buildImportStatusNext(rows, autoMemory),
    safety: {
      commandOnly: true,
      modelTurn: false,
      readsKnownSetupMetadata: true,
      readsFileContents: false,
      readsSecrets: false,
      writes: false,
      runsShell: false,
      liveNetwork: false
    }
  };
}

function formatChatImportStatusReceipt(receipt: ChatImportStatusReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ importStatus: receipt })}\n`;
  }
  const rows = receipt.rows.map((row) => {
    const suffix = row.status === "present" && row.entries !== undefined
      ? ` (${row.entries} entr${row.entries === 1 ? "y" : "ies"})`
      : row.error !== undefined ? ` (${row.error})` : "";
    const command = row.importCommand !== undefined ? ` -> ${row.importCommand}` : "";
    return `      ${row.platform.padEnd(7)} ${row.status.padEnd(10)} ${row.path}${suffix}${command}`;
  });
  const autoMemoryRows = receipt.autoMemory === undefined ? [] : [
    "    auto-memory:",
    ...formatAutoMemoryStatusRow(receipt.autoMemory.claude),
    ...formatAutoMemoryStatusRow(receipt.autoMemory.codex)
  ];
  return [
    "",
    "  import status",
    `    mode        : ${receipt.mode}`,
    `    present     : ${receipt.summary.present}/${receipt.summary.scanned}; missing=${receipt.summary.missing}; unreadable=${receipt.summary.unreadable}`,
    "    sources     :",
    ...rows,
    ...autoMemoryRows,
    `    next        : ${receipt.next.join(" | ")}`,
    "    safety      : metadata-only | no file contents | do not supply credentials | no writes | no shell | no network | no model",
    "    note        : /import <path> still loads a workspace file as the next prompt",
    ""
  ].join("\n");
}

function parseImportMemoryMode(line: string): { readonly platform: AutoMemoryPlatform; readonly json: boolean } | undefined {
  const parsed = parseContextArgs(line);
  if (parsed.token !== "/import" || parsed.args.length !== 2 || parsed.args[1]?.toLowerCase() !== "memory") return undefined;
  const platform = parsed.args[0]?.toLowerCase();
  return platform === "claude" || platform === "codex" ? { platform, json: parsed.json } : undefined;
}

async function runAutoMemoryImport(
  input: ContextSlashCommandsInput,
  platform: AutoMemoryPlatform,
  json: boolean
): Promise<void> {
  const workspaceRoot = input.workspaceRoot;
  const workspaceId = input.projectId;
  if (workspaceRoot === undefined || workspaceId === undefined || input.memory === undefined) {
    writeOut(input.io, formatAutoMemoryUnavailable(platform, json || input.json));
    return;
  }
  const result = await importAutoMemory(platform, workspaceRoot, workspaceId, input.memory, input.io.env ?? process.env);
  writeOut(input.io, formatAutoMemoryImport(result, json || input.json));
}

function formatAutoMemoryImport(result: AutoMemoryImportResult, json: boolean): string {
  if (json) return `${JSON.stringify({ importMemory: result })}\n`;
  const skipped = result.skipped.length === 0
    ? "none"
    : result.skipped.map((item) => `${item.reason}=${item.sourceFile}#${item.entry}`).join(", ");
  return [
    "",
    `  imported ${result.imported}/${result.scannedEntries} ${result.platform} memory entr${result.scannedEntries === 1 ? "y" : "ies"}`,
    `    read back    : ${result.readBack}`,
    `    skipped     : ${result.skipped.length} (${skipped})`,
    "    status      : active learned conventions; inspect with /learned, undo one with /rollback <id>",
    "    safety      : local-only | write-gated | no secrets printed | no model | no network",
    ""
  ].join("\n");
}

function formatAutoMemoryUnavailable(platform: AutoMemoryPlatform, json: boolean): string {
  const result = { platform, imported: 0, skipped: 0, reason: "memory store is unavailable on this command surface", modelTurn: false };
  return json ? `${JSON.stringify({ importMemory: result })}\n` : `\n  Could not import ${platform} memory: ${result.reason}.\n\n`;
}

function formatAutoMemoryStatusRow(source: AutoMemoryStatus[AutoMemoryPlatform]): readonly string[] {
  const command = source.fileCount > 0 ? ` -> /import ${source.platform} memory` : "";
  return [`      ${source.platform.padEnd(7)} ${source.status.padEnd(10)} ${source.directory} (${source.fileCount} file${source.fileCount === 1 ? "" : "s"})${command}`];
}

function parseImportStatusMode(line: string): { readonly mode: ChatImportScanMode; readonly json: boolean; readonly invokedAs: string } | undefined {
  const parsed = parseContextArgs(line);
  if (parsed.token !== "/import" || parsed.args.length !== 1) {
    return undefined;
  }
  const mode = parsed.args[0]?.toLowerCase();
  if (mode === "status" || mode === "claude" || mode === "codex" || mode === "agents") {
    return { mode, json: parsed.json, invokedAs: parsed.input };
  }
  return undefined;
}

async function listKnownImportDirectory(
  sandbox: LocalSandbox,
  rel: string
): Promise<{ readonly ok: true; readonly entries: readonly string[] } | { readonly ok: false; readonly error: string }> {
  try {
    return { ok: true, entries: await sandbox.listFiles(rel) };
  } catch (error) {
    return { ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 120) };
  }
}

function fileImportRow(
  id: string,
  platform: ChatImportStatusRow["platform"],
  file: string,
  dir: Awaited<ReturnType<typeof listKnownImportDirectory>>,
  importCommand?: string
): ChatImportStatusRow {
  if (!dir.ok) {
    return { id, platform, path: file, kind: "file", status: "unreadable", error: dir.error };
  }
  const present = dir.entries.includes(file);
  return {
    id,
    platform,
    path: file,
    kind: "file",
    status: present ? "present" : "missing",
    ...(present && importCommand !== undefined ? { importCommand } : {})
  };
}

function childFileImportRow(
  id: string,
  platform: ChatImportStatusRow["platform"],
  file: string,
  dir: Awaited<ReturnType<typeof listKnownImportDirectory>>,
  importCommand?: string
): ChatImportStatusRow {
  const name = file.split("/").pop() ?? file;
  if (!dir.ok) {
    return { id, platform, path: file, kind: "file", status: "missing" };
  }
  const present = dir.entries.includes(name);
  return {
    id,
    platform,
    path: file,
    kind: "file",
    status: present ? "present" : "missing",
    ...(present && importCommand !== undefined ? { importCommand } : {})
  };
}

function directoryImportRow(
  id: string,
  platform: ChatImportStatusRow["platform"],
  dirPath: string,
  dir: Awaited<ReturnType<typeof listKnownImportDirectory>>
): ChatImportStatusRow {
  if (!dir.ok) {
    return { id, platform, path: dirPath, kind: "directory", status: "missing" };
  }
  return { id, platform, path: dirPath, kind: "directory", status: "present", entries: dir.entries.length };
}

function buildImportStatusNext(rows: readonly ChatImportStatusRow[], autoMemory?: AutoMemoryStatus): readonly string[] {
  const importCommands = rows
    .filter((row) => row.status === "present")
    .map((row) => row.importCommand)
    .filter((command): command is string => command !== undefined);
  return [...new Set([
    ...importCommands,
    ...((autoMemory?.claude.fileCount ?? 0) > 0 ? ["/import claude memory"] : []),
    ...((autoMemory?.codex.fileCount ?? 0) > 0 ? ["/import codex memory"] : []),
    "/import <path>",
    "/load <path>",
    "/context --json",
    "/map --json"
  ])];
}

function formatContextAllSnapshot(snapshot: ChatContextSnapshot, json: boolean, invokedAs: string): string {
  if (!json) {
    return formatContextSnapshot(snapshot, false);
  }
  return `${JSON.stringify({
    context: snapshot,
    contextAll: buildContextAllAliasReceipt(invokedAs)
  })}\n`;
}

function buildContextAllAliasReceipt(invokedAs: string): ChatContextAllAliasReceipt {
  return {
    protocol: "omega-chat-context-all-alias/v0",
    command: "/context all --json",
    invokedAs,
    sourceCommand: "/context --json",
    mode: "full-context-snapshot",
    includes: ["context"],
    execution: {
      modelTurn: false,
      pendingTurnQueued: false
    },
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      mutatesPinnedContext: false,
      modelTurn: false
    }
  };
}

function formatContextNext(snapshot: ChatContextSnapshot, json: boolean, map?: ChatWorkspaceMap): string {
  const receipt = buildContextNextReceipt(snapshot, map);
  if (json) {
    return `${JSON.stringify({ contextNext: receipt })}\n`;
  }
  const recommendationRows = receipt.recommendations.commands.length > 0
    ? receipt.recommendations.commands.slice(0, 5).map((item) => `      ${item.command.padEnd(24)} ${item.reason}`)
    : [`      ${receipt.recommendations.status.padEnd(24)} no concrete workspace-map recommendation`];
  const repairRows = receipt.repairLinks.length > 0
    ? receipt.repairLinks.slice(0, 6).map((link) => `      ${link.command.padEnd(24)} ${link.reason}`)
    : ["      none                     context pack is ready"];
  return [
    "",
    "  context next:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${receipt.status}${receipt.m1Blocker ? " · blocks context readiness check" : ""}`,
    ...(receipt.workflow !== undefined ? [`    last turn      ${formatWorkflowCockpitSummaryForUser(receipt.workflow)}`] : []),
    `    pinned         ${receipt.pinnedContexts} item(s)`,
    `    source refs    ${receipt.sourceRefs} ref(s), ${receipt.omittedItems} omitted item(s)`,
    `    next           ${receipt.nextCommand}`,
    `    bridge         ${receipt.bridge.protocol} · ${receipt.bridge.status} · ${receipt.bridge.commandPlans.length} plans`,
    "    recommendations:",
    ...recommendationRows,
    "    repair links:",
    ...repairRows,
    // OT-FIX-TUI-1-c: these lines leave out a maintainer command without OMEGA_MAINTAINER=1; --json keeps them.
    ...offeredCommandLine("    inspect        ", receipt.commandGroups.inspect, " -> "),
    ...offeredCommandLine("    add context    ", receipt.commandGroups.addContext, " -> "),
    ...offeredCommandLine("    prove readiness ", receipt.commandGroups.proveM1, " -> "),
    ...offeredCommandLine("    handoff        ", receipt.commandGroups.handoff, " -> "),
    ...offeredCommandLine("    release seq    ", [receipt.releasePackageSequence.command, `${receipt.releasePackageSequence.path} (${receipt.releasePackageSequence.protocol})`], " -> "),
    "    safety        writes=false secrets=false live=false model=false",
    ""
  ].join("\n");
}

function buildContextNextReceipt(snapshot: ChatContextSnapshot, map?: ChatWorkspaceMap): ChatContextNextReceipt {
  const recommendations = contextNextRecommendations(snapshot, map);
  const nextCommand = recommendations.commands[0]?.command ?? snapshot.contextPack.next;
  const commandGroups = {
    inspect: ["/context --json", "/map --json", "/map-refresh --json"],
    addContext: ["/context release --json", "/mention <path>", "/add <path>", "/read-only <path>", "/load <path>"],
    proveM1: ["/blockers --json", "/readiness --json", "/workflow context-diff --json"],
    handoff: [
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      ...CHAT_MANUAL_HANDOFF_COMMANDS
    ]
  } as const;
  return {
    protocol: "omega-chat-context-next/v0",
    command: "/context next --json",
    aliases: ["/context repair --json", "/context progress --json", "/context todo --json"],
    sourceCommand: "/context --json",
    status: snapshot.contextPack.status,
    m1Blocker: snapshot.contextPack.status !== "ready",
    pinnedContexts: snapshot.pinnedContexts.length,
    sourceRefs: snapshot.sourceRefs.length,
    omittedItems: snapshot.budget.omittedItems,
    nextCommand,
    repairLinks: snapshot.contextPack.repairLinks,
    recommendations,
    commandGroups,
    bridge: buildContextRemediationBridge(snapshot, recommendations, commandGroups, nextCommand),
    releasePackageSequence: COPY_CONTEXT_RELEASE_PACKAGE_SEQUENCE,
    ...(snapshot.workflow !== undefined ? { workflow: snapshot.workflow } : {}),
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

async function handleReleaseContext(input: ContextSlashCommandsInput, json: boolean): Promise<string> {
  const pinned = await pinContextPaths(OSS_RELEASE_CONTEXT_PATHS, "read-only", input.pinnedContexts, input.sandbox);
  if (pinned.added.length > 0) {
    await input.persistPinnedContexts?.();
  }
  const workflow = contextWorkflow(input);
  const receipt: ChatReleaseContextReceipt = {
    protocol: "omega-chat-release-context/v0",
    command: "/context release --json",
    aliases: ["/context m1 --json"],
    sourceCommand: "/context --json",
    paths: OSS_RELEASE_CONTEXT_PATHS,
    pinned,
    next: ["/context --json", "/map --json", "/handoff next --json", "/progress --json"],
    ...(workflow !== undefined ? { workflow } : {}),
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      mutatesPinnedContext: true,
      workspaceOnly: true
    }
  };
  if (json) {
    return `${JSON.stringify({ contextRelease: receipt })}\n`;
  }
  const added = receipt.pinned.added.length > 0
    ? receipt.pinned.added.map((pin) => `      ${pin.mode.padEnd(9)} ${pin.path}`)
    : ["      none"];
  const failed = receipt.pinned.failed.length > 0
    ? [
        "    failed:",
        ...receipt.pinned.failed.map((item) => `      ${item.path}: ${item.error}`)
      ]
    : [];
  return [
    "",
    "  release context:",
    `    receipt        ${receipt.protocol}`,
    `    pinned         ${receipt.pinned.added.length}/${receipt.paths.length} release file(s) · ${receipt.pinned.total} total`,
    ...(receipt.workflow !== undefined ? [`    last turn      ${formatWorkflowCockpitSummaryForUser(receipt.workflow)}`] : []),
    "    files:",
    ...added,
    ...failed,
    ...offeredCommandLine("    next           ", receipt.next, " -> "),
    "    safety        workspace-only · writes=false secrets=false live=false model=false",
    ""
  ].join("\n");
}

function buildContextRemediationBridge(
  snapshot: ChatContextSnapshot,
  recommendations: ChatContextNextReceipt["recommendations"],
  commandGroups: ChatContextNextReceipt["commandGroups"],
  nextCommand: string
): ChatContextRemediationBridge {
  const commands = dedupe([
    ...commandGroups.inspect,
    ...recommendations.commands.map((recommendation) => recommendation.command),
    ...snapshot.contextPack.repairLinks.map((link) => link.command),
    ...commandGroups.addContext,
    ...commandGroups.proveM1,
    ...commandGroups.handoff
  ]);
  const commandPlans = commands.map(contextRemediationCommandPlan);
  return {
    protocol: "omega-chat-context-remediation-bridge/v0",
    command: "/context next --json",
    sourceCommand: "/context --json",
    status: snapshot.contextPack.status,
    m1Blocker: snapshot.contextPack.status !== "ready",
    nextCommand,
    counts: {
      pinnedContexts: snapshot.pinnedContexts.length,
      sourceRefs: snapshot.sourceRefs.length,
      omittedItems: snapshot.budget.omittedItems,
      recommendations: recommendations.commands.length,
      repairLinks: snapshot.contextPack.repairLinks.length
    },
    commandQueue: {
      mode: "context-remediation",
      commands,
      inspectCommands: commandPlans
        .filter((plan) => plan.disposition === "safe-inspect")
        .map((plan) => plan.command),
      contextMutationCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-context-mutation")
        .map((plan) => plan.command),
      promptContextReferenceCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-prompt-context-reference")
        .map((plan) => plan.command),
      clipboardCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-clipboard")
        .map((plan) => plan.command),
      commandPolicy: buildChatRouteCommandPolicy(commands),
      topLevelCommandNotRun: true
    },
    commandPlans,
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      commandExecution: false,
      topLevelCommandNotRun: true,
      contextMutationExecuted: false,
      promptInjected: false,
      clipboardWritten: false
    }
  };
}

function contextRemediationCommandPlan(command: string, index: number): ChatContextRemediationCommandPlan {
  const position = index + 1;
  if (command.startsWith("@")) {
    return {
      position,
      command,
      disposition: "requires-prompt-context-reference",
      kind: "prompt-context-reference",
      reason: "adds a focused file or symbol reference to a future prompt",
      execution: "not-run"
    };
  }
  const token = slashToken(command);
  if (token === "/context" && /^\/context\s+(release|m1)(\s|$)/.test(command)) {
    return {
      position,
      command,
      disposition: "requires-context-mutation",
      kind: "chat-stateful",
      reason: "pins the public release context only when the operator runs it",
      execution: "not-run"
    };
  }
  if (token === "/add" || token === "/read-only" || token === "/readonly" || token === "/mention" || token === "/drop") {
    return {
      position,
      command,
      disposition: "requires-context-mutation",
      kind: "chat-stateful",
      reason: "mutates pinned chat context only when the operator runs it",
      execution: "not-run"
    };
  }
  if (token === "/load" || token === "/import") {
    return {
      position,
      command,
      disposition: "requires-prompt-context-reference",
      kind: "prompt-context-reference",
      reason: "loads workspace content into a future prompt only when the operator runs it",
      execution: "not-run"
    };
  }
  if (token === "/copy-context") {
    return {
      position,
      command,
      disposition: "requires-clipboard",
      kind: "clipboard-side-effect",
      reason: "writes a bounded context handoff to the clipboard or fallback output only when run",
      execution: "not-run"
    };
  }
  if (token === "/compact") {
    return {
      position,
      command,
      disposition: "requires-model-workflow",
      kind: "model-workflow",
      reason: "may summarize transcript context only when the operator runs it",
      execution: "not-run"
    };
  }
  return {
    position,
    command,
    disposition: "safe-inspect",
    kind: "chat-command-only",
    reason: "structured context or release inspection receipt",
    execution: "not-run"
  };
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function normalizeMentionArgs(args: readonly string[]): readonly string[] {
  return args
    .map((arg) => arg.startsWith("@") ? arg.slice(1) : arg)
    .filter((arg) => arg.length > 0);
}

function contextNextRecommendations(
  snapshot: ChatContextSnapshot,
  map?: ChatWorkspaceMap
): ChatContextNextReceipt["recommendations"] {
  if (snapshot.pinnedContexts.length > 0) {
    return { status: "not-needed", sourceCommand: "/map --json", commands: [] };
  }
  if (map === undefined) {
    return { status: "empty-workspace", sourceCommand: "/map --json", commands: [] };
  }
  const rankedPaths = rankContextCandidatePaths(map);
  const commands: ChatContextNextRecommendation[] = [];
  const primary = rankedPaths[0];
  if (primary !== undefined) {
    commands.push({
      id: "context:recommend:add-primary",
      command: `/add ${primary}`,
      reason: "pin this likely task file or directory before the next model turn",
      source: "workspace-map",
      path: primary
    });
  }
  const reference = rankedPaths.find((candidate) => candidate !== primary && isReferenceContextPath(candidate));
  if (reference !== undefined) {
    commands.push({
      id: "context:recommend:read-only-reference",
      command: `/read-only ${reference}`,
      reason: "pin stable project reference context without making it an edit target",
      source: "workspace-map",
      path: reference
    });
  }
  const symbol = map.symbols.find((candidate) => isSafeContextCandidatePath(candidate.path));
  if (symbol !== undefined) {
    commands.push({
      id: "context:recommend:symbol-range",
      command: `@${symbol.path}:${symbol.line}-${symbol.line + 40}`,
      reason: "mention a focused symbol range when a whole file is too broad",
      source: "workspace-map",
      path: symbol.path
    });
  }
  return {
    status: commands.length > 0 ? "available" : "empty-workspace",
    sourceCommand: "/map --json",
    commands
  };
}

function rankContextCandidatePaths(map: ChatWorkspaceMap): readonly string[] {
  const symbolRanks = new Map<string, number>();
  map.symbols.forEach((symbol, index) => {
    if (!symbolRanks.has(symbol.path)) {
      symbolRanks.set(symbol.path, index);
    }
  });
  return Array.from(new Set([
    ...map.symbols.map((symbol) => symbol.path),
    ...map.entries
  ]))
    .filter(isSafeContextCandidatePath)
    .sort((left, right) => contextCandidateScore(left, symbolRanks) - contextCandidateScore(right, symbolRanks) || left.localeCompare(right));
}

function contextCandidateScore(candidate: string, symbolRanks: ReadonlyMap<string, number>): number {
  const symbolRank = symbolRanks.get(candidate);
  if (symbolRank !== undefined) return symbolRank;
  const basename = candidate.split("/").at(-1)?.toLowerCase() ?? candidate.toLowerCase();
  if (basename === "agents.md") return 10;
  if (basename === "readme.md") return 12;
  if (basename === "package.json") return 14;
  if (candidate.startsWith("src/")) return 20;
  if (/\.(tsx?|jsx?|mts|cts|py|go|rs)$/.test(candidate)) return 30;
  if (isReferenceContextPath(candidate)) return 40;
  return 80;
}

function isReferenceContextPath(candidate: string): boolean {
  const basename = candidate.split("/").at(-1)?.toLowerCase() ?? candidate.toLowerCase();
  return basename === "agents.md" ||
    basename === "readme.md" ||
    basename === "package.json" ||
    candidate.startsWith("docs/") ||
    /\.md$/i.test(candidate);
}

function isSafeContextCandidatePath(candidate: string): boolean {
  return isWorkspaceMapAutoContextPath(candidate, { rejectWhitespace: true });
}

async function runMapCommand(input: ContextSlashCommandsInput, line: string): Promise<void> {
  const parsed = parseMapContextArgs(line, input.json, slashToken(line) || "/map");
  if (!parsed.ok) {
    writeOut(input.io, formatContextArgumentError(parsed));
    return;
  }
  const map = await buildWorkspaceMap(input.sandbox, parsed.query, {
    waitForInventory: false,
    refresh: slashToken(line).toLowerCase() === "/map-refresh"
  });
  writeOut(input.io, formatWorkspaceMap(map, parsed.json, contextWorkflow(input)));
}

async function loadPromptIntoTurn<Ctx extends ContextTurnContext>(
  input: ContextSlashCommandsInput,
  line: string,
  command: "/load" | "/import",
  receiptKey: "load" | "import",
  ctx: Ctx
): Promise<void> {
  const parsed = parseRequiredContextArgs(line, input.json, {
    detail: "missing path",
    valid: [`${command} <path>`, `${command} <path> --json`],
    examples: [`${command} prompt.txt`, `${command} docs/task.md --json`]
  });
  if (!parsed.ok) {
    writeOut(input.io, formatContextRequiredArgumentError(parsed));
    return;
  }
  const rel = parsed.args.join(" ");
  const workflow = contextWorkflow(input);
  const loaded = await loadPromptFromFile(rel, input.sandbox);
  if (!loaded.ok) {
    const payload = {
      ok: false,
      path: rel,
      error: loaded.error,
      ...(loaded.reason !== undefined ? { reason: loaded.reason } : {}),
      ...(loaded.chars !== undefined ? { chars: loaded.chars } : {}),
      ...(loaded.lines !== undefined ? { lines: loaded.lines } : {}),
      ...(loaded.limits !== undefined ? { limits: loaded.limits } : {}),
      ...(workflow !== undefined ? { workflow } : {})
    };
    writeOut(input.io, parsed.json
      ? `${JSON.stringify({ [receiptKey]: payload })}\n`
      : `\n  \u26a0 ${loaded.error}${workflow !== undefined ? `\n  Workflow: ${formatWorkflowCockpitSummary(workflow)}` : ""}\n`);
    return;
  }
  ctx.pendingTurnInput = loaded.prompt;
  const preview = input.previewInputCost !== undefined
    ? await input.previewInputCost(`${command} ${rel}`)
    : undefined;
  const payload = {
    ok: true,
    path: rel,
    chars: loaded.chars,
    lines: loaded.lines,
    target: "next_prompt",
    pendingTurnQueued: true,
    modelTurn: false,
    ...(preview !== undefined ? { preview } : {}),
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (preview !== undefined || workflow !== undefined) {
    writeOut(input.io, parsed.json
      ? `${JSON.stringify({ [receiptKey]: payload })}\n`
      : [
          "",
          `  Loaded ${rel} into the next prompt (${loaded.chars} chars, ${loaded.lines} lines).`,
          ...(preview !== undefined ? [`  Estimate: ~${preview.tokens.toLocaleString("en-US")} tokens${preview.costUsd !== undefined ? ` · ~$${preview.costUsd.toFixed(4)} input` : " · cost unavailable"}.`] : []),
          ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
          ""
        ].join("\n"));
  }
}

function parseRequiredContextArgs(
  line: string,
  globalJson: boolean,
  spec: { readonly detail: string; readonly valid: readonly string[]; readonly examples: readonly string[] }
): RequiredContextArgs {
  const parsed = parseContextArgs(line);
  const json = globalJson || parsed.json;
  if (parsed.args.length > 0) {
    return { ok: true, json, args: parsed.args };
  }
  return {
    ok: false,
    token: parsed.token,
    input: parsed.input,
    args: parsed.rawArgs,
    json,
    detail: spec.detail,
    valid: spec.valid,
    examples: spec.examples
  };
}

function parseJsonOnlyContextArgs(line: string, globalJson: boolean, fallbackToken: string): JsonOnlyContextArgs {
  const parsed = parseContextArgs(line);
  const json = globalJson || parsed.json;
  if (parsed.args.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    token: parsed.token || fallbackToken,
    input: parsed.input,
    args: parsed.args.join(" "),
    json
  };
}

function parseContextCommandArgs(line: string, globalJson: boolean): ContextCommandArgs {
  const parsed = parseContextArgs(line);
  const json = globalJson || parsed.json;
  const token = parsed.token || "/context";
  if (parsed.args.length === 0) {
    return { ok: true, json, mode: "snapshot", input: parsed.input };
  }
  if (parsed.args.length === 1 && parsed.args[0] === "all") {
    return { ok: true, json, mode: "all", input: parsed.input };
  }
  if (parsed.args.length === 1 && ["next", "repair", "progress", "todo"].includes(parsed.args[0] ?? "")) {
    return { ok: true, json, mode: "next", input: parsed.input };
  }
  if (parsed.args.length === 1 && ["release", "m1"].includes(parsed.args[0] ?? "")) {
    return { ok: true, json, mode: "release", input: parsed.input };
  }
  return {
    ok: false,
    token,
    input: parsed.input,
    args: parsed.args.join(" "),
    json
  };
}

function parseMapContextArgs(line: string, globalJson: boolean, fallbackToken: string): MapContextArgs {
  const parsed = parseContextArgs(line);
  const json = globalJson || parsed.json;
  const token = parsed.token || fallbackToken;
  if (parsed.args.length === 0) {
    return { ok: true, json };
  }
  const usage = `${token} [--json] [--query <path-or-symbol>|<path-or-symbol>]`;
  const [first, ...rest] = parsed.args;
  if (first === "--query") {
    const query = rest.join(" ").trim();
    if (query.length === 0) {
      return { ok: false, token, input: parsed.input, args: parsed.args.join(" "), json, usage };
    }
    return { ok: true, json, query };
  }
  if (first?.startsWith("-")) {
    return { ok: false, token, input: parsed.input, args: parsed.args.join(" "), json, usage };
  }
  return { ok: true, json, query: parsed.args.join(" ") };
}

function parseContextArgs(line: string): ParsedContextArgs {
  const input = line.trim();
  const token = slashToken(input);
  const rawArgs = argsAfterToken(input);
  const parsed = stripBoundaryJsonControls(rawArgs);
  return {
    token,
    input,
    rawArgs: rawArgs.join(" "),
    args: parsed.args,
    json: parsed.json
  };
}

function stripBoundaryJsonControls(args: readonly string[]): { readonly args: readonly string[]; readonly json: boolean } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    start += 1;
    json = true;
  }
  while (end > start && args[end - 1] === "--json") {
    end -= 1;
    json = true;
  }
  return { args: args.slice(start, end), json };
}

function formatContextArgumentError(error: Extract<JsonOnlyContextArgs, { readonly ok: false }> | Extract<MapContextArgs, { readonly ok: false }>): string {
  const helpToken = error.token.slice(1);
  if (error.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: error.input,
        token: error.token,
        reason: "invalid-arguments",
        args: error.args,
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${"usage" in error ? `${error.token} expected ${error.usage}.` : `${error.token} accepts only --json.`}`,
    `  Extra arguments: ${error.args}`,
    `  Try: ${"usage" in error ? error.usage : `${error.token} --json`}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

function formatContextRequiredArgumentError(error: Extract<RequiredContextArgs, { readonly ok: false }>): string {
  const helpToken = error.token.slice(1);
  if (error.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: error.input,
        token: error.token,
        reason: "missing-arguments",
        ...(error.args.length > 0 ? { args: error.args } : {}),
        detail: error.detail,
        valid: error.valid,
        examples: error.examples,
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${error.token} ${error.detail}.`,
    error.args.length > 0 ? `  Arguments: ${error.args}` : "  Arguments: none",
    `  Valid: ${error.valid.join(" | ")}`,
    `  Try: ${error.examples.join(" | ")}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

function argsAfterToken(line: string): string[] {
  const token = slashToken(line);
  return token.length > 0
    ? line.trim().slice(token.length).trim().split(/\s+/).filter(Boolean)
    : [];
}

async function readContextMemoryBlocks(
  input: ContextSlashCommandsInput,
  projectId: string
): Promise<ChatContextMemoryBlocks | undefined> {
  if (input.listMemoryBlocks === undefined) {
    return undefined;
  }
  try {
    const send = input.getMemoryBlockSend?.();
    return { projectId, blocks: await input.listMemoryBlocks(), ...(send !== undefined ? { send } : {}) };
  } catch (error) {
    return { projectId, blocks: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}
import type { ChatMemoryBlockSendSetting } from "./memory-block-send.js";
