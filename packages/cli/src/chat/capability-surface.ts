import type { JsonObject, McpClient, ToolDefinition } from "@omega/core";
import { parseSkillsCommand, SKILLS_LIFECYCLE_SUBCOMMANDS, renderSkillsList, runSkillsCommand } from "./skills-surface.js";
import { loadSkillPacks } from "./skills-registry.js";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { SentinelStatus } from "../chat-sentinel.js";
import type { ChatConfig, ChatMcpServerConfig } from "./config.js";
import { addMcpServer, setMcpServerEnabled } from "../mcp-command.js";
import { inspectWorkspaceLifecycleHooks, latestLifecycleHookAudit } from "./lifecycle-hooks.js";
import { parseMcpAddArgs } from "./mcp-add.js";
import { discoverSkillFileInventory, type ChatSkillFileInventory } from "./file-backed-inventory.js";
import { mcpBridgeToolOutages, mcpServerToolPrefix, type ChatMcpBridgeDiagnostic } from "./mcp-bridge.js";
import type { McpSmartRoutingPlan } from "./mcp-tool-selection.js";
import { offeredChatCommands } from "./command-retirement.js";
import { mcpServerAuthState, mcpAuthStateTag, type McpAuthStateResult } from "./mcp-auth-state.js";
import { connectorByConfiguredName } from "./connectors.js";
import { mcpSecretNames } from "./mcp-secrets.js";
import type { ChatKeymapMode } from "./operator-state.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  formatAutonomyStatus,
  formatCapabilityInventory,
  formatHooksStatus,
  formatIdeStatus,
  formatIntegrationStatus,
  buildMcpInventory,
  formatMcpInventory,
  formatMcpToolOutage,
  formatMcpReviewSurface,
  formatSkillsStatus,
  formatToolsInventory,
  type ChatMcpLiveReview,
  type ChatMcpLivePromptGetRow,
  type ChatMcpLivePromptMessageRow,
  type ChatMcpLivePromptRow,
  type ChatMcpLiveResourceContentRow,
  type ChatMcpLiveResourceRow,
  type ChatMcpLiveResourceTemplateRow,
  type ChatMcpLiveAction,
  type ChatMcpLiveServerReview,
  type ChatToolInventoryFilter,
  type ChatSubAgentStatusDescriptor
} from "./status-formatters.js";
import { maskForDisplay } from "../environment-variable-name.js";
import { acceptMcpSurface } from "./mcp-surface.js";
import { chatOutputColumns } from "./terminal-io.js";
import { chatStyle, resolveChatColor, sectionRule, type ChatStyle } from "./theme.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

/** Color + content-width for a themed inventory render, derived from the live io (TTY/NO_COLOR aware). */
function themeOpts(io: ChatCommandIo): { color: boolean; width?: number } {
  const cols = chatOutputColumns(io);
  return { color: resolveChatColor(io), ...(cols !== undefined ? { width: cols - 4 } : {}) };
}

const MCP_LIST_BRIDGE_PROTOCOL = "omega-chat-mcp-list-bridge/v0";
const MCP_CONTROL_PROTOCOL = "omega-chat-mcp-control/v0";
const MCP_RELEASE_LINK_PROTOCOL = "omega-chat-mcp-release-link/v0";
const PROMPT_REGISTRY_BRIDGE_PROTOCOL = "omega-chat-prompt-registry-bridge/v0";

export interface ChatCapabilitySlashCommands<Ctx> {
  readonly early: readonly ChatSlashCommand<Ctx>[];
  readonly mcp: readonly ChatSlashCommand<Ctx>[];
  readonly skills: ChatSlashCommand<Ctx>;
  readonly integrations: readonly ChatSlashCommand<Ctx>[];
}

export interface ChatCapabilitySlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly tools: readonly ToolDefinition[];
  readonly mcpToolNames: ReadonlySet<string>;
  readonly mcpNotes: readonly string[];
  readonly mcpDiagnostics?: readonly ChatMcpBridgeDiagnostic[];
  readonly createMcpClient?: (server: ChatMcpServerConfig) => McpClient;
  /** Wall-clock bound on one server's `/resources --live` or `/prompts --live` probe; default 30 s. */
  readonly mcpLiveProbeTimeoutMs?: number;
  readonly subagents: readonly ChatSubAgentStatusDescriptor[];
  readonly learningEnabled: boolean;
  readonly rsiEnabled: boolean;
  readonly forgeEnabled: boolean;
  readonly flagshipOrgans: boolean;
  readonly preactionDeny: boolean;
  readonly sandboxDeniedCommands: readonly string[];
  readonly sandboxForbiddenPaths: readonly string[];
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly getSentinel: () => SentinelStatus;
  readonly whyAvailable: () => boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly getHookState: () => {
    readonly approvals: readonly string[];
    readonly extraReadDirs: readonly string[];
    readonly statusline: boolean;
  };
  readonly getIdeState: () => {
    readonly keymap: ChatKeymapMode;
    readonly vimMode: boolean;
  };
  readonly buildSkillInventory?: () => ChatSkillFileInventory; /** SW-TOOLS-11: the learned skills and runbooks the session loaded, listed after the signed packs. */ readonly learnedSkillRows?: () => readonly string[];
  /**
   * f0000 — the configured MCP servers as they are NOW. `config` is the startup snapshot, but
   * `/mcp add|enable|disable` write the user config mid-session, so an inventory read from it said
   * "mcp servers · 0 … none configured" right after a successful add. The live TUI wires a fresh
   * config read; absent, the startup snapshot is used (line mode, tests).
   */
  readonly getMcpServers?: () => readonly ChatMcpServerConfig[];
  /**
   * f0000 — the per-server bridge outcomes as they are NOW. `mcpDiagnostics` holds the startup
   * outcomes only, so a server whose `/mcp reconnect` just failed still read "configured". Absent,
   * `mcpDiagnostics` is used (line mode, tests).
   */
  readonly getMcpDiagnostics?: () => readonly ChatMcpBridgeDiagnostic[];
  /** Omega MCP v3.1 smart tool routing plan reader (progressive deferLoading + token savings). */
  readonly getMcpSmartRouting?: () => McpSmartRoutingPlan | undefined;
}

/** The configured MCP servers to DISPLAY: the live reader when wired, else the startup snapshot. */
function configuredMcpServers(input: ChatCapabilitySlashCommandInput): readonly ChatMcpServerConfig[] {
  return input.getMcpServers?.() ?? input.config.mcpServers ?? [];
}

/** The per-server bridge outcomes to DISPLAY, as an optional field: the live reader when wired. */
function mcpDiagnosticsField(
  input: ChatCapabilitySlashCommandInput
): { readonly mcpDiagnostics?: readonly ChatMcpBridgeDiagnostic[] } {
  const diagnostics = input.getMcpDiagnostics?.() ?? input.mcpDiagnostics;
  return diagnostics !== undefined ? { mcpDiagnostics: diagnostics } : {};
}

function liveMcpOutages(input: ChatCapabilitySlashCommandInput, diagnostics: readonly ChatMcpBridgeDiagnostic[] = []) {
  const disabled = new Set(configuredMcpServers(input).filter(({ enabled }) => enabled === false).map(({ name }) => name));
  return mcpBridgeToolOutages(diagnostics.filter(({ name }) => !disabled.has(name)));
}

type McpLiveClient = McpClient & {
  readonly listResources?: () => Promise<readonly McpLiveResource[]>;
  readonly listResourceTemplates?: () => Promise<readonly McpLiveResourceTemplate[]>;
  readonly readResource?: (uri: string) => Promise<McpLiveReadResourceResult>;
  readonly listPrompts?: () => Promise<readonly McpLivePrompt[]>;
  readonly getPrompt?: (name: string, args?: JsonObject) => Promise<McpLiveGetPromptResult>;
};

interface McpLiveResource {
  readonly uri: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
}

interface McpLiveResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

interface McpLiveReadResourceResult {
  readonly contents: readonly McpLiveResourceContent[];
}

interface McpLiveResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}

interface McpLivePromptArgument {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly required?: boolean;
}

interface McpLivePrompt {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly arguments?: readonly McpLivePromptArgument[];
}

interface McpLiveGetPromptResult {
  readonly description?: string;
  readonly messages: readonly McpLivePromptMessage[];
}

interface McpLivePromptMessage {
  readonly role: string;
  readonly content: JsonObject;
}

export function createCapabilitySlashCommands<Ctx>(
  input: ChatCapabilitySlashCommandInput
): ChatCapabilitySlashCommands<Ctx> {
  const mcpReviewCommand = (
    name: "/resources" | "/prompts",
    kind: "resources" | "prompts",
    summary: string
  ): ChatSlashCommand<Ctx> => ({
    name,
    summary,
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      if (kind === "prompts" && isPromptRegistryRoute(line)) {
        const parsed = parsePromptRegistryArgs(line, input.json);
        if (!parsed.ok) {
          writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
          return;
        }
        writeOut(input.io, formatPromptRegistryGuidance(input, parsed.json, parsed.action));
        return;
      }
      const parsed = parseMcpReviewArgs(line, input.json, name, kind);
      if (!parsed.ok) {
        writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
        return;
      }
      if (parsed.action.type !== "list" && !parsed.live) {
        writeOut(input.io, formatCapabilityArgumentError(name, line.trim().split(/\s+/).slice(1).join(" "), parsed.json));
        return;
      }
      const live = parsed.live
        ? await buildMcpLiveReview(input, kind, liveCommandFor(name, parsed.action, parsed.json), parsed.action)
        : undefined;
      writeOut(input.io, formatMcpReviewSurface({
        json: parsed.json,
        kind,
        workspaceRoot: input.workspaceRoot,
        tools: input.tools,
        mcpToolNames: input.mcpToolNames,
        mcpServers: configuredMcpServers(input),
        mcpNotes: input.mcpNotes,
        ...mcpDiagnosticsField(input),
        ...(live !== undefined ? { live } : {}),
        ...themeOpts(input.io)
      }));
    }
  });

  return {
    early: [
      {
        name: "/tools",
        summary: "what I can do — governed tools + risk (built-in + MCP)",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          const parsed = parseToolsInventoryArgs(line, input.json);
          if (!parsed.ok) {
            writeOut(input.io, formatToolsArgumentError(line, parsed.reason, parsed.json));
            return;
          }
          writeOut(input.io, formatToolsInventory(input.tools, input.mcpToolNames, parsed.json, parsed.filter, {
            color: resolveChatColor(input.io),
            mcpOutages: liveMcpOutages(input, mcpDiagnosticsField(input).mcpDiagnostics),
            ...(input.getLastWorkflowReceipt !== undefined ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) } : {}),
            ...(chatOutputColumns(input.io) !== undefined ? { width: chatOutputColumns(input.io)! - 4 } : {})
          }));
        }
      },
      {
        name: "/capabilities",
        aliases: ["/capability"],
        summary: "one governed inventory for tools, MCP, apps, plugins, and skills",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          const parsed = parseJsonOnlyCapabilityArgs(line, input.json, "/capabilities");
          if (!parsed.ok) {
            writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
            return;
          }
          writeOut(input.io, formatCapabilityInventory({
            json: parsed.json,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
            tools: input.tools,
            mcpToolNames: input.mcpToolNames,
            mcpServers: configuredMcpServers(input),
            mcpNotes: input.mcpNotes,
            ...mcpDiagnosticsField(input),
            learningEnabled: input.learningEnabled,
            rsiEnabled: input.rsiEnabled,
            forgeEnabled: input.forgeEnabled,
            flagshipOrgans: input.flagshipOrgans,
            subagents: input.subagents,
            preactionDeny: input.preactionDeny,
            whyAvailable: input.whyAvailable(),
            ...(input.getLastWorkflowReceipt !== undefined ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) } : {}),
            ...themeOpts(input.io)
          }));
        }
      },
      {
        name: "/autonomy",
        summary: "autonomous organs + safety rails currently wired into this chat",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          const parsed = parseJsonOnlyCapabilityArgs(line, input.json, "/autonomy");
          if (!parsed.ok) {
            writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
            return;
          }
          writeOut(input.io, formatAutonomyStatus({
            json: parsed.json,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
            model: input.getModel(),
            providerId: input.getProviderId(),
            toolCount: input.tools.length,
            mcpToolCount: input.mcpToolNames.size,
            learningEnabled: input.learningEnabled,
            rsiEnabled: input.rsiEnabled,
            flagshipOrgans: input.flagshipOrgans,
            forgeEnabled: input.forgeEnabled,
            preactionDeny: input.preactionDeny,
            sandboxDeniedCommands: input.sandboxDeniedCommands,
            sandboxForbiddenPaths: input.sandboxForbiddenPaths,
            sentinel: input.getSentinel(),
            ...(input.getLastWorkflowReceipt !== undefined ? { workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) } : {})
          }));
        }
      }
    ],
    mcp: [
      {
        name: "/mcp",
        summary: "MCP servers + their bridged tools (manage with: omega mcp)",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          // `/mcp add …` is a real user-scope config write in line mode. The TUI still handles its
          // probe-and-bridge flow, while this path uses the shared config writer and reports the result.
          const parts = line.trim().split(/\s+/);
          if (parts[1]?.toLowerCase() === "add") {
            const parsed = parseMcpAddArgs(parts.slice(2));
            if (!parsed.ok) {
              writeOut(input.io, input.json
                ? `${JSON.stringify({ protocol: "omega-chat-mcp-add/v1", status: "invalid", error: parsed.error })}\n`
                : `Could not add MCP server: ${parsed.error}\n`);
              return;
            }
            try {
              addMcpServer(parsed.entry, "user", { cwd: input.workspaceRoot, env: input.io.env ?? process.env });
              const receipt = {
                protocol: "omega-chat-mcp-add/v1",
                status: "added",
                server: parsed.entry.name,
                scope: "user",
                trusted: false,
                toolsLoad: "next-start"
              };
              writeOut(input.io, input.json
                ? `${JSON.stringify(receipt)}\n`
                : `Added MCP server '${parsed.entry.name}' (user scope, gated). Run 'omega chat' to use its tools.\n`);
            } catch (error) {
              writeOut(input.io, input.json
                ? `${JSON.stringify({ protocol: "omega-chat-mcp-add/v1", status: "error", error: error instanceof Error ? error.message : String(error) })}\n`
                : `Could not add MCP server: ${error instanceof Error ? error.message : String(error)}\n`);
            }
            return;
          }
          if (parts[1]?.toLowerCase() === "trust") {
            const words = parts.slice(2).filter((word) => word !== "--json");
            const result = words.length === 1 && (words[0] === "--reset" || !words[0]!.startsWith("--"))
              ? acceptMcpSurface(words[0]!, input.io.env ?? process.env)
              : { ok: false, accepted: 0, note: "usage: /mcp trust <name>|--reset" };
            writeOut(input.io, input.json || parts.includes("--json")
              ? `${JSON.stringify({ protocol: "omega-chat-mcp-trust/v1", ...result, note: maskForDisplay(result.note) })}\n`
              : `/mcp trust: ${maskForDisplay(result.note)}\n`);
            return;
          }
          const parsed = parseMcpInventoryArgs(line, input.json);
          if (!parsed.ok) {
            writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
            return;
          }
          writeOut(input.io, formatMcpInventoryAction(input, parsed.json, parsed.action));
        }
      },
      mcpReviewCommand("/resources", "resources", "reviewable MCP resource posture without probing servers"),
      mcpReviewCommand("/prompts", "prompts", "reviewable MCP prompt-template posture without probing servers")
    ],
    skills: {
      name: "/skills",
      summary: "learning, skills, and capability-growth surfaces",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => {
        // `/skills sign|add|activate|deactivate|remove|rollback|verify` is the signed-pack lifecycle;
        // bare `/skills` (and `--json`) stays the learning / capability-growth status.
        if (SKILLS_LIFECYCLE_SUBCOMMANDS.has(parseSkillsCommand(line).sub)) {
          runSkillsCommand({
            line,
            workspaceRoot: input.workspaceRoot,
            sessionId: "chat",
            json: input.json,
            env: input.io.env ?? process.env,
            io: { write: (text) => writeOut(input.io, text) }
          });
          return;
        }
        const parsed = parseJsonOnlyCapabilityArgs(line, input.json, "/skills");
        if (!parsed.ok) {
          writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
          return;
        }
        writeOut(input.io, formatSkillsStatus({
          json: parsed.json,
          learningEnabled: input.learningEnabled,
          rsiEnabled: input.rsiEnabled,
          forgeEnabled: input.forgeEnabled,
          flagshipOrgans: input.flagshipOrgans,
          subagents: input.subagents,
          toolSearchEnabled: input.tools.some((tool) => tool.name === "tool_search"),
          whyAvailable: input.whyAvailable(),
          inventory: input.buildSkillInventory?.() ?? discoverSkillFileInventory(input.workspaceRoot),
          ...themeOpts(input.io)
        }));
        if (!parsed.json) {
          // The signed packs installed with `/skills add` belong to the same list the operator reads here.
          writeOut(input.io, `\n${renderSkillsList(loadSkillPacks(input.workspaceRoot, input.io.env ?? process.env))}\n`); const learned = input.learnedSkillRows?.() ?? []; if (learned.length > 0) writeOut(input.io, `\n${learned.join("\n")}\n`);
        }
      }
    },
    integrations: [
      {
        name: "/apps",
        summary: "show app/integration surfaces visible to this chat",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          const parsed = parseJsonOnlyCapabilityArgs(line, input.json, "/apps");
          if (!parsed.ok) {
            writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
            return;
          }
          writeOut(input.io, formatIntegrationStatus("apps", {
            json: parsed.json,
            workspaceRoot: input.workspaceRoot,
            mcpServerCount: configuredMcpServers(input).length,
            mcpToolCount: input.mcpToolNames.size,
            notes: ["terminal chat", "workspace sandbox", "MCP-bridged tools"],
            ...themeOpts(input.io)
          }));
        }
      },
      {
        name: "/plugins",
        summary: "show plugin/tool extension surfaces",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          const parsed = parseJsonOnlyCapabilityArgs(line, input.json, "/plugins");
          if (!parsed.ok) {
            writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
            return;
          }
          writeOut(input.io, formatIntegrationStatus("plugins", {
            json: parsed.json,
            workspaceRoot: input.workspaceRoot,
            mcpServerCount: configuredMcpServers(input).length,
            mcpToolCount: input.mcpToolNames.size,
            // REVIEW-20 — this note renders on both surfaces; the live re-bridge exists only in the TUI.
            notes: ["built-in governed tools", "project slash-command manifests", "MCP tools load live via /mcp reconnect <name> (interactive TUI) or at the next start"],
            ...themeOpts(input.io)
          }));
        }
      },
      {
        name: "/hooks",
        summary: "show active safety/runtime hooks",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          const parsed = parseJsonOnlyCapabilityArgs(line, input.json, "/hooks");
          if (!parsed.ok) {
            writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
            return;
          }
          const hookState = input.getHookState();
          const inspected = inspectWorkspaceLifecycleHooks({
            workspaceRoot: input.workspaceRoot,
            env: input.io.env ?? process.env
          });
          const hooks = [...(inspected.hooksByEvent?.entries() ?? [])].flatMap(([event, entries]) => entries.map((hook, index) => ({
            event,
            name: hook.name ?? `${event} hook #${index + 1}`,
            matcher: hook.matchers.join(", "),
            enabled: hook.enabled,
            ...(inspected.skipped !== undefined ? { skipReason: inspected.skipped === "untrusted_workspace" ? "folder not trusted" : inspected.skipped } : {})
          })));
          const lastAudit = latestLifecycleHookAudit(input.workspaceRoot);
          writeOut(input.io, formatHooksStatus({
            json: parsed.json,
            preactionDeny: input.preactionDeny,
            approvals: hookState.approvals,
            extraReadDirs: hookState.extraReadDirs,
            statusline: hookState.statusline,
            workspaceRoot: input.workspaceRoot,
            hooks,
            ...(inspected.skipped !== undefined ? { skipped: inspected.skipped === "untrusted_workspace" ? "folder not trusted" : inspected.skipped } : {}),
            ...(lastAudit !== undefined ? { lastAudit } : {}),
            ...themeOpts(input.io)
          }));
        }
      },
      {
        name: "/ide",
        summary: "show IDE/editor bridge status",
        acceptsArgs: true,
        source: "builtin",
        run: (line) => {
          const parsed = parseJsonOnlyCapabilityArgs(line, input.json, "/ide");
          if (!parsed.ok) {
            writeOut(input.io, formatCapabilityArgumentError(parsed.token, parsed.args, parsed.json));
            return;
          }
          const ide = input.getIdeState();
          writeOut(input.io, formatIdeStatus({
            json: parsed.json,
            workspaceRoot: input.workspaceRoot,
            keymap: ide.keymap,
            vimMode: ide.vimMode
          }));
        }
      }
    ]
  };
}

type ToolsInventoryArgs =
  | { readonly ok: true; readonly json: boolean; readonly filter: ChatToolInventoryFilter }
  | { readonly ok: false; readonly json: boolean; readonly reason: string };

type McpInventoryAction =
  | { readonly type: "inventory" }
  | { readonly type: "list" }
  | { readonly type: "get"; readonly name: string }
  | { readonly type: "control"; readonly operation: "reconnect" | "enable" | "disable"; readonly target: string };

interface ChatMcpReleaseLink {
  readonly protocol: typeof MCP_RELEASE_LINK_PROTOCOL;
  readonly componentId: "tools-mcp-apps";
  readonly sourceCommand: string;
  readonly status: "linked";
  readonly commands: {
    readonly cockpit: "/now --json";
    readonly components: "/components --json";
    readonly actions: "/actions --json";
    readonly help: "/help mcp";
  };
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly liveNetwork: false;
    readonly writes: false;
    readonly modelTurn: false;
  };
}

type McpInventoryArgs =
  | { readonly ok: true; readonly json: boolean; readonly action: McpInventoryAction }
  | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean };

type PromptRegistryAction =
  | { readonly type: "overview" }
  | { readonly type: "list" }
  | { readonly type: "get"; readonly name: string };

type PromptRegistryArgs =
  | { readonly ok: true; readonly json: boolean; readonly action: PromptRegistryAction }
  | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean };

function parseToolsInventoryArgs(line: string, globalJson: boolean): ToolsInventoryArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const query: string[] = [];
  let source: "builtin" | "mcp" | undefined;
  let risk: string | undefined;
  let access: "read-only" | "writes" | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") {
      continue;
    }
    if (arg === "--mcp" || arg === "--builtin") {
      const nextSource = arg === "--mcp" ? "mcp" : "builtin";
      if (source !== undefined && source !== nextSource) {
        return { ok: false, json, reason: "conflicting source filters" };
      }
      source = nextSource;
      continue;
    }
    if (arg === "--source") {
      const value = args[index + 1];
      if (value !== "builtin" && value !== "mcp") {
        return { ok: false, json, reason: "expected --source builtin|mcp" };
      }
      if (source !== undefined && source !== value) {
        return { ok: false, json, reason: "conflicting source filters" };
      }
      source = value;
      index += 1;
      continue;
    }
    if (arg === "--risk") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, json, reason: "expected --risk <tier>" };
      }
      risk = value;
      index += 1;
      continue;
    }
    if (arg === "--read-only" || arg === "--readonly") {
      if (access !== undefined && access !== "read-only") {
        return { ok: false, json, reason: "conflicting access filters" };
      }
      access = "read-only";
      continue;
    }
    if (arg === "--writes" || arg === "--acts") {
      if (access !== undefined && access !== "writes") {
        return { ok: false, json, reason: "conflicting access filters" };
      }
      access = "writes";
      continue;
    }
    if (arg.startsWith("--")) {
      return { ok: false, json, reason: `unknown filter ${arg}` };
    }
    query.push(arg);
  }
  const queryText = query.join(" ").trim();
  return {
    ok: true,
    json,
    filter: {
      ...(queryText.length > 0 ? { query: queryText } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(risk !== undefined ? { risk } : {}),
      ...(access !== undefined ? { access } : {})
    }
  };
}

function parseMcpInventoryArgs(line: string, globalJson: boolean): McpInventoryArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--json") {
      continue;
    }
    if (arg.startsWith("--")) {
      return invalidMcpInventoryArgs(line, args, json);
    }
    positional.push(arg);
  }
  if (positional.length === 0) {
    return { ok: true, json, action: { type: "inventory" } };
  }
  if (positional.length === 1 && positional[0] === "list") {
    return { ok: true, json, action: { type: "list" } };
  }
  if (positional.length === 2 && positional[0] === "get" && positional[1]!.trim().length > 0) {
    return { ok: true, json, action: { type: "get", name: positional[1]! } };
  }
  if (positional.length === 2 && positional[0] === "reconnect" && positional[1]!.trim().length > 0) {
    return { ok: true, json, action: { type: "control", operation: "reconnect", target: positional[1]! } };
  }
  if ((positional[0] === "enable" || positional[0] === "disable") && positional.length <= 2) {
    return { ok: true, json, action: { type: "control", operation: positional[0], target: positional[1] ?? "all" } };
  }
  return invalidMcpInventoryArgs(line, args, json);
}

function invalidMcpInventoryArgs(
  line: string,
  args: readonly string[],
  json: boolean
): McpInventoryArgs {
  return {
    ok: false,
    token: slashToken(line) || "/mcp",
    args: args.join(" "),
    json
  };
}

/**
 * Resolve the premium-list render context (color decision + a session-list-matched width) from an io.
 * Mirrors `formatSessionList`'s `{ color, width }` threading so the capability receipts read as one
 * designed family. A no-op when color is off — `chatStyle` returns plain text.
 */
function capabilityRenderContext(io: ChatCommandIo): { readonly style: ChatStyle; readonly width: number } {
  const color = resolveChatColor(io);
  const width = Math.min(chatOutputColumns(io) ?? 60, 60);
  return { style: chatStyle(color), width };
}

function formatMcpInventoryAction(
  input: ChatCapabilitySlashCommandInput,
  json: boolean,
  action: McpInventoryAction
): string {
  const workflow = input.getLastWorkflowReceipt !== undefined
    ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
    : undefined;
  const diagnostics = mcpDiagnosticsField(input);
  const smartRouting = input.getMcpSmartRouting?.();
  const inventoryInput = {
    json,
    workspaceRoot: input.workspaceRoot,
    tools: input.tools,
    mcpToolNames: input.mcpToolNames,
    mcpServers: configuredMcpServers(input),
    mcpNotes: input.mcpNotes,
    ...diagnostics,
    mcpOutages: liveMcpOutages(input, diagnostics.mcpDiagnostics),
    ...(smartRouting !== undefined ? { mcpSmartRouting: smartRouting } : {}),
    ...(input.config.mcpDeferLoading !== undefined ? { mcpDeferLoading: input.config.mcpDeferLoading } : {}),
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (action.type === "inventory") {
    return formatMcpInventory({ ...inventoryInput, ...themeOpts(input.io) });
  }
  const inventory = buildMcpInventory(inventoryInput);
  if (action.type === "list") {
    // Phase MCP slice 2/3b: per-server auth-state (names + presence only — never a secret value). A secret the
    // user stored in-chat (mcp-secrets) counts as satisfied, so a stored server shows `ready`, not `needs-key`.
    const env = input.io.env ?? process.env;
    const stored = new Set(mcpSecretNames(env));
    const authByServer = new Map<string, McpAuthStateResult>(
      inventory.servers.map((server) => {
        const catalog = connectorByConfiguredName(server.name);
        return [
          server.name,
          mcpServerAuthState(
            { name: server.name, envKeys: server.config.envKeys, ...(server.config.authTokenEnv !== undefined ? { authTokenEnv: server.config.authTokenEnv } : {}) },
            env,
            catalog !== undefined ? { auth: catalog.auth, ...(catalog.requiresEnv !== undefined ? { requiresEnv: catalog.requiresEnv } : {}) } : undefined,
            stored
          )
        ];
      })
    );
    const serversWithAuth = inventory.servers.map((server) => ({ ...server, auth: authByServer.get(server.name)! }));
    const receipt = {
      protocol: "omega-chat-mcp-list/v0",
      action,
      status: "listed",
      servers: serversWithAuth,
      bridgedTools: inventory.bridgedTools,
      diagnostics: inventory.diagnostics,
      counts: {
        servers: inventory.servers.length,
        bridgedTools: inventory.bridgedTools.length
      },
      roots: inventory.roots,
      safety: {
        ...inventory.safety,
        modelTurn: false
      },
      source: {
        protocol: inventory.protocol,
        command: "/mcp --json"
      },
      releaseLink: mcpReleaseLink("/mcp list --json"),
      bridge: {
        protocol: MCP_LIST_BRIDGE_PROTOCOL,
        command: "/mcp list --json",
        sourceCommand: "/mcp list --json",
        status: "listed",
        topLevelCommand: "omega mcp list --json",
        topLevelCommandNotRun: true,
        mode: "read-only-mcp-inventory-inspection",
        chatExecutes: "local-chat-mcp-inventory-read",
        serverAutoStart: false,
        defaultNetworkProbe: false,
        commandExecution: false
      },
      next: ["/mcp get <name> --json", "/resources --json", "/prompts --json", "omega mcp list --json"]
    };
    if (json) {
      return `${JSON.stringify({ mcpList: receipt })}\n`;
    }
    const { style: s, width } = capabilityRenderContext(input.io);
    const nameWidth = inventory.servers.length > 0
      ? Math.min(Math.max(...inventory.servers.map((server) => server.name.length)), 20)
      : 0;
    const rows = serversWithAuth.map((server) => {
      const dot = server.status === "disabled" ? s.muted("○") : server.trusted ? s.success("●") : s.muted("·");
      const name = s.accent(server.name.padEnd(nameWidth));
      const pluginTag = server.pluginId !== undefined ? ` · plugin: ${server.pluginId}` : "";
      if (server.status === "disabled") {
        const meta = s.muted(`${server.transport} · ${server.trusted ? "trusted" : "gated"} · disabled · 0 tool(s)${pluginTag}`);
        return `   ${dot} ${name}  ${meta}`;
      }
      const authTag = mcpAuthStateTag(server.auth);
      const auth = server.auth.state === "ready" ? s.muted(authTag) : s.warn(authTag);
      const meta = s.muted(`${server.transport} · ${server.trusted ? "trusted" : "gated"} · ${server.outage?.state ?? server.status} · ${server.tools.length} tool(s)${pluginTag} · `);
      return `   ${dot} ${name}  ${meta}${auth}`;
    });
    return [
      "",
      `  ${sectionRule(`mcp servers · ${inventory.servers.length}`, width, s)}`,
      ...(rows.length > 0 ? rows : [`   ${s.muted("none configured")}`]),
      ...inventory.servers.flatMap(({ outage }) => outage ? [`    ${s.warn(formatMcpToolOutage(outage))}`] : []),
      "",
      `  ${s.muted(`safety: no auto-start · no network probe · no secrets · no model turn`)}`,
      `  ${s.muted(`receipt ${receipt.protocol}  ·  release ${formatMcpReleaseLink(receipt.releaseLink)}`)}`,
      `  ${s.muted(receipt.next.join("  ·  "))}`,
      ""
    ].join("\n");
  }
  if (action.type === "control") {
    // W1-08 — enable/disable are REAL here (config write through the same `enabled` flag the CLI and
    // TUI use); only reconnect remains guidance on this non-TUI surface.
    if (action.operation === "enable" || action.operation === "disable") {
      return formatMcpToggleReceipt(input, inventory, action, json);
    }
    return formatMcpControlReceipt(input.io, inventory, action, json);
  }
  const server = inventory.servers.find((candidate) => candidate.name === action.name);
  const releaseLink = mcpReleaseLink(`/mcp get ${action.name} --json`);
  const receipt = cleanObject({
    protocol: "omega-chat-mcp-server/v0",
    action,
    status: server === undefined ? "not-found" : "found",
    server,
    roots: inventory.roots,
    safety: {
      ...inventory.safety,
      modelTurn: false
    },
    source: {
      protocol: inventory.protocol,
      command: "/mcp --json"
    },
    releaseLink,
    next: server === undefined
      ? ["/mcp list --json", "omega mcp list --json"]
      : ["/resources --json", "/prompts --json", "omega mcp get <name> --json"]
  });
  if (json) {
    return `${JSON.stringify({ mcpServer: receipt })}\n`;
  }
  const { style: s, width } = capabilityRenderContext(input.io);
  if (server === undefined) {
    return [
      "",
      `  ${sectionRule("mcp server · not found", width, s)}`,
      `   ${s.muted("·")} ${s.accent(action.name)}  ${s.muted("not configured")}`,
      "",
      `  ${s.muted(`safety: no auto-start · no network probe · no secrets · no model turn`)}`,
      `  ${s.muted(`receipt omega-chat-mcp-server/v0  ·  release ${formatMcpReleaseLink(releaseLink)}`)}`,
      `  ${s.muted((receipt.next as readonly string[]).join("  ·  "))}`,
      ""
    ].join("\n");
  }
  const dot = server.trusted ? s.success("●") : s.muted("·");
  const detailRows = [
    ["transport", server.transport],
    ["trust", server.trusted ? "trusted" : "gated"],
    ["status", server.outage?.state ?? server.status],
    ...(server.pluginId !== undefined ? [["source", `plugin ${server.pluginId} (managed by plugin — run: omega plugins disable ${server.pluginId})`]] : []),
    ["tools", server.tools.length > 0 ? server.tools.join(", ") : "none bridged"],
    ...(server.cachedDiagnostic !== undefined && server.cachedDiagnostic.toolNames.length > 0
      ? [["cached tools", `${server.cachedDiagnostic.toolNames.join(", ")} (cached — inactive while disabled)`]]
      : []),
    ["config", `command=${server.config.commandConfigured ? "yes" : "no"} · url=${server.config.urlConfigured ? "yes" : "no"} · args=${server.config.argCount} · env keys=${server.config.envKeys.length} · headers=${server.config.headerNames.length}`]
  ] as const;
  const labelWidth = Math.max(...detailRows.map(([label]) => label.length));
  return [
    "",
    `  ${sectionRule(`mcp server · ${server.name}`, width, s)}`,
    `   ${dot} ${s.accent(server.name)}`,
    ...detailRows.map(([label, value]) => `     ${s.muted(label.padEnd(labelWidth))}  ${value}`),
    ...(server.outage ? [`    ${s.warn(formatMcpToolOutage(server.outage))}`] : []),
    "",
    `  ${s.muted(`safety: no auto-start · no network probe · no secrets · no model turn`)}`,
    `  ${s.muted(`receipt omega-chat-mcp-server/v0  ·  release ${formatMcpReleaseLink(releaseLink)}`)}`,
    `  ${s.muted((receipt.next as readonly string[]).join("  ·  "))}`,
    ""
  ].join("\n");
}

/**
 * W1-08 — `/mcp enable|disable <name>` executed from the non-TUI surface (REPL / one-shot): a REAL
 * config write through the SAME user-scope `enabled` flag `omega mcp enable|disable` and the chat
 * TUI toggle write — config kept, never removed. Honest live scope: THIS surface leaves the current
 * session's already-bridged tools alone (the chat TUI unloads/reloads live); startup skips disabled
 * servers. `toolCountDelta` reports what a disable takes out of the NEXT start, from this session's
 * real bridged count.
 */
function formatMcpToggleReceipt(
  input: ChatCapabilitySlashCommandInput,
  inventory: ReturnType<typeof buildMcpInventory>,
  action: Extract<McpInventoryAction, { readonly type: "control" }>,
  json: boolean
): string {
  const enable = action.operation === "enable";
  const verb = enable ? "enable" : "disable";
  const target = action.target.length > 0 ? action.target : "all";
  const { style: s, width } = capabilityRenderContext(input.io);
  if (target === "all") {
    // No mass toggling: name the server. Every command offered below is real; nothing suggests remove.
    const names = inventory.servers.map((server) => server.name);
    const releaseLink = mcpReleaseLink(`/mcp ${verb} --json`);
    const next = [...names.slice(0, 4).map((name) => `/mcp ${verb} ${name}`), "/mcp list --json"];
    const receipt = cleanObject({
      protocol: MCP_CONTROL_PROTOCOL,
      command: `/mcp ${verb} --json`,
      action,
      status: "name-required",
      configKept: true,
      configMutation: false,
      note: `${verb} needs a server name — config is kept either way (nothing is removed)`,
      servers: names,
      releaseLink,
      next
    });
    if (json) {
      return `${JSON.stringify({ mcpControl: receipt })}\n`;
    }
    return [
      "",
      `  ${sectionRule(`mcp ${verb} · name required`, width, s)}`,
      `     ${s.muted("usage")}    /mcp ${verb} <name> — config kept either way (nothing is removed)`,
      `     ${s.muted("servers")}  ${names.length > 0 ? names.join(" · ") : "none configured"}`,
      "",
      `  ${s.muted(`receipt ${MCP_CONTROL_PROTOCOL}  ·  release ${formatMcpReleaseLink(releaseLink)}`)}`,
      `  ${s.muted(next.join("  ·  "))}`,
      ""
    ].join("\n");
  }
  const pluginServer = inventory.servers.find((server) => server.name.toLowerCase() === target.toLowerCase() && server.pluginId !== undefined);
  if (pluginServer !== undefined) {
    const pluginCmd = `omega plugins ${enable ? "enable" : "disable"} ${pluginServer.pluginId}`;
    const pluginNote = `"${pluginServer.name}" is managed by plugin ${pluginServer.pluginId} — run: ${pluginCmd}`;
    const releaseLink = mcpReleaseLink(`/mcp ${verb} ${target} --json`);
    const receipt = cleanObject({
      protocol: MCP_CONTROL_PROTOCOL,
      command: `/mcp ${verb} ${target} --json`,
      action,
      status: "plugin-managed",
      target: pluginServer.name,
      pluginId: pluginServer.pluginId,
      configKept: true,
      configMutation: false,
      toolCountDelta: 0,
      appliedLive: false,
      takesEffect: "none",
      note: pluginNote,
      releaseLink,
      next: [pluginCmd, "/mcp list --json"]
    });
    if (json) {
      return `${JSON.stringify({ mcpControl: receipt })}\n`;
    }
    return [
      "",
      `  ${sectionRule(`mcp ${verb} · managed by plugin`, width, s)}`,
      `     ${s.muted("server")}   ${pluginServer.name} (plugin: ${pluginServer.pluginId})`,
      `     ${s.muted("note")}     ${pluginNote}`,
      "",
      `  ${s.muted(`receipt ${MCP_CONTROL_PROTOCOL}  ·  release ${formatMcpReleaseLink(releaseLink)}`)}`,
      `  ${s.muted([pluginCmd, "/mcp list --json"].join("  ·  "))}`,
      ""
    ].join("\n");
  }
  const result = setMcpServerEnabled(target, enable, "user", { env: input.io.env ?? process.env, cwd: input.workspaceRoot });
  const bridgedNow = inventory.servers.find((server) => server.name === result.name)?.tools.length ?? 0;
  const status = !result.found
    ? "not-found"
    : !result.changed
      ? (enable ? "already-enabled" : "already-disabled")
      : (enable ? "enabled" : "disabled");
  const wrote = result.found && result.changed;
  // The delta a disable takes out of the NEXT start (this session's real bridged count for the server).
  const toolCountDelta = wrote && !enable ? -bridgedNow : 0;
  const note = !result.found
    ? `no configured MCP server named "${target}" (user scope) — /mcp list shows what's configured`
    : !result.changed
      ? (enable
        ? `"${result.name}" is already enabled — nothing changed`
        : `"${result.name}" is already disabled (config kept) — /mcp enable ${result.name} re-enables it`)
      : (enable
        ? `✓ enabled "${result.name}" — tools load on the next start; in the chat TUI, /mcp enable ${result.name} re-bridges live`
        : `✓ disabled "${result.name}" — config kept (nothing removed). New sessions skip it${bridgedNow > 0 ? `; this session keeps its ${bridgedNow} bridged tool${bridgedNow === 1 ? "" : "s"} until it ends (the chat TUI unloads live)` : ""}`);
  const next = !result.found
    ? ["/mcp list --json"]
    : enable
      ? ["/mcp list --json", `omega mcp get ${result.name}`]
      : [`/mcp enable ${result.name}`, "/mcp list --json", `omega mcp enable ${result.name}`];
  const releaseLink = mcpReleaseLink(`/mcp ${verb} ${target} --json`);
  const receipt = cleanObject({
    protocol: MCP_CONTROL_PROTOCOL,
    command: `/mcp ${verb} ${target} --json`,
    action,
    status,
    target: result.name,
    configKept: true,
    configMutation: wrote,
    // When found, the server's enabled state now equals the request (either we just wrote it, or it already was).
    ...(result.found ? { enabled: enable } : {}),
    toolCountDelta,
    appliedLive: false,
    takesEffect: wrote ? "next-start" : "none",
    note,
    releaseLink,
    safety: {
      receiptOnly: !wrote,
      configMutation: wrote,
      configKept: true,
      serverAutoStart: false,
      commandExecution: false,
      probesNetworkByDefault: false,
      secretValuesPrinted: false,
      modelTurn: false
    },
    next
  });
  if (json) {
    return `${JSON.stringify({ mcpControl: receipt })}\n`;
  }
  const statusLabel = status === "not-found"
    ? "not found"
    : status === "already-enabled" || status === "already-disabled"
      ? `${status.replace("-", " ")} — config kept`
      : `${status} — config kept (nothing removed)`;
  const detailRows: readonly (readonly [string, string])[] = [
    ["status", statusLabel],
    ...(wrote && !enable
      ? [["session", bridgedNow > 0
          ? `${bridgedNow} bridged tool${bridgedNow === 1 ? "" : "s"} stay loaded here until this chat ends; new sessions skip "${result.name}"`
          : `no tools were bridged from "${result.name}" this session; new sessions skip it`] as const]
      : []),
    ...(wrote && enable ? [["loads", "on the next start — the chat TUI re-bridges live"] as const] : []),
    ...(wrote && !enable ? [["delta", `${toolCountDelta} tool${toolCountDelta === -1 ? "" : "s"} at the next start`] as const] : [])
  ];
  const labelWidth = Math.max(...detailRows.map(([label]) => label.length));
  return [
    "",
    `  ${sectionRule(`mcp ${verb} · ${result.name}`, width, s)}`,
    ...detailRows.map(([label, value]) => `     ${s.muted(label.padEnd(labelWidth))}  ${value}`),
    "",
    `  ${s.muted(wrote
      ? "safety: config write only (kept, reversible) · no server start · no network probe · no model turn"
      : "safety: no config write · no server start · no network probe · no model turn")}`,
    `  ${s.muted(`receipt ${MCP_CONTROL_PROTOCOL}  ·  release ${formatMcpReleaseLink(releaseLink)}`)}`,
    `  ${s.muted(next.join("  ·  "))}`,
    ""
  ].join("\n");
}

function formatMcpControlReceipt(
  io: ChatCommandIo,
  inventory: ReturnType<typeof buildMcpInventory>,
  action: Extract<McpInventoryAction, { readonly type: "control" }>,
  json: boolean
): string {
  const target = action.target.length > 0 ? action.target : "all";
  const targetServer = target === "all" ? undefined : inventory.servers.find((server) => server.name === target);
  const topLevelCommand = mcpControlTopLevelGuidance(target);
  const releaseLink = mcpReleaseLink(`/mcp ${action.operation} ${target} --json`);
  const receipt = cleanObject({
    protocol: MCP_CONTROL_PROTOCOL,
    command: `/mcp ${action.operation} ${target} --json`,
    action,
    status: "external-action-required",
    target,
    targetConfigured: target === "all" ? inventory.servers.length > 0 : targetServer !== undefined,
    targetServer,
    topLevelCommand,
    topLevelCommandNotRun: true,
    supportedTopLevelCommand: false,
    mode: "mcp-management-guidance",
    chatExecutes: "none",
    releaseLink,
    safety: {
      receiptOnly: true,
      serverAutoStart: false,
      configMutation: false,
      commandExecution: false,
      probesNetworkByDefault: false,
      secretValuesPrinted: false,
      modelTurn: false
    },
    next: mcpControlNext(target)
  });
  if (json) {
    return `${JSON.stringify({ mcpControl: receipt })}\n`;
  }
  const { style: s, width } = capabilityRenderContext(io);
  const detailRows = [
    ["status", "external action required"],
    ["top-level", topLevelCommand]
  ] as const;
  const labelWidth = Math.max(...detailRows.map(([label]) => label.length));
  return [
    "",
    `  ${sectionRule(`mcp ${action.operation} · ${target}`, width, s)}`,
    ...detailRows.map(([label, value]) => `     ${s.muted(label.padEnd(labelWidth))}  ${value}`),
    "",
    `  ${s.muted(`safety: not run here · no server start · no config write · no network probe · no model turn`)}`,
    `  ${s.muted(`receipt omega-chat-mcp-control/v0  ·  release ${formatMcpReleaseLink(releaseLink)}`)}`,
    `  ${s.muted((receipt.next as readonly string[]).join("  ·  "))}`,
    ""
  ].join("\n");
}

function mcpReleaseLink(sourceCommand: string): ChatMcpReleaseLink {
  return {
    protocol: MCP_RELEASE_LINK_PROTOCOL,
    componentId: "tools-mcp-apps",
    sourceCommand,
    status: "linked",
    commands: {
      cockpit: "/now --json",
      components: "/components --json",
      actions: "/actions --json",
      help: "/help mcp"
    },
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      liveNetwork: false,
      writes: false,
      modelTurn: false
    }
  };
}

/** The `release` link of an MCP card. OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 it leaves out `/components --json`. */
function formatMcpReleaseLink(link: ChatMcpReleaseLink): string {
  return offeredChatCommands([
    link.commands.cockpit,
    link.commands.components,
    link.commands.actions,
    link.commands.help
  ]).join(" · ");
}

// W1-08 — only `reconnect` still routes through the guidance receipt (enable/disable execute for
// real above). Nothing here ever points at destructive `omega mcp remove` as a management path.
// REVIEW-20 — this receipt renders ONLY on surfaces where `/mcp reconnect` never executes (the
// interactive TUI intercepts it before this surface), so the guidance must not name the command
// that just refused: the real remedies here are inspecting config and restarting chat (tools
// re-bridge at start); the live re-bridge belongs to the interactive TUI and is named as such.
function mcpControlTopLevelGuidance(target: string): string {
  return `omega mcp get ${target} --json # inspect; restart chat to re-bridge here (the interactive TUI reconnects live)`;
}

function mcpControlNext(target: string): readonly string[] {
  return [`omega mcp get ${target} --json`, "/mcp list --json"];
}

function parseJsonOnlyCapabilityArgs(line: string, globalJson: boolean, fallbackToken: string): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    token: slashToken(line) || fallbackToken,
    args: args.join(" "),
    json
  };
}

function isPromptRegistryRoute(line: string): boolean {
  const firstPositional = line.trim().split(/\s+/).slice(1).find((arg) => arg !== "--json");
  return firstPositional === "registry";
}

function parsePromptRegistryArgs(line: string, globalJson: boolean): PromptRegistryArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--json") {
      continue;
    }
    if (arg.startsWith("--")) {
      return invalidPromptRegistryArgs(line, args, json);
    }
    positional.push(arg);
  }
  if (positional.length === 1 && positional[0] === "registry") {
    return { ok: true, json, action: { type: "overview" } };
  }
  if (positional.length === 2 && positional[0] === "registry" && positional[1] === "list") {
    return { ok: true, json, action: { type: "list" } };
  }
  if (positional.length === 3 && positional[0] === "registry" && positional[1] === "get" && positional[2]!.trim().length > 0) {
    return { ok: true, json, action: { type: "get", name: positional[2]! } };
  }
  return invalidPromptRegistryArgs(line, args, json);
}

function invalidPromptRegistryArgs(
  line: string,
  args: readonly string[],
  json: boolean
): PromptRegistryArgs {
  return {
    ok: false,
    token: slashToken(line) || "/prompts",
    args: args.join(" "),
    json
  };
}

function formatPromptRegistryGuidance(
  input: ChatCapabilitySlashCommandInput,
  json: boolean,
  action: PromptRegistryAction
): string {
  const commands = promptRegistryCommands(action);
  const reason = "terminal chat has MCP prompt review wired, but the local file prompt registry is not injected into this chat session";
  const sourceCommand = promptRegistrySourceCommand(action);
  const receipt = {
    protocol: "omega-chat-prompt-registry-guidance/v0",
    kind: "prompt-registry",
    status: "guidance-only",
    action,
    workspaceRoot: input.workspaceRoot,
    store: ".omega/prompts.json",
    reason,
    commands,
    bridge: promptRegistryBridge(action, sourceCommand, commands[0] ?? "omega prompt list --store .omega/prompts.json --json"),
    activationPlan: promptRegistryActivationPlan(action, reason),
    safety: {
      noWrites: true,
      noLiveNetwork: true,
      noServerStart: true,
      noSecretReads: true,
      modelTurn: false,
      registryFilesRead: false,
      commandExecution: false,
      topLevelCommandNotRun: true,
      promptInjected: false
    },
    source: {
      chatCommand: sourceCommand,
      cli: "omega prompt"
    },
    next: promptRegistryNext(action)
  };
  if (json) {
    return `${JSON.stringify({ promptRegistry: receipt })}\n`;
  }
  const { style: s, width } = capabilityRenderContext(input.io);
  return [
    "",
    `  ${sectionRule(`prompt registry · ${commands.length}`, width, s)}`,
    `     ${s.muted("status")}      guidance-only`,
    `     ${s.muted("reason")}      ${receipt.reason}`,
    `     ${s.muted("activation")}  unsupported now · inspect: ${receipt.activationPlan.inspectCommand}`,
    `     ${s.muted("commands")}`,
    ...commands.map((command) => `       ${s.accent(command)}`),
    "",
    `  ${s.muted(`safety: no writes · no live network · no server start · no secret reads · no model turn · no registry file reads`)}`,
    `  ${s.muted(`receipt omega-chat-prompt-registry-guidance/v0`)}`,
    `  ${s.muted(receipt.next.join("  ·  "))}`,
    ""
  ].join("\n");
}

function promptRegistrySourceCommand(action: PromptRegistryAction): string {
  if (action.type === "list") {
    return "/prompts registry list --json";
  }
  if (action.type === "get") {
    return `/prompts registry get ${action.name} --json`;
  }
  return "/prompts registry --json";
}

function promptRegistryBridge(
  action: PromptRegistryAction,
  sourceCommand: string,
  topLevelCommand: string
): JsonObject {
  return {
    protocol: PROMPT_REGISTRY_BRIDGE_PROTOCOL,
    command: "/prompts registry --json",
    sourceCommand,
    kind: "prompt-registry",
    action,
    store: ".omega/prompts.json",
    topLevelCommand,
    topLevelCommandNotRun: true,
    mode: "guidance-only-prompt-registry-inspection",
    chatExecutes: "no-registry-file-read",
    registryFilesRead: false,
    promptInjected: false,
    commandExecution: false,
    activationExecuted: false
  };
}

function promptRegistryActivationPlan(
  action: PromptRegistryAction,
  unsupportedReason: string
): {
  readonly protocol: "omega-chat-activation-plan/v0";
  readonly surface: "prompt-registry";
  readonly target: {
    readonly kind: "prompt" | "prompt-registry";
    readonly id: string;
    readonly name: string;
    readonly path: string;
    readonly source: "local-prompt-registry";
  };
  readonly canActivate: boolean;
  readonly activationSupportedNow: false;
  readonly activationCommand: null;
  readonly inspectCommand: string;
  readonly unsupportedReason: string;
  readonly safety: {
    readonly noWrites: true;
    readonly noLiveNetwork: true;
    readonly noServerStart: true;
    readonly noSecretReads: true;
    readonly modelTurn: false;
    readonly registryFilesRead: false;
  };
} {
  const target = action.type === "get" ? action.name : "registry";
  return {
    protocol: "omega-chat-activation-plan/v0",
    surface: "prompt-registry",
    target: {
      kind: action.type === "get" ? "prompt" : "prompt-registry",
      id: target,
      name: target,
      path: ".omega/prompts.json",
      source: "local-prompt-registry"
    },
    canActivate: action.type === "get",
    activationSupportedNow: false,
    activationCommand: null,
    inspectCommand: promptRegistryInspectCommand(action),
    unsupportedReason,
    safety: {
      noWrites: true,
      noLiveNetwork: true,
      noServerStart: true,
      noSecretReads: true,
      modelTurn: false,
      registryFilesRead: false
    }
  };
}

function promptRegistryInspectCommand(action: PromptRegistryAction): string {
  if (action.type === "get") {
    return `omega prompt get latest --prompt-id ${shellQuoteArg(action.name)} --json`;
  }
  return "omega prompt list --store .omega/prompts.json --json";
}

function promptRegistryCommands(action: PromptRegistryAction): readonly string[] {
  if (action.type === "get") {
    const target = shellQuoteArg(action.name);
    return [
      `omega prompt get ${target} --json`,
      `omega prompt get latest --prompt-id ${target} --json`,
      `omega prompt render latest --prompt-id ${target} --var key=value --json`,
      "omega prompt list --store .omega/prompts.json --json"
    ];
  }
  return [
    "omega prompt list --store .omega/prompts.json --json",
    "omega prompt get <versionId|latest> [--prompt-id <id>] --json",
    "omega prompt render <versionId|latest> --prompt-id <id> --var key=value --json",
    "omega prompt diff --from <versionId> --to <versionId> --json"
  ];
}

function promptRegistryNext(action: PromptRegistryAction): readonly string[] {
  if (action.type === "get") {
    const target = shellQuoteArg(action.name);
    return [
      `omega prompt get ${target} --json`,
      `omega prompt get latest --prompt-id ${target} --json`,
      "/prompts --json"
    ];
  }
  return [
    "omega prompt list --store .omega/prompts.json --json",
    "/prompts --json",
    "/prompts --live --json"
  ];
}

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9._:/@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function parseMcpReviewArgs(
  line: string,
  globalJson: boolean,
  fallbackToken: string,
  kind: "resources" | "prompts"
): { readonly ok: true; readonly json: boolean; readonly live: boolean; readonly action: ChatMcpLiveAction } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  let live = false;
  let server: string | undefined;
  const promptArgs: Record<string, string> = {};
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") {
      continue;
    }
    if (arg === "--live" || arg === "--probe") {
      live = true;
      continue;
    }
    if (arg === "--server") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return invalidMcpReviewArgs(line, fallbackToken, args, json);
      }
      server = value;
      index += 1;
      continue;
    }
    if (arg === "--arg") {
      const value = args[index + 1];
      if (kind !== "prompts" || value === undefined || value.startsWith("--") || !value.includes("=")) {
        return invalidMcpReviewArgs(line, fallbackToken, args, json);
      }
      const [key, ...rest] = value.split("=");
      if (key === undefined || key.trim().length === 0) {
        return invalidMcpReviewArgs(line, fallbackToken, args, json);
      }
      promptArgs[key] = rest.join("=");
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      return invalidMcpReviewArgs(line, fallbackToken, args, json);
    }
    positional.push(arg);
  }
  if (kind === "resources" && positional.length > 0) {
    if ((positional[0] === "read" || positional[0] === "cat") && positional.length === 2) {
      return { ok: true, json, live, action: cleanObject({ type: "read", uri: positional[1]!, server }) as unknown as ChatMcpLiveAction };
    }
    return invalidMcpReviewArgs(line, fallbackToken, args, json);
  }
  if (kind === "prompts" && positional.length > 0) {
    if ((positional[0] === "get" || positional[0] === "show") && positional.length === 2) {
      return {
        ok: true,
        json,
        live,
        action: cleanObject({
          type: "get",
          name: positional[1]!,
          server,
          args: Object.keys(promptArgs).length > 0 ? promptArgs : undefined
        }) as unknown as ChatMcpLiveAction
      };
    }
    return invalidMcpReviewArgs(line, fallbackToken, args, json);
  }
  if (server !== undefined || Object.keys(promptArgs).length > 0) {
    return invalidMcpReviewArgs(line, fallbackToken, args, json);
  }
  return { ok: true, json, live, action: { type: "list" } };
}

function invalidMcpReviewArgs(
  line: string,
  fallbackToken: string,
  args: readonly string[],
  json: boolean
): { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
    return {
      ok: false,
      token: slashToken(line) || fallbackToken,
      args: args.join(" "),
      json
    };
}

async function buildMcpLiveReview(
  input: ChatCapabilitySlashCommandInput,
  kind: "resources" | "prompts",
  command: string,
  action: ChatMcpLiveAction
): Promise<ChatMcpLiveReview> {
  // Live probes SPAWN each server's client: they stay on the startup set (what this session bridged
  // or refused at start); a server added mid-session is probed after `/mcp reconnect` or a restart.
  const servers = input.config.mcpServers ?? [];
  const toolNames = [...input.mcpToolNames].sort();
  const rows: ChatMcpLiveServerReview[] = [];
  const selectedServers = action.type !== "list" && action.server !== undefined
    ? servers.filter((server) => server.name === action.server)
    : servers;
  if (action.type !== "list" && action.server !== undefined && selectedServers.length === 0) {
    rows.push({
      name: action.server,
      transport: "stdio" as const,
      trusted: false,
      status: "error" as const,
      bridgedTools: [],
      gate: "human-review" as const,
      error: "MCP server not configured",
      counts: emptyMcpLiveCounts(kind, action)
    });
  }
  // Concurrent, in config order: the review waits for the slowest server rather than the sum of all,
  // and never longer than one probe's bound.
  rows.push(...await Promise.all(
    selectedServers.map((server) => boundedMcpLiveProbe(input, kind, action, server, toolNames))
  ));
  return { command, action, servers: rows };
}

const MCP_LIVE_PROBE_TIMEOUT_MS = 30_000;

/**
 * `probeMcpLiveServer` under a wall-clock bound. The default clients time out each request after
 * 30 s, but a probe makes up to three (initialize, list, templates) and an injected client may have
 * no timeout at all, so without this one hung server held the whole review. At the deadline the
 * server gets an error row and its client is closed, which stops a stdio server and rejects its
 * pending requests.
 */
async function boundedMcpLiveProbe(
  input: ChatCapabilitySlashCommandInput,
  kind: "resources" | "prompts",
  action: ChatMcpLiveAction,
  server: NonNullable<ChatCapabilitySlashCommandInput["config"]["mcpServers"]>[number],
  toolNames: readonly string[]
): Promise<ChatMcpLiveServerReview> {
  const timeoutMs = input.mcpLiveProbeTimeoutMs ?? MCP_LIVE_PROBE_TIMEOUT_MS;
  const opened: { client?: McpLiveClient } = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      probeMcpLiveServer(input, kind, action, server, toolNames, (client) => { opened.client = client; }),
      deadline,
    ]);
    if (outcome !== "timeout") return outcome;
  } finally {
    clearTimeout(timer);
  }
  void opened.client?.close?.().catch(() => undefined);
  return {
    name: server.name,
    transport: mcpLiveTransport(server),
    trusted: server.trusted === true,
    status: "error" as const,
    bridgedTools: mcpLiveBridgedTools(server, toolNames),
    gate: "human-review" as const,
    error: `no answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s; the probe was stopped`,
    counts: emptyMcpLiveCounts(kind, action)
  };
}

function mcpLiveTransport(server: { readonly url?: string; readonly transport?: "stdio" | "http" | "sse" | "auto" }): "http" | "sse" | "auto" | "stdio" {
  if (server.url === undefined) return "stdio";
  return server.transport === "sse" || server.transport === "auto" ? server.transport : "http";
}

function mcpLiveBridgedTools(server: { readonly name: string }, toolNames: readonly string[]): string[] {
  // REVIEW-23 — live names carry core's NORMALIZED prefix (server "café" bridges `caf__*`).
  return toolNames.filter((tool) => tool.startsWith(mcpServerToolPrefix(server.name)));
}

/**
 * One server's live probe, as a review row. Every server is probed concurrently and under a bound
 * (see the callers), so one slow or dead server never adds its wait to every other one.
 */
async function probeMcpLiveServer(
  input: ChatCapabilitySlashCommandInput,
  kind: "resources" | "prompts",
  action: ChatMcpLiveAction,
  server: NonNullable<ChatCapabilitySlashCommandInput["config"]["mcpServers"]>[number],
  toolNames: readonly string[],
  onClient?: (client: McpLiveClient) => void
): Promise<ChatMcpLiveServerReview> {
  const transport = mcpLiveTransport(server);
  const bridgedTools = mcpLiveBridgedTools(server, toolNames);
  let client: McpLiveClient | undefined;
  try {
    if (input.createMcpClient === undefined) {
      return {
        name: server.name,
        transport,
        trusted: server.trusted === true,
        status: "unsupported" as const,
        bridgedTools,
        gate: "human-review" as const,
        error: "no MCP client factory available in this chat session",
        counts: emptyMcpLiveCounts(kind, action)
      };
    }
    client = input.createMcpClient(server) as McpLiveClient;
    onClient?.(client);
    if (action.type === "read") {
      if (typeof client.readResource !== "function") {
        return {
          name: server.name,
          transport,
          trusted: server.trusted === true,
          status: "unsupported" as const,
          bridgedTools,
          gate: "human-review" as const,
          error: "MCP client does not expose readResource",
          counts: { contents: 0 }
        };
      }
      const result = await client.readResource(action.uri);
      return {
        name: server.name,
        transport,
        trusted: server.trusted === true,
        status: "ok" as const,
        bridgedTools,
        gate: "human-review" as const,
        resourceRead: {
          uri: action.uri,
          contents: result.contents.map(mcpResourceContentRow)
        },
        counts: { contents: result.contents.length }
      };
    } else if (action.type === "get") {
      if (typeof client.getPrompt !== "function") {
        return {
          name: server.name,
          transport,
          trusted: server.trusted === true,
          status: "unsupported" as const,
          bridgedTools,
          gate: "human-review" as const,
          error: "MCP client does not expose getPrompt",
          counts: { messages: 0 }
        };
      }
      const result = await client.getPrompt(action.name, action.args);
      return {
        name: server.name,
        transport,
        trusted: server.trusted === true,
        status: "ok" as const,
        bridgedTools,
        gate: "human-review" as const,
        promptGet: cleanObject({
          name: action.name,
          description: result.description,
          messages: result.messages.map(mcpPromptMessageRow)
        }) as unknown as ChatMcpLivePromptGetRow,
        counts: { messages: result.messages.length }
      };
    } else if (kind === "resources") {
      if (typeof client.listResources !== "function") {
        return {
          name: server.name,
          transport,
          trusted: server.trusted === true,
          status: "unsupported" as const,
          bridgedTools,
          gate: "human-review" as const,
          error: "MCP client does not expose listResources",
          counts: { resources: 0, resourceTemplates: 0 }
        };
      }
      const resources = await client.listResources();
      const resourceTemplates = typeof client.listResourceTemplates === "function"
        ? await client.listResourceTemplates()
        : [];
      return {
        name: server.name,
        transport,
        trusted: server.trusted === true,
        status: "ok" as const,
        bridgedTools,
        gate: "human-review" as const,
        resources: resources.map(mcpResourceRow),
        resourceTemplates: resourceTemplates.map(mcpResourceTemplateRow),
        counts: { resources: resources.length, resourceTemplates: resourceTemplates.length }
      };
    } else {
      if (typeof client.listPrompts !== "function") {
        return {
          name: server.name,
          transport,
          trusted: server.trusted === true,
          status: "unsupported" as const,
          bridgedTools,
          gate: "human-review" as const,
          error: "MCP client does not expose listPrompts",
          counts: { prompts: 0 }
        };
      }
      const prompts = await client.listPrompts();
      return {
        name: server.name,
        transport,
        trusted: server.trusted === true,
        status: "ok" as const,
        bridgedTools,
        gate: "human-review" as const,
        prompts: prompts.map(mcpPromptRow),
        counts: { prompts: prompts.length }
      };
    }
  } catch (error) {
    return {
      name: server.name,
      transport,
      trusted: server.trusted === true,
      status: "error" as const,
      bridgedTools,
      gate: "human-review" as const,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 160),
      counts: emptyMcpLiveCounts(kind, action)
    };
  } finally {
    await client?.close?.().catch(() => undefined);
  }
}

function mcpResourceRow(resource: McpLiveResource): ChatMcpLiveResourceRow {
  return cleanObject({
    uri: resource.uri,
    name: resource.name,
    title: resource.title,
    description: resource.description,
    mimeType: resource.mimeType,
    size: resource.size
  }) as unknown as ChatMcpLiveResourceRow;
}

function mcpResourceTemplateRow(template: McpLiveResourceTemplate): ChatMcpLiveResourceTemplateRow {
  return cleanObject({
    uriTemplate: template.uriTemplate,
    name: template.name,
    title: template.title,
    description: template.description,
    mimeType: template.mimeType
  }) as unknown as ChatMcpLiveResourceTemplateRow;
}

function mcpResourceContentRow(content: McpLiveResourceContent): ChatMcpLiveResourceContentRow {
  const text = typeof content.text === "string" ? truncatePreview(content.text) : undefined;
  return cleanObject({
    uri: content.uri,
    mimeType: content.mimeType,
    textPreview: text?.preview,
    textBytes: typeof content.text === "string" ? content.text.length : undefined,
    truncated: text?.truncated,
    blobBytes: typeof content.blob === "string" ? content.blob.length : undefined
  }) as unknown as ChatMcpLiveResourceContentRow;
}

function mcpPromptRow(prompt: McpLivePrompt): ChatMcpLivePromptRow {
  return cleanObject({
    name: prompt.name,
    title: prompt.title,
    description: prompt.description,
    arguments: prompt.arguments?.map((argument) => cleanObject({
      name: argument.name,
      title: argument.title,
      description: argument.description,
      required: argument.required
    }))
  }) as unknown as ChatMcpLivePromptRow;
}

function mcpPromptMessageRow(message: McpLivePromptMessage): ChatMcpLivePromptMessageRow {
  const textValue = typeof message.content.text === "string" ? message.content.text : undefined;
  const text = textValue !== undefined ? truncatePreview(textValue) : undefined;
  return cleanObject({
    role: message.role,
    contentType: typeof message.content.type === "string" ? message.content.type : undefined,
    contentKeys: Object.keys(message.content).sort(),
    textPreview: text?.preview,
    textBytes: textValue?.length,
    truncated: text?.truncated
  }) as unknown as ChatMcpLivePromptMessageRow;
}

function emptyMcpLiveCounts(kind: "resources" | "prompts", action: ChatMcpLiveAction): { readonly resources?: number; readonly resourceTemplates?: number; readonly contents?: number; readonly prompts?: number; readonly messages?: number } {
  if (action.type === "read") {
    return { contents: 0 };
  }
  if (action.type === "get") {
    return { messages: 0 };
  }
  return kind === "resources" ? { resources: 0, resourceTemplates: 0 } : { prompts: 0 };
}

function liveCommandFor(name: "/resources" | "/prompts", action: ChatMcpLiveAction, json: boolean): string {
  const suffix = json ? " --json" : "";
  if (action.type === "read") {
    return `${name} read ${action.uri}${action.server !== undefined ? ` --server ${action.server}` : ""} --live${suffix}`;
  }
  if (action.type === "get") {
    const argFlags = action.args !== undefined
      ? Object.entries(action.args).map(([key, value]) => ` --arg ${key}=${String(value)}`).join("")
      : "";
    return `${name} get ${action.name}${action.server !== undefined ? ` --server ${action.server}` : ""}${argFlags} --live${suffix}`;
  }
  return `${name} --live${suffix}`;
}

function truncatePreview(value: string): { readonly preview: string; readonly truncated: boolean } {
  const limit = 4000;
  if (value.length <= limit) {
    return { preview: value, truncated: false };
  }
  return { preview: value.slice(0, limit), truncated: true };
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function formatToolsArgumentError(line: string, reason: string, json: boolean): string {
  const input = line.trim();
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input,
        token: "/tools",
        reason: "invalid-arguments",
        detail: reason,
        next: {
          help: "/help tools",
	          examples: [
	            "/tools search --json",
	            "/tools --mcp --json",
	            "/tools --risk low --read-only --json",
	            "/tools --risk high --acts --json"
	          ]
	        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: /tools ${reason}.`,
	    "  Try: /tools [query] [--mcp|--builtin] [--risk <tier>] [--read-only|--readonly|--writes|--acts] [--json]",
    "  Search: /help tools",
    ""
  ].join("\n");
}

function formatCapabilityArgumentError(token: string, args: string, json: boolean): string {
  const helpToken = token.slice(1);
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${token} ${args}` : token,
        token,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} accepts only --json.`,
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    `  Try: ${token} --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
