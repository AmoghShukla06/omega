/**
 * W2-07 — per-tool selection for one MCP server, as PURE logic: risk-graded checklist defaults
 * (read-only tools pre-checked, mutating/unknown tools start off and stay approval-gated when on),
 * the `server:tool` toggle notation, the `enabledTools`/`disabledTools` config shape the bridge
 * enforces, and the token-delta receipt copy for a selection change.
 *
 * Risk grading mirrors the existing classifier's verb heuristics (core `mcp.ts`
 * `mcpToolPermissions` uses the destructive-verb set `write|delete|remove|move|patch|edit|upload|
 * create|mutate|update` over declared tool text) so it is computed for ANY server from what the
 * server itself reports — no hand-curated manifest. Grading is conservative and three-valued:
 * only a positive read-verb match with no mutating verb grades "read-only"; a mutating verb wins
 * over everything; a name with neither signal is "unknown" and defaults OFF like mutating (we
 * never pre-check a tool we cannot honestly call read-only).
 *
 * Token figures reuse the W1-01 context-ledger chars/4 estimator and are estimates by
 * construction — every formatter labels them `~`.
 */
import { estimateTextTokens } from "./tui/context-ledger.js";

/** Conservative three-way risk grade computed from a tool's declared name. */
export type McpToolRiskGrade = "read-only" | "mutating" | "unknown";

/** The per-server selection slice stored in config (`ChatMcpServerConfig.enabledTools/disabledTools`). */
export interface McpToolSelectionConfig {
  /** Allowlist: when present, ONLY these raw server-reported tool names bridge. */
  readonly enabledTools?: readonly string[];
  /** Blocklist: these raw tool names never bridge (wins over `enabledTools`). */
  readonly disabledTools?: readonly string[];
}

/** One row of the `/mcp add … select` checklist. */
export interface McpToolChecklistItem {
  /** Raw tool name exactly as the server reported it (what config stores). */
  readonly tool: string;
  readonly grade: McpToolRiskGrade;
  readonly checked: boolean;
}

// Mirrors core mcp.ts `mcpToolPermissions` destructive-verb set (READ-ONLY package — duplicated
// here with this pointer), extended with unambiguous side-effect verbs common in MCP tool names.
const MUTATING_VERBS = new Set([
  // core's destructive set, verbatim:
  "write", "delete", "remove", "move", "patch", "edit", "upload", "create", "mutate", "update",
  // unambiguous side-effect extensions:
  "send", "set", "post", "put", "insert", "add", "apply", "submit", "cancel", "revoke", "grant",
  "approve", "reject", "assign", "publish", "deploy", "install", "uninstall", "push", "merge",
  "execute", "exec", "run", "start", "stop", "restart", "kill", "clear", "reset", "archive",
  "unarchive", "restore", "transfer", "pay", "purchase", "buy", "order", "schedule", "invite",
  "subscribe", "unsubscribe", "save", "store", "register", "unregister", "rename", "duplicate",
  "dismiss", "label", "unlabel", "mark", "complete", "respond", "reply", "close", "trash",
  "enable", "disable", "toggle", "navigate", "click", "type", "fill", "press", "drag", "drop",
  "login", "logout", "authenticate", "spawn", "copy"
]);

const READ_VERBS = new Set([
  "get", "list", "read", "search", "find", "query", "fetch", "retrieve", "describe", "show",
  "view", "inspect", "check", "status", "count", "lookup", "browse", "history", "preview",
  "whoami", "watch", "doc", "docs", "help", "info", "metadata", "summary", "overview", "peek",
  "stat", "stats", "explore", "compare", "diff", "validate", "verify", "test", "ping", "probe"
]);

/** Split a tool name into lowercase word tokens: `getPageText` / `get_page-text` → get,page,text. */
export function splitMcpToolNameTokens(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);
}

/**
 * Grade one tool by its declared name. A mutating verb anywhere wins (`get_or_create_page` is
 * mutating); otherwise a read verb grades read-only; otherwise "unknown" — never pre-checked.
 */
export function gradeMcpToolName(name: string): McpToolRiskGrade {
  const tokens = splitMcpToolNameTokens(name);
  if (tokens.some((token) => MUTATING_VERBS.has(token))) {
    return "mutating";
  }
  if (tokens.some((token) => READ_VERBS.has(token))) {
    return "read-only";
  }
  return "unknown";
}

const sameTool = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Whether a raw server-reported tool name bridges under a selection. Semantics (enforced by the
 * bridge at load time): `disabledTools` wins; a present `enabledTools` is a strict allowlist
 * (present-but-empty = nothing bridges); no selection fields = everything bridges. Names match
 * case-insensitively so hand-edited config casing can't silently re-enable a tool.
 */
export function isMcpToolSelected(selection: McpToolSelectionConfig, rawToolName: string): boolean {
  if (selection.disabledTools?.some((tool) => sameTool(tool, rawToolName)) === true) {
    return false;
  }
  if (selection.enabledTools !== undefined) {
    return selection.enabledTools.some((tool) => sameTool(tool, rawToolName));
  }
  return true;
}

/** True when the config slice actually constrains tools (either selection field present). */
export function hasMcpToolSelection(selection: McpToolSelectionConfig): boolean {
  return selection.enabledTools !== undefined || selection.disabledTools !== undefined;
}

/**
 * Build the checklist for a probed tool list. With an existing selection the checkboxes mirror
 * what the bridge would actually load (truth over defaults); otherwise risk-graded defaults:
 * read-only on, mutating/unknown off.
 */
export function buildMcpToolChecklist(
  toolNames: readonly string[],
  existing?: McpToolSelectionConfig
): McpToolChecklistItem[] {
  const constrained = existing !== undefined && hasMcpToolSelection(existing);
  return toolNames.map((tool) => {
    const grade = gradeMcpToolName(tool);
    const checked = constrained ? isMcpToolSelected(existing, tool) : grade === "read-only";
    return { tool, grade, checked };
  });
}

/** Flip one row (out-of-range index is a no-op — checklists never throw mid-keystroke). */
export function toggleMcpChecklistItem(
  items: readonly McpToolChecklistItem[],
  index: number
): McpToolChecklistItem[] {
  return items.map((item, i) => (i === index ? { ...item, checked: !item.checked } : item));
}

/** Set every row on or off (`a` / `n` in the checklist). */
export function setAllMcpChecklistItems(
  items: readonly McpToolChecklistItem[],
  checked: boolean
): McpToolChecklistItem[] {
  return items.map((item) => (item.checked === checked ? item : { ...item, checked }));
}

/** Back to risk-graded defaults (`r` in the checklist): read-only on, everything else off. */
export function resetMcpChecklistToRiskDefaults(
  items: readonly McpToolChecklistItem[]
): McpToolChecklistItem[] {
  return items.map((item) => ({ ...item, checked: item.grade === "read-only" }));
}

const sortTools = (tools: readonly string[]): string[] =>
  [...tools].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

/**
 * Config shape for a confirmed checklist, in the mode the server already uses. An allowlist stays an
 * allowlist (`enabledTools` = checked rows), so a tool the server adds later still stays off. Otherwise
 * all rows on → `{}` (no restriction) and the UNCHECKED rows become `disabledTools`, a readable diff of
 * what the user turned off. Configured names the probe did not report are kept either way.
 */
export function selectionFromMcpChecklist(
  items: readonly McpToolChecklistItem[],
  existing: McpToolSelectionConfig = {}
): McpToolSelectionConfig {
  const listed = new Set(items.map((item) => item.tool));
  const unlisted = (tools: readonly string[] | undefined): string[] => (tools ?? []).filter((tool) => !listed.has(tool));
  if (existing.enabledTools !== undefined) {
    const on = items.filter((item) => item.checked).map((item) => item.tool);
    return { enabledTools: sortTools([...on, ...unlisted(existing.enabledTools)]) };
  }
  const off = [...items.filter((item) => !item.checked).map((item) => item.tool), ...unlisted(existing.disabledTools)];
  return off.length === 0 ? {} : { disabledTools: sortTools(off) };
}

/** True when two selections bridge the same tools in the same mode (list order aside). */
export function sameMcpToolSelection(a: McpToolSelectionConfig, b: McpToolSelectionConfig): boolean {
  const same = (x: readonly string[] | undefined, y: readonly string[] | undefined): boolean => {
    if (x === undefined || y === undefined) return x === y;
    const left = sortTools(x), right = sortTools(y);
    return left.length === right.length && left.every((tool, index) => tool === right[index]);
  };
  return same(a.enabledTools, b.enabledTools) && same(a.disabledTools, b.disabledTools);
}

/** A parsed `server:tool` reference (`notion:create-page`). */
export interface McpServerToolRef {
  readonly server: string;
  readonly tool: string;
}

/**
 * Parse the `server:tool` toggle notation. Splits at the FIRST colon (tool names may themselves
 * contain colons); either side empty → undefined (not a per-tool reference).
 */
export function parseMcpServerToolRef(ref: string): McpServerToolRef | undefined {
  const at = ref.indexOf(":");
  if (at <= 0) {
    return undefined;
  }
  const server = ref.slice(0, at).trim();
  const tool = ref.slice(at + 1).trim();
  return server.length > 0 && tool.length > 0 ? { server, tool } : undefined;
}

export function formatMcpServerToolRef(server: string, tool: string): string {
  return `${server}:${tool}`;
}

/** What a per-tool toggle did to the selection slice (changed=false → already in that state). */
export interface McpToolToggleResult {
  readonly selection: McpToolSelectionConfig;
  readonly changed: boolean;
}

/**
 * Apply one `server:tool` toggle to a selection slice. Disable adds to `disabledTools` and drops
 * the tool from any allowlist; enable removes it from `disabledTools` and (in allowlist mode)
 * adds it to `enabledTools`. Empty `disabledTools` is omitted; an emptied allowlist is KEPT
 * (`enabledTools: []` still means "nothing bridges" — dropping it would flip to "everything").
 */
export function applyMcpToolToggle(
  selection: McpToolSelectionConfig,
  toolName: string,
  enable: boolean
): McpToolToggleResult {
  const already = isMcpToolSelected(selection, toolName) === enable;
  if (already) {
    return { selection, changed: false };
  }
  const disabled = (selection.disabledTools ?? []).filter((tool) => !sameTool(tool, toolName));
  if (!enable) {
    disabled.push(toolName);
  }
  const enabledBase = selection.enabledTools?.filter((tool) => !sameTool(tool, toolName));
  const enabled = enabledBase === undefined ? undefined : enable ? [...enabledBase, toolName] : enabledBase;
  return {
    changed: true,
    selection: {
      ...(enabled !== undefined ? { enabledTools: sortTools(enabled) } : {}),
      ...(disabled.length > 0 ? { disabledTools: sortTools(disabled) } : {})
    }
  };
}

/**
 * Chars/4 estimate applied when only a NAME is known (probe lists): the median bridged MCP tool
 * carries a description + JSON input schema of a few hundred chars once serialized into the
 * prompt. Deliberately a round, documented average — always surfaced with a `~` label.
 */
export const MCP_TOOL_NAME_ONLY_SCHEMA_TOKENS = 110;

/**
 * Estimated prompt tokens ONE tool's schema costs per turn. With a real definition (bridged
 * `ToolDefinition`) the serialized name+description+schema is measured chars/4; a name-only probe
 * row falls back to the documented average plus the name itself.
 */
export function estimateMcpToolSchemaTokens(tool: {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}): number {
  if (tool.description === undefined && tool.inputSchema === undefined) {
    return estimateTextTokens(tool.name) + MCP_TOOL_NAME_ONLY_SCHEMA_TOKENS;
  }
  return estimateTextTokens(
    JSON.stringify({ name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema ?? {} })
  );
}

/**
 * Token delta of a selection CHANGE: tokens the after-set costs minus the before-set. Positive =
 * the next turn's prompt grows; negative = shrinks. `tokensFor` supplies per-tool figures (real
 * schema sizes when bridged, name-only estimates at probe time).
 */
export function mcpToolSelectionTokenDelta(
  beforeChecked: readonly string[],
  afterChecked: readonly string[],
  tokensFor: (tool: string) => number
): number {
  const sum = (tools: readonly string[]): number => tools.reduce((acc, tool) => acc + tokensFor(tool), 0);
  return sum(afterChecked) - sum(beforeChecked);
}

/** Compact token display mirroring the HUD's fmtTokens rules (kept local: this module is pure). */
export function formatMcpTokenCount(n: number): string {
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(abs));
  if (abs < 1_000_000) return `${(abs / 1000).toFixed(abs < 10_000 ? 1 : 0)}k`;
  return `${(abs / 1_000_000).toFixed(1)}M`;
}

/** `~+1.2k tokens of tool schemas next turn` / `~-480 …` / `no change in tool-schema tokens`. */
export function formatMcpTokenDelta(delta: number): string {
  if (delta === 0) {
    return "no change in tool-schema tokens";
  }
  const sign = delta > 0 ? "+" : "-";
  return `~${sign}${formatMcpTokenCount(delta)} tokens of tool schemas next turn`;
}

/** Input for the selection-change receipt (counts + the token delta of the change). */
export interface McpToolSelectionReceiptInput {
  readonly server: string;
  readonly totalCount: number;
  readonly checkedCount: number;
  readonly tokenDelta: number;
}

/**
 * The receipt printed when a per-tool selection is saved. Every figure is derived from the actual
 * change: `✓ "notion" tools: 8 of 12 on (4 off) · ~-480 tokens of tool schemas next turn`.
 */
export function formatMcpToolSelectionReceipt(input: McpToolSelectionReceiptInput): string {
  const off = Math.max(0, input.totalCount - input.checkedCount);
  const offNote = off > 0 ? ` (${off} off)` : "";
  return `✓ "${input.server}" tools: ${input.checkedCount} of ${input.totalCount} on${offNote} · ${formatMcpTokenDelta(input.tokenDelta)}`;
}

/**
 * Omega MCP v3.1 Smart Tool Routing threshold: once connected MCP servers expose more than 12
 * tools, progressive `deferLoading` / `tool_search` routing engages automatically (unless opted
 * out via `deferLoading: false` on a server or `mcpDeferLoading: false` in chat config).
 */
export const MCP_SMART_ROUTING_TOOL_THRESHOLD = 12;

export interface McpSmartRoutingServerHint {
  readonly name: string;
  readonly deferLoading?: boolean | readonly string[];
}

export interface McpSmartRoutingToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export interface McpSmartRoutingPlan {
  readonly active: boolean;
  readonly threshold: number;
  readonly totalMcpTools: number;
  readonly eagerToolNames: readonly string[];
  readonly deferredToolNames: readonly string[];
  readonly eagerCount: number;
  readonly deferredCount: number;
  readonly fullSchemaTokens: number;
  readonly eagerSchemaTokens: number;
  readonly savedTokens: number;
  readonly savingsPct: number;
  readonly reason: string;
  readonly receipt: string;
}

function normalizedServerPrefix(serverName: string): string {
  return `${serverName.replace(/[^A-Za-z0-9_.-]/g, "_")}_`;
}

export function formatMcpSmartRoutingReceipt(plan: Omit<McpSmartRoutingPlan, "receipt">): string {
  if (!plan.active) {
    return `smart routing ${plan.reason} (${plan.totalMcpTools}/${plan.threshold} MCP tools eager)`;
  }
  return `smart routing on (deferLoading via tool_search) · ${plan.deferredCount}/${plan.totalMcpTools} MCP tools deferred · ~${formatMcpTokenCount(plan.savedTokens)} tokens saved (-${plan.savingsPct}% prompt schema tokens)`;
}

/**
 * Compute the Omega MCP v3.1 progressive `deferLoading` / `tool_search` routing plan for bridged
 * MCP tools. Pure over the bridged tool definitions and server config so startup, `/mcp`, `/status`,
 * and TUI self-awareness always report identical counts and estimated token savings.
 */
export function computeMcpSmartRoutingPlan(input: {
  readonly mcpTools: readonly McpSmartRoutingToolDescriptor[];
  readonly servers?: readonly McpSmartRoutingServerHint[];
  readonly configDeferLoading?: boolean;
  readonly hasToolSearch?: boolean;
  readonly threshold?: number;
}): McpSmartRoutingPlan {
  const threshold = Math.max(1, input.threshold ?? MCP_SMART_ROUTING_TOOL_THRESHOLD);
  const totalMcpTools = input.mcpTools.length;
  const tokenByName = new Map<string, number>();
  let fullSchemaTokens = 0;
  for (const tool of input.mcpTools) {
    const tokens = estimateMcpToolSchemaTokens(tool);
    tokenByName.set(tool.name, tokens);
    fullSchemaTokens += tokens;
  }

  const buildPlan = (
    active: boolean,
    eagerToolNames: readonly string[],
    deferredToolNames: readonly string[],
    reason: string
  ): McpSmartRoutingPlan => {
    const eagerSchemaTokens = eagerToolNames.reduce((acc, name) => acc + (tokenByName.get(name) ?? 0), 0);
    const savedTokens = Math.max(0, fullSchemaTokens - eagerSchemaTokens);
    const savingsPct = fullSchemaTokens > 0 ? Math.round((savedTokens / fullSchemaTokens) * 100) : 0;
    const base = {
      active,
      threshold,
      totalMcpTools,
      eagerToolNames,
      deferredToolNames,
      eagerCount: eagerToolNames.length,
      deferredCount: deferredToolNames.length,
      fullSchemaTokens,
      eagerSchemaTokens,
      savedTokens,
      savingsPct,
      reason
    };
    return {
      ...base,
      receipt: formatMcpSmartRoutingReceipt(base)
    };
  };

  const allNames = input.mcpTools.map((t) => t.name);
  if (totalMcpTools === 0) {
    return buildPlan(false, [], [], "idle");
  }
  if (input.hasToolSearch === false) {
    return buildPlan(false, allNames, [], "off (tool_search unavailable)");
  }
  if (input.configDeferLoading === false) {
    return buildPlan(false, allNames, [], "off (mcpDeferLoading: false)");
  }

  const servers = input.servers ?? [];
  const eagerPrefixes = new Set(
    servers
      .filter((s) => Object.hasOwn(s, "deferLoading") && s.deferLoading === false)
      .map((s) => normalizedServerPrefix(s.name).toLowerCase())
  );
  const forcedDeferPrefixes = new Set(
    servers
      .filter((s) => Object.hasOwn(s, "deferLoading") && s.deferLoading === true)
      .map((s) => normalizedServerPrefix(s.name).toLowerCase())
  );

  const overThreshold = totalMcpTools > threshold;
  const hasExplicitDefer = forcedDeferPrefixes.size > 0;
  if (!overThreshold && !hasExplicitDefer) {
    return buildPlan(false, allNames, [], "standby");
  }

  const eagerToolNames: string[] = [];
  const deferredToolNames: string[] = [];
  for (const tool of input.mcpTools) {
    const lower = tool.name.toLowerCase();
    const explicitlyEager = [...eagerPrefixes].some((prefix) => lower.startsWith(prefix));
    if (explicitlyEager) {
      eagerToolNames.push(tool.name);
      continue;
    }
    const explicitlyDeferred = [...forcedDeferPrefixes].some((prefix) => lower.startsWith(prefix));
    if (overThreshold || explicitlyDeferred) {
      deferredToolNames.push(tool.name);
    } else {
      eagerToolNames.push(tool.name);
    }
  }

  if (deferredToolNames.length === 0) {
    return buildPlan(false, eagerToolNames, [], "off (all servers set deferLoading: false)");
  }

  return buildPlan(
    true,
    eagerToolNames,
    deferredToolNames,
    overThreshold
      ? `auto-enabled (${totalMcpTools} MCP tools > ${threshold} threshold)`
      : "enabled by server deferLoading: true"
  );
}

/**
 * Select the operator-enabled tools that should stay on the default chat surface. MCP routing
 * already supplies its explicit eager set; persisted forged tools join that same budget and are
 * withheld when the combined external catalog is larger than the smart-routing threshold.
 */
export function chatSurfaceOperatorToolNames(input: {
  readonly mcpToolNames: readonly string[];
  readonly forgedToolNames: readonly string[];
  readonly smartRouting?: Pick<McpSmartRoutingPlan, "active" | "eagerToolNames">;
  readonly threshold?: number;
}): string[] {
  const threshold = Math.max(1, input.threshold ?? MCP_SMART_ROUTING_TOOL_THRESHOLD);
  const externalCount = input.mcpToolNames.length + input.forgedToolNames.length;
  const largeCatalog = externalCount > threshold;
  const mcpToolNames = input.smartRouting?.active === true
    ? input.smartRouting.eagerToolNames
    : input.mcpToolNames;
  const forgedToolNames = largeCatalog ? [] : input.forgedToolNames;
  return [...mcpToolNames, ...forgedToolNames];
}
