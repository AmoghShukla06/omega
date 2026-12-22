import { existsSync } from "node:fs";
import path from "node:path";
import {
  resolveOmegaPluginCommands,
  type OmegaPluginSkip,
  type ResolvedOmegaPluginCommand,
  type OmegaSkillArtifact
} from "@omega/core";
import {
  ChatSlashRegistry,
  discoverExtensionCommands,
  type ChatSlashCommand,
  type ExtensionCommandSpec,
  type ExtensionEffect,
  type ExtensionLoadNote
} from "../chat-slash-registry.js";
import {
  registerBuiltinSlashCommands,
  type ChatBuiltinSlashCommandRegistrationInput
} from "./slash-command-registration.js";
import { isUnlistedByDesignCommand } from "./command-retirement.js";
import { workspaceOmegaStoresTrusted } from "./scheduler-store.js";
import { liveSkills, loadSkillPacks, skillCommandName } from "./skills-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { CHAT_COMMAND_PALETTE, isHostedBackendUnavailableToken } from "./command-palette.js";
import { resolveTuiSlash } from "./tui/slash.js";
import { loadSavedWorkflows, type SavedWorkflowDescriptor } from "./saved-workflows.js";
import { omegaCliVersion, pluginIntegrityCheck, readPluginRegistry, sessionPluginRecords } from "../plugin-store.js";
import { resolvePluginSettings } from "../plugin-settings.js";
import {
  createSavedWorkflowControlSlashCommands,
  createSavedWorkflowDecisionRegistry,
  createSavedWorkflowSlashCommand,
  type SavedWorkflowSlashInput
} from "./saved-workflow-lane.js";

/**
 * The only per-dispatch state the registry cannot close over. Built-ins usually finish inside their
 * handlers; governed extension commands set `pendingTurnInput` so the main loop can run a normal model
 * turn with the extension prompt.
 */
export interface ChatSlashRuntimeContext {
  /** Present only on the post-turn monitor's own /compact dispatch. */
  readonly autoCompactionSignal?: AbortSignal;
  pendingTurnInput: string | undefined;
  /** The pending prompt already has its user row in history (used by /retry --replace). */
  replaceLatestTurn?: boolean | undefined;
}

export interface ChatSlashExtensionSpec {
  readonly name: string;
  readonly summary: string;
  readonly effect: ExtensionEffect;
}

export interface ChatSlashRuntimeInput<Ctx extends ChatSlashRuntimeContext> {
  readonly workspaceRoot: string;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly builtins: ChatBuiltinSlashCommandRegistrationInput<Ctx>;
  readonly context?: Ctx;
  readonly discoverExtensions?: (
    workspaceRoot: string,
    reservedNames: ReadonlySet<string>
  ) => {
    readonly accepted: readonly ChatSlashExtensionSpec[];
    readonly notes: readonly ExtensionLoadNote[];
  };
  /** Session-only plugin directories from `omega chat --plugin-dir`; their prompt commands load beside the installed ones. */
  readonly pluginDirectories?: readonly string[];
  /** Test seam for installed plugin commands; production reads the approved plugin registry. */
  readonly discoverPluginCommands?: () => {
    readonly accepted: readonly ChatSlashExtensionSpec[];
    readonly notes: readonly ExtensionLoadNote[];
  };
  /**
   * SUB-4: saved workflows (`.omega/workflows/*.workflow.json`, `<omega home>/workflows`) as `/<name>`
   * commands, plus `/workflow-approve`. Absent: no saved workflow is loaded.
   */
  readonly savedWorkflows?: SavedWorkflowSlashInput;
}

export interface ChatSlashRuntime<Ctx extends ChatSlashRuntimeContext> {
  readonly context: Ctx;
  readonly registry: ChatSlashRegistry<Ctx>;
  readonly completionNames: readonly string[];
}

export interface ChatSlashExtensionRegistrationInput {
  readonly workspaceRoot: string;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly pluginDirectories?: readonly string[];
  readonly discoverPluginCommands?: () => {
    readonly accepted: readonly ChatSlashExtensionSpec[];
    readonly notes: readonly ExtensionLoadNote[];
  };
  readonly discoverExtensions?: (
    workspaceRoot: string,
    reservedNames: ReadonlySet<string>
  ) => {
    readonly accepted: readonly ChatSlashExtensionSpec[];
    readonly notes: readonly ExtensionLoadNote[];
  };
}

export function createChatSlashRuntime<Ctx extends ChatSlashRuntimeContext>(
  input: ChatSlashRuntimeInput<Ctx>
): ChatSlashRuntime<Ctx> {
  const context = input.context ?? ({ pendingTurnInput: undefined } as Ctx);
  const registry = new ChatSlashRegistry<Ctx>();
  const savedWorkflows = input.savedWorkflows;
  let registeredSavedWorkflows: readonly SavedWorkflowDescriptor[] = [];
  registerBuiltinSlashCommands(registry, {
    ...input.builtins,
    workflowGuide: {
      ...input.builtins.workflowGuide,
      getSavedWorkflows: () => registeredSavedWorkflows,
      getBackgroundTasks: () => input.builtins.workflowGuide.getBackgroundTasks?.()
        ?? savedWorkflows?.backgroundRuntime.getBackgroundTasks() ?? []
    }
  });

  // Saved workflows: the control commands claim their tokens before extensions load (so no extension
  // can take them); the workflow commands register after extensions and before the live-skill
  // dispatcher, each guarded so it never shadows a built-in, palette or TUI command.
  const decisions = savedWorkflows !== undefined ? createSavedWorkflowDecisionRegistry() : undefined;
  if (savedWorkflows !== undefined && decisions !== undefined) {
    for (const command of createSavedWorkflowControlSlashCommands<Ctx>(savedWorkflows, decisions)) {
      if (!registry.has(command.name)) registry.register(command);
    }
  }
  registerChatSlashExtensions(registry, input);
  registerChatSlashPluginCommands(registry, input);
  if (savedWorkflows !== undefined && decisions !== undefined) {
    registeredSavedWorkflows = registerSavedWorkflowCommands(registry, savedWorkflows, decisions);
  }
  registry.register(createLiveSkillsDispatcher<Ctx>(registry, input));
  const completionNames = chatSlashCompletionNames(registry);

  return { context, registry, completionNames };
}

/**
 * Whether a saved workflow named `token` would shadow a command: anything the registry has claimed
 * (built-ins, aliases, extensions, the workflow control commands), a palette entry, a TUI-native slash,
 * or a hosted-backend token that answers "not available in this release".
 */
export function savedWorkflowTokenReserved<Ctx>(registry: ChatSlashRegistry<Ctx>, token: string): boolean {
  const lower = token.toLowerCase();
  return registry.has(lower)
    || CHAT_COMMAND_PALETTE.some(([name]) => name.toLowerCase() === lower)
    || resolveTuiSlash(lower).kind !== "passthrough"
    || isHostedBackendUnavailableToken(lower);
}

function registerSavedWorkflowCommands<Ctx extends ChatSlashRuntimeContext>(
  registry: ChatSlashRegistry<Ctx>,
  input: SavedWorkflowSlashInput,
  decisions: ReturnType<typeof createSavedWorkflowDecisionRegistry>
): readonly SavedWorkflowDescriptor[] {
  const registered: SavedWorkflowDescriptor[] = [];
  const loaded = loadSavedWorkflows(input.workspaceRoot, (token) => savedWorkflowTokenReserved(registry, token), { env: input.env });
  for (const descriptor of loaded.accepted) {
    if (savedWorkflowTokenReserved(registry, descriptor.command)) continue;
    registry.register(createSavedWorkflowSlashCommand<Ctx>(descriptor, input, decisions));
    registered.push(descriptor);
  }
  if (!input.json) {
    for (const note of loaded.notes) {
      writeOut(input.io, `  ${note.message}\n`);
    }
  }
  return registered;
}

/**
 * One hidden command that routes `/skill-name` to whichever signed skills are live RIGHT NOW. The skill
 * store is re-read per line, so `/skills add|activate|deactivate|remove|rollback` takes effect without a
 * restart and without un-registering anything. It is registered after the built-ins and extensions, so
 * a skill can never shadow either (a colliding skill name is simply not claimed).
 */
function createLiveSkillsDispatcher<Ctx extends ChatSlashRuntimeContext>(
  registry: ChatSlashRegistry<Ctx>,
  input: ChatSlashExtensionRegistrationInput
): ChatSlashCommand<Ctx> {
  const env = input.io.env ?? process.env;
  const find = (line: string): OmegaSkillArtifact | undefined => {
    const token = line.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (!token.startsWith("/")) return undefined;
    return liveSkills(loadSkillPacks(input.workspaceRoot, env)).find((artifact) => skillCommandName(artifact.skill) === token);
  };
  return {
    name: "/skill-dispatch",
    summary: "run a live signed skill as /skill-name",
    acceptsArgs: true,
    hidden: true,
    source: "extension",
    match: (line) => !registry.has(line.trim().split(/\s+/)[0] ?? "") && find(line) !== undefined,
    run: (line, ctx) => {
      const artifact = find(line);
      if (artifact !== undefined) buildSkillSlashCommand<Ctx>(artifact, input)?.run(line, ctx);
    }
  };
}

function discoverInstalledPluginCommands(input: ChatSlashExtensionRegistrationInput): {
  readonly accepted: readonly ChatSlashExtensionSpec[];
  readonly notes: readonly ExtensionLoadNote[];
} {
  try {
    const env = input.io.env ?? process.env;
    const session = sessionPluginRecords(input.pluginDirectories ?? []);
    // A `--plugin-dir` copy replaces the installed copy of the same plugin for this session, also its commands.
    const installed = readPluginRegistry(env).plugins.filter((plugin) => !session.plugins.some((entry) => entry.id === plugin.id));
    const resolution = resolveOmegaPluginCommands([...session.plugins, ...installed], {
      env: env as Record<string, string | undefined>,
      configOf: (plugin) => resolvePluginSettings(plugin, env).values,
      omegaVersion: omegaCliVersion(),
      integrityOf: pluginIntegrityCheck
    });
    return {
      accepted: resolution.commands.map((command: ResolvedOmegaPluginCommand) => ({
        name: command.name,
        summary: `${command.pluginId}: ${command.summary}`,
        effect: {
          kind: "prompt" as const,
          prompt: command.prompt,
          ...(command.usage !== undefined ? { usage: command.usage } : {}),
          ...(command.argumentHint !== undefined ? { argumentHint: command.argumentHint } : {})
        }
      })),
      notes: resolution.skipped.map((skip: OmegaPluginSkip) => ({
        level: "warn" as const,
        message: `plugins: ${skip.note}`
      }))
    };
  } catch {
    return { accepted: [], notes: [] };
  }
}

/** One prompt command of a project extension or an installed plugin. */
function promptSlashCommand<Ctx extends ChatSlashRuntimeContext>(
  input: ChatSlashExtensionRegistrationInput,
  ext: ChatSlashExtensionSpec
): ChatSlashCommand<Ctx> {
  return {
    name: ext.name,
    summary: ext.summary,
    acceptsArgs: true,
    source: "extension",
    run: (line, ctx) => {
      const inlineArgs = line.slice(ext.name.length).trim();
      const parsed = parseExtensionInvocationArgs(inlineArgs);
      if (input.json || parsed.json) {
        writeOut(input.io, formatSlashExtensionReceipt(ext, line, parsed.args));
        return;
      }
      ctx.pendingTurnInput = parsed.args.length > 0
        ? `${ext.effect.prompt}\n\n${parsed.args}`
        : ext.effect.prompt;
    }
  };
}

function registerPromptCommands<Ctx extends ChatSlashRuntimeContext>(
  registry: ChatSlashRegistry<Ctx>,
  input: ChatSlashExtensionRegistrationInput,
  commands: readonly ChatSlashExtensionSpec[]
): void {
  for (const ext of commands) {
    if (registry.has(ext.name)) continue;
    registry.register(promptSlashCommand<Ctx>(input, ext));
  }
}

export function registerChatSlashPluginCommands<Ctx extends ChatSlashRuntimeContext>(
  registry: ChatSlashRegistry<Ctx>,
  input: ChatSlashExtensionRegistrationInput
): void {
  const discovered = input.discoverPluginCommands?.() ?? discoverInstalledPluginCommands(input);
  registerPromptCommands(registry, input, discovered.accepted);
  if (!input.json) {
    for (const note of discovered.notes) {
      writeOut(input.io, `  ${note.message}\n`);
    }
  }
}

export function registerChatSlashExtensions<Ctx extends ChatSlashRuntimeContext>(
  registry: ChatSlashRegistry<Ctx>,
  input: ChatSlashExtensionRegistrationInput
): void {
  // `.omega/slash-commands` is repository content: in a folder that is not trusted it is not read, so none of its
  // commands is listed or run (`workspaceOmegaStoresTrusted`, the same gate as scheduled tasks and forged tools).
  const trustedAtStartup = workspaceOmegaStoresTrusted({ workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env });
  if (!trustedAtStartup && !input.json && existsSync(path.join(input.workspaceRoot, ".omega", "slash-commands"))) {
    writeOut(input.io, "  This folder has slash commands under .omega/slash-commands. Omega does not load them in a folder you have not trusted; trust it (/trust, or omega chat --trust-directory trusted) to load them.\n");
  }
  const discoverExtensions = input.discoverExtensions ?? discoverExtensionCommands;
  const buildCommands = (): readonly ChatSlashCommand<Ctx>[] => {
    if (!workspaceOmegaStoresTrusted({ workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env })) {
      return [];
    }
    const extension = discoverExtensions(input.workspaceRoot, registry.reservedNames());
    return extension.accepted.map((ext): ChatSlashCommand<Ctx> => promptSlashCommand<Ctx>(input, ext));
  };
  // The workspace extension point is mutable and trust can change during a TUI session. Keep these commands
  // dynamic so a manifest edit or `/trust` decision is reflected in routing, completion, and palette metadata.
  registry.registerDynamic(buildCommands);
  const extension = workspaceOmegaStoresTrusted({ workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env })
    ? discoverExtensions(input.workspaceRoot, registry.reservedNames())
    : undefined;
  if (!input.json) {
    for (const note of extension?.notes ?? []) {
      writeOut(input.io, `  ${note.message}\n`);
    }
  }
}

/**
 * What line-mode Tab completes. TUI-B09 (X19): a maintainer command (command-retirement.ts), and each alias of one,
 * completes only for OMEGA_MAINTAINER=1, as in the TUI menus; the retired commands are already hidden.
 */
export function chatSlashCompletionNames<Ctx>(
  registry: ChatSlashRegistry<Ctx>,
  env: NodeJS.ProcessEnv = process.env
): readonly string[] {
  return registry.completionNames()
    .filter((name) => !isUnlistedByDesignCommand(registry.resolve(name)?.command.name ?? name, env));
}

/** Versioned protocol id for a `/skill-name` invocation receipt (--json). */
export const CHAT_SLASH_SKILL_PROTOCOL = "omega-chat-slash-skill/v0" as const;

export interface ChatSlashSkillsRegistrationInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
}

/**
 * Build the `/skill-name` command for ONE live (signed + verified) skill artifact. Invoking it injects
 * the skill's instructions as a governed model turn (with any inline args appended) — the SAME safe
 * `prompt` effect a user extension uses, so a skill can only ASK the agent to do something, never reach
 * loop internals. The tool LEASE that the skill's permission manifest defines is enforced by the
 * runtime's pre-action authorizer (wired at the live-loop seam), not by this command.
 */
export function buildSkillSlashCommand<Ctx extends ChatSlashRuntimeContext>(
  artifact: OmegaSkillArtifact,
  input: ChatSlashSkillsRegistrationInput
): ChatSlashCommand<Ctx> | undefined {
  const name = skillCommandName(artifact.skill);
  if (name === undefined) {
    return undefined;
  }
  const prompt = artifact.skill.instructions ?? artifact.skill.description;
  return {
    name,
    summary: `skill: ${artifact.skill.description}`,
    acceptsArgs: true,
    source: "extension",
    run: (line, ctx) => {
      const args = line.trim().split(/\s+/).slice(1).join(" ").trim();
      if (input.json) {
        writeOut(input.io, formatSkillInvocationReceipt(artifact, name, args));
        return;
      }
      ctx.pendingTurnInput = args.length > 0 ? `${prompt}\n\n${args}` : prompt;
    }
  };
}

/**
 * Register a `/skill-name` command for each live skill artifact, skipping any whose token collides with
 * an already-claimed command (built-ins are NEVER shadowed). Returns the registered/skipped tokens so a
 * caller can surface an honest note. Additive: no live skills ⇒ no commands registered.
 */
export function registerChatSlashSkills<Ctx extends ChatSlashRuntimeContext>(
  registry: ChatSlashRegistry<Ctx>,
  artifacts: readonly OmegaSkillArtifact[],
  input: ChatSlashSkillsRegistrationInput
): { readonly registered: readonly string[]; readonly skipped: readonly string[] } {
  const registered: string[] = [];
  const skipped: string[] = [];
  for (const artifact of artifacts) {
    const command = buildSkillSlashCommand<Ctx>(artifact, input);
    if (command === undefined || registry.has(command.name)) {
      const token = skillCommandName(artifact.skill) ?? artifact.skill.name;
      skipped.push(token);
      continue;
    }
    registry.register(command);
    registered.push(command.name);
  }
  return { registered, skipped };
}

function formatSkillInvocationReceipt(artifact: OmegaSkillArtifact, command: string, args: string): string {
  return `${JSON.stringify({
    slashSkill: {
      protocol: CHAT_SLASH_SKILL_PROTOCOL,
      command,
      skill: artifact.skill.name,
      version: artifact.skill.version,
      allowedTools: artifact.permissions.allowedTools,
      keyFingerprint: artifact.provenance?.keyFingerprint ?? null,
      effect: {
        kind: "prompt",
        argumentPolicy: "append-inline-args-to-prompt",
        promptIncluded: false
      },
      execution: {
        status: "preview",
        modelTurn: false,
        nonJsonInvocationQueuesModelTurn: true
      },
      next: [args.length > 0 ? `${command} ${args}` : command, "/skills --json"]
    }
  })}\n`;
}

function parseExtensionInvocationArgs(inlineArgs: string): { readonly json: boolean; readonly args: string } {
  const tokens = inlineArgs.length > 0 ? inlineArgs.split(/\s+/) : [];
  let json = false;
  if (tokens[0] === "--json") {
    tokens.shift();
    json = true;
  }
  if (tokens.at(-1) === "--json") {
    tokens.pop();
    json = true;
  }
  return {
    json,
    args: tokens.join(" ")
  };
}

function formatSlashExtensionReceipt(ext: ExtensionCommandSpec, line: string, args: string): string {
  return `${JSON.stringify({
    slashExtension: {
      protocol: "omega-chat-slash-extension/v0",
      command: ext.name,
      summary: ext.summary,
      source: "extension",
      invocation: {
        input: line.trim(),
        args,
        json: true
      },
      effect: {
        kind: ext.effect.kind,
        usage: ext.effect.usage ?? `${ext.name} [args]`,
        ...(ext.effect.argumentHint !== undefined ? { argumentHint: ext.effect.argumentHint } : {}),
        argumentPolicy: "append-inline-args-to-prompt",
        promptIncluded: false,
        promptPreviewPrinted: false
      },
      execution: {
        status: "preview",
        pendingTurnQueued: false,
        modelTurn: false,
        nonJsonInvocationQueuesModelTurn: true
      },
      safety: {
        noShell: true,
        noWrites: true,
        noLiveNetwork: true,
        noSecretReads: true,
        noServerStart: true,
        modelTurn: false
      },
      next: [
        args.length > 0 ? `${ext.name} ${args}` : ext.name,
        "/commands --json"
      ]
    }
  })}\n`;
}
