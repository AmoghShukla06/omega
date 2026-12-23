import type { SearchableTool, ToolDefinition, ToolSearchToolOptions } from "@omega/core";

/**
 * The chat TOOL SURFACE: which registered tools the main chat model is SHOWN on a request.
 *
 * Every registered tool stays executable — the runtime's own callable-name check reads the full
 * agent inventory, never this set. What changes is what a request carries. The default `core`
 * surface sends the coding and research tools plus anything the operator enabled (MCP servers,
 * forged tools); the remaining organ tools (browser, task trees, background lanes, society, status
 * organs, document extractors, scheduling) are deferred until the model finds them with
 * `tool_search`, a route requires them, or the conversation already used them
 * (`deferred-tools-provider.ts`). Media transcript retrieval is also deferred and loads when a YouTube/audio URL appears.
 *
 * Measured before this existed: a one-line bug fix sent a 37,991-char system prompt and 64 tool
 * schemas (63,686 chars), and gpt-6-luna answered it by calling `run_task_tree` and
 * `safety_status`. `OMEGA_CHAT_TOOL_SURFACE=full` restores that previous surface.
 */
export const CHAT_TOOL_SURFACE_ENV = "OMEGA_CHAT_TOOL_SURFACE" as const;

export type ChatToolSurfaceMode = "core" | "lean" | "full";

export interface ChatToolSurface {
  readonly mode: ChatToolSurfaceMode;
  /**
   * Registered tools withheld from the model until loaded. Always empty in `full` mode. Names that
   * are not in this set — MCP tools, forged tools, runtime-reserved tools, tools registered after
   * startup — are never withheld.
   */
  readonly deferred: ReadonlySet<string>;
  /**
   * MCP tools seen in this session ({@link updateMcpToolDeferral}). Their servers join and leave while the chat is
   * open, so an agent without one of them was not narrowed on purpose.
   */
  readonly mcpToolNames?: ReadonlySet<string>;
  /** Why this mode was chosen, for receipts and tests. */
  readonly reason: string;
}

/**
 * Core coding and research tools, always sent on the default surface. `fetch_url` is sent only when
 * `web_fetch` is absent (they read the same pages); `terminal_exec` is sent only when `shell` is
 * absent (they run the same commands); `view_image` exists only when the provider can see images,
 * and is core when it does.
 */
export const CHAT_CORE_TOOL_NAMES: readonly string[] = Object.freeze([
  "file_read",
  "file_list",
  "find_files",
  "grep",
  "file_write",
  "edit_file",
  "file_delete",
  "file_move",
  "shell",
  "shell_output",
  "shell_kill",
  "terminal_exec",
  "web_search",
  "web_fetch",
  "fetch_url",
  "create_visualization",
  "remember",
  "recall",
  "tool_search",
  "view_image",
]);

/** The task-tree / background / society organ, loaded as one unit once a route or call engages it. */
export const CHAT_ORGANISM_FAMILY_TOOL_NAMES: readonly string[] = Object.freeze([
  "plan_task_tree",
  "dispatch_task_tree",
  "run_task_tree",
  "drive_task_tree",
  "advance_task_tree",
  "inspect_task_tree",
  "task_tree_receipts",
  "continue_task_tree",
  "run_task_tree_direct",
  "run_task_tree_elastic",
  "run_task_tree_society",
  "start_background_task",
  "continue_background_task",
  "inspect_background_tasks",
  "request_background_merge",
  "delegate_to_society",
  "organism_status",
  "workflow_status",
  "schedule_task",
]);

/**
 * Calling one of these means the conversation is running organism work, so the whole family loads.
 * Read-only inspection (`workflow_status`, `inspect_task_tree`, ...) and `schedule_task` do not: a
 * status question must not pull ~17K chars of task-tree schemas into every later request.
 */
const CHAT_ORGANISM_ACTION_TOOLS = new Set([
  "plan_task_tree",
  "dispatch_task_tree",
  "run_task_tree",
  "drive_task_tree",
  "advance_task_tree",
  "continue_task_tree",
  "run_task_tree_direct",
  "run_task_tree_elastic",
  "run_task_tree_society",
  "start_background_task",
  "continue_background_task",
  "request_background_merge",
  "delegate_to_society",
]);

/**
 * Foreground controls excluded from every background lane. Task-tree execution tools can launch lanes,
 * retry failed nodes, or write durable node artifacts. Merge review belongs to the foreground turn
 * that records the resulting edits. Scheduling and society delegation can use foreground execution
 * or bindings. Forge controls run model-written code and can change the shared tool registry.
 * Planning and inspection do not confer these capabilities.
 */
export const CHAT_LANE_WITHHELD_TOOL_NAMES: readonly string[] = Object.freeze([
  "start_background_task",
  "continue_background_task",
  "dispatch_task_tree",
  "run_task_tree",
  "drive_task_tree",
  "continue_task_tree",
  "advance_task_tree",
  "run_task_tree_direct",
  "run_task_tree_elastic",
  "run_task_tree_society",
  "request_background_merge",
  "schedule_task",
  "delegate_to_society",
  "forge_tool",
  "improve_tool",
]);

const CHAT_LANE_WITHHELD_TOOL_NAME_SET = new Set(CHAT_LANE_WITHHELD_TOOL_NAMES);

/** Build the worktree and artifact-only agent inventories without foreground task and merge controls. */
export function chatLaneTools<T extends Pick<ToolDefinition, "name">>(tools: readonly T[]): T[] {
  return tools.filter((tool) => !CHAT_LANE_WITHHELD_TOOL_NAME_SET.has(tool.name));
}

export function isChatOrganismActionTool(name: string): boolean {
  return CHAT_ORGANISM_ACTION_TOOLS.has(name);
}

export function isChatBrowserFamilyTool(name: string): boolean {
  return name.startsWith("browser_");
}

/**
 * Minimal-entropy headless engineering tool surface (`mode: "lean"`): exposes only the orthogonal
 * shell & file-editing primitives (matching minimal-entropy ACI findings where reducing turn-1 schema
 * overhead from ~6K to ~1.8K tokens cuts per-call reasoning tax and timeout rates cleanly).
 * All other registered tools remain executable if invoked or explicitly opted in via `OMEGA_CHAT_TOOL_SURFACE=core|full`.
 */
export const CHAT_LEAN_TOOL_NAMES: readonly string[] = Object.freeze([
  "shell",
  "shell_output",
  "shell_kill",
  "terminal_exec",
  "file_read",
  "file_write",
  "edit_file",
  "file_list",
  "grep",
  "find_files",
  "view_image",
  "web_search",
  "web_fetch",
  "create_visualization",
  // a headless one-shot turn that asks to remember or correct a fact must be able to store
  // it; without these the model tried file writes the REDUCED-trust run refuses.
  "remember",
  "recall",
]);

export function resolveChatToolSurfaceMode(
  env: Readonly<Record<string, string | undefined>>,
): ChatToolSurfaceMode {
  const raw = env[CHAT_TOOL_SURFACE_ENV]?.trim().toLowerCase();
  if (raw === "full") return "full";
  if (raw === "lean") return "lean";
  return "core";
}

export interface ResolveChatToolSurfaceInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The registered chat tool inventory the agent is built with. */
  readonly tools: readonly Pick<ToolDefinition, "name">[];
  /** Tools the operator enabled explicitly (MCP servers, forged tools, simulator fixtures). */
  readonly alwaysVisibleToolNames?: Iterable<string>;
  /**
   * True for non-interactive one-shot headless invocations (`omega chat "<prompt>"`), which default
   * to the minimal-entropy `"lean"` engineering surface unless `OMEGA_CHAT_TOOL_SURFACE=core|full`.
   */
  readonly oneShot?: boolean;
  /**
   * Set when the assembly must keep its exact inventory: Terminal-Bench release and benchmark hard
   * isolation publish that inventory in receipts and parity attestations.
   */
  readonly exactInventoryReason?: string;
}

export function resolveChatToolSurface(input: ResolveChatToolSurfaceInput): ChatToolSurface {
  if (input.exactInventoryReason !== undefined) {
    return { mode: "full", deferred: new Set(), reason: input.exactInventoryReason };
  }
  const explicit = input.env[CHAT_TOOL_SURFACE_ENV]?.trim().toLowerCase();
  if (explicit === "full") {
    return { mode: "full", deferred: new Set(), reason: `${CHAT_TOOL_SURFACE_ENV}=full` };
  }
  const names = new Set(input.tools.map((tool) => tool.name));
  const useLean = explicit === "lean" || (input.oneShot === true && explicit !== "core");
  const baseTools = useLean ? CHAT_LEAN_TOOL_NAMES : CHAT_CORE_TOOL_NAMES;
  const visible = new Set<string>([...baseTools, ...(input.alwaysVisibleToolNames ?? [])]);
  if (names.has("web_fetch")) visible.delete("fetch_url");
  if (names.has("shell")) visible.delete("terminal_exec");
  const deferred = new Set([...names].filter((name) => !visible.has(name)));
  return {
    mode: useLean ? "lean" : "core",
    deferred,
    mcpToolNames: new Set<string>(),
    reason: useLean ? "minimal-entropy headless engineering surface" : "default core coding surface"
  };
}

/**
 * MCP servers joined or left the open chat: withhold the tools the new smart-routing plan defers and show the other
 * loaded ones. `mcpToolNames` are the ones loaded now.
 */
export function updateMcpToolDeferral(
  surface: ChatToolSurface,
  mcpToolNames: Iterable<string>,
  plan: { readonly active: boolean; readonly deferredToolNames: readonly string[] } | undefined,
): void {
  if (surface.mode === "full" || surface.mcpToolNames === undefined) return;
  const deferred = surface.deferred as Set<string>;
  const known = surface.mcpToolNames as Set<string>;
  for (const name of mcpToolNames) known.add(name);
  for (const name of known) deferred.delete(name);
  if (plan?.active === true) for (const name of plan.deferredToolNames) deferred.add(name);
}

/** Tools the model is shown by default on this surface. */
export function chatToolSurfaceVisibleTools<T extends Pick<ToolDefinition, "name">>(
  surface: ChatToolSurface,
  tools: readonly T[],
): T[] {
  return tools.filter((tool) => !surface.deferred.has(tool.name));
}

/**
 * The chat `tool_search` copy. Worded to be true on both surfaces: on `full` every match is already
 * callable, on `core` a deferred match becomes callable on the next step.
 */
export const CHAT_TOOL_SEARCH_OPTIONS: ToolSearchToolOptions = Object.freeze({
  description:
    "Find and load tools by capability. Returns up to 5 matches (pass `limit` for more), each with its full " +
    "definition: name, description and input schema. A match that is not yet in your tool list becomes " +
    "callable on your next step. Pass `names` to load exact tools you already know by name.",
  defaultLimit: 5,
});

/** A `tool_search` index entry for a chat tool: name, description and input schema. */
export function searchableChatTool(tool: Pick<ToolDefinition, "name" | "description" | "inputSchema">): SearchableTool {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}
