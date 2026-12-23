/**
 * What a folder brings with it: the project items Omega reads from a directory, listed for the trust card, the
 * `omega permissions trust-directory` question and `omega permissions trust-directory status`.
 *
 * Every group comes from the discovery code its loader runs, not from a scanner of its own:
 *
 *   - instruction files: `discoverInstructionFiles` (project-instructions.ts), over the layered loader the chat builds
 *     the prompt with (`loadInstructionFiles`, instruction-files.ts). It names the files a trusted directory loads, with
 *     the loader's own checks before a read, so a file the loader refuses (one linked outside the folder) is left out
 *     of the list as it is left out of the prompt. It opens no file, so what only a file's text decides (an empty
 *     file, a rule's scope) is not checked; that function names those limits.
 *   - skills: `listWithheldProjectSkillFiles` (skill-files.ts), over the same project roots `discoverSkillFiles` reads.
 *     It names each skill by its folder and does not open a SKILL.md.
 *   - MCP servers: `pickChatConfig` over the project chat config (`projectChatConfigPath`), the parser and validation
 *     the config loader applies. `mergeChatConfigs` drops project servers in every posture; the group says so.
 *   - hooks: Omega reads no hook settings from a folder (no loader exists), so the group is empty and says why.
 *   - approval settings: the project's saved approval rules (`loadApprovalRules`, approval-rules.ts) with whether
 *     they verify under this machine's key, and the keys of the project chat config that ask to loosen a user floor.
 *   - tools: workspace agents (`loadWorkspaceSubagents`), repository slash commands (`discoverExtensionCommands`),
 *     saved workflows (`loadSavedWorkflows`), forged tools (`readChatForgedToolNames`) and the scheduled-task store
 *     (`resolveScheduledTaskStorePath`). The agent and workflow loaders read nothing in a folder that runs reduced, so
 *     there the group says so instead of naming them.
 *   - models and providers: the project's `.omega/models.json` (`projectProviderEntries`, model-registry-overlay.ts). Listed
 *     first, only when the file exists, and every provider in full with where it connects and the variables it sends.
 *   - instruction files also name the project chat config's `setup.projectInstructions`, which the prompt builder adds.
 *
 * The inventory holds names and paths only. No file content, no MCP command, argument, header or env value, and no
 * rule pattern leaves this module. Each name is cut to printable characters before it reaches a terminal, since a
 * folder or server name is text the repository chose.
 */
import { loadModelRegistry } from "../connect/model-registry-overlay.js";
import { PROJECT_PROVIDER_UNCONFIRMED, projectProviderEntries, projectProviderLine, unconfirmedProjectProviders, type ProjectProviderEntry } from "../connect/project-provider-boundary.js";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { approvalRulesPath, loadApprovalRules } from "./approval-rules.js";
import { pickChatConfig, projectChatConfigPath, readJsonFileSafely, type ChatConfig } from "./config.js";
import { discoverInstructionFiles } from "./project-instructions.js";
import { parseLifecycleHooksConfig } from "./lifecycle-hooks.js";
import { listWithheldProjectSkillFiles } from "./skill-files.js";
import { discoverExtensionCommands } from "../chat-slash-registry.js";
import { readChatForgedToolNames, resolveChatForgedToolStorePath } from "./chat-forge-wiring.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { loadSavedWorkflows } from "./saved-workflows.js";
import { resolveScheduledTaskStorePath } from "./scheduler-store.js";
import { loadWorkspaceSubagents } from "./workspace-subagents.js";

export type DirectoryTrustInventoryKind = "models" | "instructions" | "skills" | "mcpServers" | "hooks" | "approvalSettings" | "tools";

export interface DirectoryTrustInventoryGroup {
  readonly kind: DirectoryTrustInventoryKind;
  /** Plural label, such as `instruction files`. */
  readonly label: string;
  /** Names or workspace-relative paths, sanitized for a terminal: no file contents and no values. */
  readonly items: readonly string[];
  /** One clause about the group, such as why MCP servers declared here do not start. */
  readonly note?: string;
  /** Every item is shown, whatever their number and length: an address left out of a trust question was not asked about. */
  readonly full?: true;
}

export interface DirectoryTrustInventory {
  /** The directory the inventory was read from, as given (resolved). */
  readonly directory: string;
  /** The project's models.json when there is one, then every other kind, in this order: instructions, skills, MCP servers, hooks, approval settings, tools. */
  readonly groups: readonly DirectoryTrustInventoryGroup[];
  /** Items over every group. */
  readonly total: number;
  /** The providers the models group lists: what a `trusted` answer to this list confirms. Absent when there are none. */
  readonly providers?: readonly ProjectProviderEntry[];
}

/** Items a line shows per group before it says how many more there are. */
export const TRUST_INVENTORY_ITEMS_SHOWN = 6;
/** Longest name a line shows; a longer one is cut with an ellipsis. */
const MAX_ITEM_CHARS = 64;

/** The note on the MCP group: project servers are read for this list and not started (`mergeChatConfigs`). */
export const TRUST_INVENTORY_MCP_NOTE = "declared here; Omega starts MCP servers from your user config only";
/** The note on the tools group where the folder runs reduced: the agent and workflow loaders read nothing there. */
export const TRUST_INVENTORY_REDUCED_TOOLS_NOTE = "this folder runs reduced, so its workspace agents and saved workflows are not read or listed";
/** The note on the hooks group when no project hooks exist in `.omega/hooks.json`. */
export const TRUST_INVENTORY_HOOKS_NOTE = "no workspace hooks configured in .omega/hooks.json";
/** The note on the hooks group when `.omega/hooks.json` declares lifecycle hooks that will run after trust. */
export const TRUST_INVENTORY_HOOKS_ACTIVE_NOTE = "workspace hooks in .omega/hooks.json execute after you trust this folder";

function inspectProjectHooksForTrustInventory(workspaceRoot: string): { readonly items: readonly string[]; readonly note: string } {
  const hooksFile = path.join(workspaceRoot, ".omega", "hooks.json");
  if (!safely(() => existsSync(hooksFile), false)) {
    return { items: [], note: TRUST_INVENTORY_HOOKS_NOTE };
  }
  try {
    const resolvedRoot = realpathSync(workspaceRoot);
    const stat = lstatSync(hooksFile);
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      return { items: [".omega/hooks.json (invalid)"], note: "workspace .omega/hooks.json is not a regular file (ignored)" };
    }
    const resolvedHooks = realpathSync(hooksFile);
    if (resolvedHooks !== resolvedRoot && !resolvedHooks.startsWith(`${resolvedRoot}${path.sep}`)) {
      return { items: [".omega/hooks.json (outside workspace)"], note: "workspace .omega/hooks.json resolves outside this folder (refused)" };
    }
    const raw = JSON.parse(readFileSync(resolvedHooks, "utf8")) as unknown;
    const parsed = parseLifecycleHooksConfig(raw);
    if (!parsed.ok && (parsed.hooksByEvent === undefined || (parsed.totalHooks ?? 0) === 0)) {
      return {
        items: [".omega/hooks.json (invalid)"],
        note: `workspace .omega/hooks.json has validation errors and will be ignored (${parsed.errors[0] ?? "invalid config"})`
      };
    }
    if (!parsed.ok) {
      // Entry-scoped errors: the runtime skips only those entries and still runs the valid hooks.
      const items: string[] = [];
      for (const [eventName, entries] of parsed.hooksByEvent!.entries()) {
        if (entries.length > 0) items.push(`.omega/hooks.json ${eventName} (${entries.length})`);
      }
      items.push(`.omega/hooks.json (${parsed.errors.length} error${parsed.errors.length === 1 ? "" : "s"}, entries skipped)`);
      return {
        items,
        note: `workspace .omega/hooks.json has validation errors; invalid entries are skipped and the valid hooks execute after you trust this folder (${parsed.errors[0] ?? "invalid config"})`
      };
    }
    const items: string[] = [];
    for (const [eventName, entries] of parsed.hooksByEvent.entries()) {
      if (entries.length > 0) {
        items.push(`.omega/hooks.json ${eventName} (${entries.length})`);
      }
    }
    if (items.length === 0) {
      return { items: [], note: TRUST_INVENTORY_HOOKS_NOTE };
    }
    return { items, note: TRUST_INVENTORY_HOOKS_ACTIVE_NOTE };
  } catch {
    return { items: [".omega/hooks.json (unreadable)"], note: "workspace .omega/hooks.json could not be parsed (ignored)" };
  }
}

/**
 * The project chat config keys that ask to loosen a user setting; `mergeChatConfigs` floors each one: a user
 * `preactionDeny: true` wins, and project `browser.allowedOrigins` are intersected with the user's.
 */
function relaxingChatConfigKeys(config: ChatConfig): string[] {
  const keys: string[] = [];
  if (config.preactionDeny === false) keys.push("preactionDeny");
  const browser = config.browser;
  if (browser !== undefined && Object.hasOwn(browser, "allowedOrigins") && browser.allowedOrigins !== undefined) keys.push("browser.allowedOrigins");
  return keys;
}

/**
 * Read what `workspaceRoot` brings. Read-only and best effort: a group whose discovery fails is listed empty. It
 * writes nothing, spawns nothing and makes no network call.
 */
export async function buildDirectoryTrustInventory(input: {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The providers to list, when the caller has read the ones an answer covers. */
  readonly providers?: readonly ProjectProviderEntry[];
}): Promise<DirectoryTrustInventory> {
  const env = input.env ?? process.env;
  const workspaceRoot = path.resolve(input.workspaceRoot);

  const instructions = safely(() => discoverInstructionFiles(workspaceRoot), [] as string[]);
  const projectConfig = safely(() => pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot))), {} as ChatConfig);
  const configFile = relativeTo(workspaceRoot, projectChatConfigPath(workspaceRoot));
  if ((projectConfig.setup?.projectInstructions ?? "").trim().length > 0) instructions.push(`${configFile} setup.projectInstructions`);

  const skills = (await listWithheldProjectSkillFiles({ workspaceRoot, env }).catch(() => [])).map((skill) => skill.name);

  const mcpServers = (projectConfig.mcpServers ?? []).map((server) => server.name);

  const approvalSettings: string[] = [];
  let approvalNote: string | undefined;
  const rulesFile = approvalRulesPath(workspaceRoot);
  if (safely(() => existsSync(rulesFile), false)) {
    const snapshot = safely(() => loadApprovalRules(workspaceRoot, env), { rules: [], chainOk: false });
    const count = snapshot.rules.length;
    approvalSettings.push(`${relativeTo(workspaceRoot, rulesFile)} (${count} ${count === 1 ? "rule" : "rules"})`);
    approvalNote = snapshot.chainOk
      ? "the saved rules verify on this machine"
      : "the saved rules fail verification on this machine, so they approve nothing";
  }
  const relaxing = relaxingChatConfigKeys(projectConfig);
  if (relaxing.length > 0) {
    for (const key of relaxing) approvalSettings.push(`${configFile} ${key}`);
    approvalNote = [approvalNote, "your user config sets the floor for those chat config keys"].filter((part) => part !== undefined).join("; ");
  }

  const tools: string[] = [];
  const agentsRead = safely(() => directoryTrustAllowsRelaxations({ workspaceRoot, env }), false);
  for (const agent of safely(() => loadWorkspaceSubagents(workspaceRoot, { env }), [])) tools.push(`agent ${agent.id}`);
  for (const command of safely(() => discoverExtensionCommands(workspaceRoot, new Set<string>()).accepted, [])) tools.push(`command ${command.name}`);
  for (const workflow of safely(() => loadSavedWorkflows(workspaceRoot, () => false, { env }).accepted, [])) {
    if (workflow.scope === "workspace") tools.push(`workflow ${workflow.command}`);
  }
  for (const name of safely(() => readChatForgedToolNames(resolveChatForgedToolStorePath([], workspaceRoot).path), [])) tools.push(`forged tool ${name}`);
  const schedules = resolveScheduledTaskStorePath(workspaceRoot);
  if (safely(() => existsSync(schedules), false)) tools.push(`scheduled tasks (${relativeTo(workspaceRoot, schedules)})`);

  const hooksInventory = inspectProjectHooksForTrustInventory(workspaceRoot);

  const providers = input.providers ?? safely(() => projectProviderEntries(workspaceRoot, env), [] as readonly ProjectProviderEntry[]);
  const groups: DirectoryTrustInventoryGroup[] = [
    ...safely(() => projectModelsGroup(workspaceRoot, env, agentsRead, providers), []),
    group("instructions", "instruction files", instructions),
    group("skills", "skills", skills),
    group("mcpServers", "MCP servers", mcpServers, mcpServers.length > 0 ? TRUST_INVENTORY_MCP_NOTE : undefined),
    group("hooks", "hooks", hooksInventory.items, hooksInventory.note),
    group("approvalSettings", "approval settings", approvalSettings, approvalNote),
    group("tools", "agents, commands and tools", tools, agentsRead ? undefined : TRUST_INVENTORY_REDUCED_TOOLS_NOTE)
  ];
  return { directory: workspaceRoot, groups, total: groups.reduce((sum, entry) => sum + entry.items.length, 0), ...(providers.length > 0 ? { providers } : {}) };
}

/** The note on the models group: what trusting the folder does with the providers it lists. */
export const TRUST_INVENTORY_PROVIDERS_NOTE = "once you trust this folder, chat can use these providers, and each gets the variables listed with it";

/** What the folder's `.omega/models.json` brings. A folder that is trusted already also names what is still to confirm. */
function projectModelsGroup(workspaceRoot: string, env: NodeJS.ProcessEnv, trusted: boolean, providers: readonly ProjectProviderEntry[]): DirectoryTrustInventoryGroup[] {
  const file = loadModelRegistry({ env, projectRoot: workspaceRoot }).files.find((entry) => entry.layer === "project");
  if (file === undefined || !file.exists) return [];
  const name = relativeTo(workspaceRoot, file.path);
  const label = "models and providers";
  if (file.errors.length > 0) return [{ kind: "models", label, items: [`${name} (invalid)`], note: "it has errors, so nothing in it applies (omega models validate)", full: true }];
  const pending = trusted ? unconfirmedProjectProviders(workspaceRoot, env).map((entry) => entry.id) : [];
  const models = file.doc?.models?.length ?? 0;
  const hidden = file.doc?.hide?.length ?? 0;
  const items = [
    ...providers.map(projectProviderLine),
    ...(models > 0 ? [`${name} (${models} ${models === 1 ? "model" : "models"})`] : []),
    ...(hidden > 0 ? [`${name} (${hidden} hidden ${hidden === 1 ? "pattern" : "patterns"})`] : []),
    ...(file.doc?.compaction !== undefined ? [`${name} (compaction settings)`] : []),
  ];
  const note = pending.length > 0 ? `not in use yet: ${pending.join(", ")}; ${PROJECT_PROVIDER_UNCONFIRMED}` : providers.some((entry) => entry.conflict === undefined) ? TRUST_INVENTORY_PROVIDERS_NOTE : undefined;
  return [{ kind: "models", label, items: items.map(printableText), ...(note !== undefined ? { note } : {}), full: true }];
}

function group(kind: DirectoryTrustInventoryKind, label: string, items: readonly string[], note?: string): DirectoryTrustInventoryGroup {
  return { kind, label, items: items.map(sanitizeInventoryName).filter((item) => item.length > 0), ...(note !== undefined ? { note } : {}) };
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function relativeTo(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

/**
 * A repository-chosen name, made safe to print: control characters (escape sequences included) become spaces, runs of
 * white space fold to one, and a name over {@link MAX_ITEM_CHARS} is cut with an ellipsis.
 */
export function sanitizeInventoryName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const printable = [...printableText(name)];
  return printable.length > MAX_ITEM_CHARS ? `${printable.slice(0, MAX_ITEM_CHARS - 1).join("")}…` : printable.join("");
}

/**
 * `text` with control, bidi and invisible formatting characters made spaces and white space folded, for a terminal
 * line: what {@link sanitizeInventoryName} does without the length cap, for paths the status command prints.
 */
export function printableText(text: string): string {
  return maskForDisplay(text).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/gu, " ").replace(/\s+/gu, " ").trim();
}

/** The heading line, with the total. */
export function trustInventoryHeading(inventory: DirectoryTrustInventory): string {
  return inventory.total === 0
    ? "Loads from this folder: nothing (no instruction files, skills, MCP servers, hooks, approval settings or tools)"
    : `Loads from this folder (${inventory.total} ${inventory.total === 1 ? "item" : "items"}):`;
}

/** One group as a single unwrapped line: `instruction files (2): AGENTS.md, CLAUDE.md`, with its note after ` · `. */
export function trustInventoryGroupLine(entry: DirectoryTrustInventoryGroup): string {
  const shown = entry.full === true ? entry.items : entry.items.slice(0, TRUST_INVENTORY_ITEMS_SHOWN);
  const more = entry.items.length - shown.length;
  const names = shown.length === 0 ? "none" : `${shown.join(", ")}${more > 0 ? `, +${more} more` : ""}`;
  return `${entry.label} (${entry.items.length}): ${names}${entry.note !== undefined ? ` · ${printableText(entry.note)}` : ""}`;
}

/**
 * The inventory as terminal lines: the heading, then one line per group indented two spaces, each wrapped at `width`
 * columns (continuations indented four). No width: lines are not wrapped. With nothing to list it is the heading alone.
 * `compact` drops the empty groups and shortens the empty heading, for a narrow card.
 */
export function directoryTrustInventoryLines(inventory: DirectoryTrustInventory, options: { readonly width?: number; readonly compact?: boolean } = {}): string[] {
  const width = options.width !== undefined && options.width > 0 ? Math.max(options.width, 16) : undefined;
  if (inventory.total === 0 && options.compact === true) return wrapLine("Loads from this folder: nothing", width, "", "  ");
  const heading = wrapLine(trustInventoryHeading(inventory), width, "", "  ");
  if (inventory.total === 0) return heading;
  const groups = options.compact === true ? inventory.groups.filter((entry) => entry.items.length > 0) : inventory.groups;
  return [...heading, ...groups.flatMap((entry) => wrapLine(trustInventoryGroupLine(entry), width, "  ", "    "))];
}

/** Word-wrap `text` at `width` columns: `first` before the first line, `rest` before each continuation. */
function wrapLine(text: string, width: number | undefined, first: string, rest: string): string[] {
  if (width === undefined) return [`${first}${text}`];
  const lines: string[] = [];
  let line = first;
  let empty = true;
  const room = (): number => width - line.length;
  for (const word of text.split(" ")) {
    let remaining = word;
    const gap = empty ? 0 : 1;
    if (remaining.length + gap <= room()) {
      line += `${empty ? "" : " "}${remaining}`;
      empty = false;
      continue;
    }
    if (!empty) {
      lines.push(line);
      line = rest;
      empty = true;
    }
    // A word longer than a whole line is cut at the edge.
    while (remaining.length > room()) {
      lines.push(`${line}${remaining.slice(0, room())}`);
      remaining = remaining.slice(room());
      line = rest;
    }
    line += remaining;
    empty = remaining.length === 0;
  }
  if (!empty || lines.length === 0) lines.push(line);
  return lines;
}

/** The inventory as JSON for `--json`: every group with its count, items and note. */
export function directoryTrustInventoryJson(inventory: DirectoryTrustInventory): {
  readonly total: number;
  readonly groups: readonly { readonly kind: DirectoryTrustInventoryKind; readonly label: string; readonly count: number; readonly items: readonly string[]; readonly note?: string }[];
} {
  return {
    total: inventory.total,
    groups: inventory.groups.map((entry) => ({
      kind: entry.kind,
      label: entry.label,
      count: entry.items.length,
      items: entry.items,
      ...(entry.note !== undefined ? { note: entry.note } : {})
    }))
  };
}
import { maskForDisplay } from "../display-cut.js";
