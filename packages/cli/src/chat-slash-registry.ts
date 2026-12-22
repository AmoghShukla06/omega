import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { installedPluginRoots } from "./plugin-runtime-roots.js";

/**
 * The extensible slash-command registry for `omega chat`.
 *
 * Power users hit a wall when the in-session slash commands are hardcoded `if (line === "/x")` branches
 * in the turn loop: there is no single source of truth for the palette, no place to introduce a new
 * command without surgery on the hot loop, and no governed extension point. This module is that single
 * source of truth.
 *
 * A {@link ChatSlashCommand} is a self-describing command: its canonical name, aliases, a one-line
 * summary for the palette/Tab-completer, a {@link ChatSlashCommand.match | matcher} (so a command like
 * `/model <name>` can claim both the bare token and the `<token> …` prefix form), and a `run` handler
 * that receives a typed context threaded from the loop. The registry resolves a line to exactly one
 * command — fail-closed: the FIRST matching built-in wins, and a built-in always shadows a user command.
 *
 * The registry is generic over the context type (`Ctx`) so the lookup/governance/extension-loading logic
 * is fully unit-testable in isolation, while `chat-command.ts` supplies the concrete loop context and the
 * built-in command definitions. Behavior-identical migration is the contract: the registry only ROUTES;
 * each command's effect lives in its handler, unchanged from the original inline branch.
 */

/** The handler for one slash command. Returns nothing — effects flow through the threaded context. */
export type ChatSlashHandler<Ctx> = (line: string, ctx: Ctx) => void | Promise<void>;

/**
 * OMEGA-QA-015 — a command's declaration that its RESULT is delivered somewhere other than the command
 * io: a task list, a lane, an overlay. `surface` names it in prose ("the background task list");
 * `inspect` is the command that shows it (`/tasks`). Both are required — a channel nobody can look at
 * is not a channel. Registry metadata rather than TUI copy, because every surface that renders a
 * "produced no output" notice needs the same fact.
 */
export interface ChatSlashResultChannel {
  /** Human-readable name of the surface the result lands on. */
  readonly surface: string;
  /** The command that displays that surface, e.g. `/tasks`. */
  readonly inspect: string;
}

/** A slash command definition: identity + palette metadata + matcher + handler. */
export interface ChatSlashCommand<Ctx> {
  /** Canonical command token, e.g. `/model`. Lower-case, leading slash. Unique within the registry. */
  readonly name: string;
  /** Alternate tokens that route to the same handler, e.g. `/commands` and `/?` for `/help`. */
  readonly aliases?: readonly string[];
  /** One-line description shown in the `/help` palette and used by the Tab-completer. */
  readonly summary: string;
  /**
   * Whether this command accepts an inline argument (`/model claude-opus-4-8`). When `true` the matcher
   * also claims the `<token> …` prefix form; when `false` (default) only the bare token matches, so a
   * line like `/status extra` falls through to a normal turn — preserving each original branch's shape.
   */
  readonly acceptsArgs?: boolean;
  /**
   * Optional custom matcher, overriding the default name/alias/`acceptsArgs` logic. `line` is the raw,
   * trimmed input; return `true` to claim it. Used by commands whose original branch matched a family of
   * tokens (e.g. the transparency commands matched any of `/memory`·`/learned`·`/audit`·`/rollback`).
   */
  readonly match?: (line: string) => boolean;
  /** The command's effect. Behavior-identical to the original inline branch. */
  readonly run: ChatSlashHandler<Ctx>;
  /**
   * Where this command came from. `builtin` commands ship with omega chat and can never be shadowed;
   * `extension` commands are loaded from the workspace extension point and are namespaced/governed.
   */
  readonly source?: "builtin" | "extension";
  /** Hidden from the palette/Tab-completer (still routable). Used for alias-only or internal commands. */
  readonly hidden?: boolean;
  /**
   * OMEGA-QA-015 — declare that this command's RESULT lands on another surface (a task list, a lane,
   * an overlay) rather than on the command io. Commands that start asynchronous work write nothing to
   * stdout on the success path, which is indistinguishable from a dropped command unless they say so.
   * A surface that reports "this command produced no output" reads this to point at the real channel
   * instead. A host-observed pending model turn also reports in the conversation. Without either
   * result channel, a silent command still gets a notice so a dropped command remains visible.
   */
  readonly resultChannel?: ChatSlashResultChannel;
  /**
   * Aliases that remain routable and visible in explicit command metadata, but are omitted from the
   * Tab-completer. Used when an alias is useful for compatibility but should not be pushed as a default
   * first-run action.
   */
  readonly hiddenCompletionAliases?: readonly string[];
}

/** A palette entry: the name + summary a `/help` renderer or Tab-completer needs. */
export interface ChatSlashPaletteEntry {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly acceptsArgs: boolean;
  readonly source: "builtin" | "extension";
}

/** The result of resolving a line against the registry. */
export interface ChatSlashMatch<Ctx> {
  readonly command: ChatSlashCommand<Ctx>;
}

const BRIDGE_COMMANDS_WITH_SUBCOMMANDS = new Set([
  "/permissions",
  "/memory",
  "/mcp",
  "/prompts",
  "/realtime",
  "/society"
]);

/** The leading token of a line (`/model x` → `/model`), lower-cased. Empty when the line is blank. */
export function slashToken(line: string): string {
  return line.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
}

/**
 * Does `command` claim `line`? Precedence: an explicit `match` wins; otherwise the leading token must
 * equal the name or an alias, and — unless `acceptsArgs` — the line must be EXACTLY that token (no args).
 * Always case-insensitive on the token, matching the original `line.toLowerCase() === "/x"` branches.
 */
export function commandMatches<Ctx>(command: ChatSlashCommand<Ctx>, line: string): boolean {
  if (command.match) {
    return command.match(line);
  }
  const trimmed = line.trim();
  const token = slashToken(trimmed);
  const names = [command.name, ...(command.aliases ?? [])].map((name) => name.toLowerCase());
  if (!names.includes(token)) {
    return false;
  }
  if (command.acceptsArgs === true) {
    return true;
  }
  // Bare-token-only: the whole line must be the token (case-insensitive), e.g. `/status` but not
  // `/status now`. This preserves `line.toLowerCase() === "/status"` exactness.
  return trimmed.toLowerCase() === token;
}

/** A user-defined extension command, as loaded from a `.omega/slash-commands/*.json` manifest. */
export interface ExtensionCommandManifest {
  /** Command name WITHOUT the namespace prefix, e.g. `deploy` (becomes `/user:deploy`). */
  readonly name: string;
  /** One-line palette summary. */
  readonly summary?: string;
  /** Optional usage string shown in extension inspection receipts. */
  readonly usage?: string;
  /** Optional argument hint shown in extension inspection receipts. */
  readonly argumentHint?: string;
  /**
   * The effect. `prompt` injects a templated prompt as a normal model turn (the safe, governed default —
   * a user command can only ask the agent to do something, never reach into loop internals). Other effect
   * kinds are reserved; an unknown kind is rejected at load (fail-closed).
   */
  readonly prompt?: string;
}

/** How an extension command behaves when run: the resolved, governed effect. */
export interface ExtensionEffect {
  readonly kind: "prompt";
  /** The prompt text to feed as a model turn (with any trailing args appended). */
  readonly prompt: string;
  /** Optional command usage string from the manifest. */
  readonly usage?: string;
  /** Optional argument hint from the manifest. */
  readonly argumentHint?: string;
}

export interface ExtensionCommandSpec {
  readonly name: string;
  readonly summary: string;
  readonly effect: ExtensionEffect;
}

/** Outcome of trying to load one extension manifest: accepted (namespaced) or rejected with a reason. */
export type ExtensionLoadResult =
  | { readonly ok: true; readonly name: string; readonly summary: string; readonly effect: ExtensionEffect }
  | { readonly ok: false; readonly file: string; readonly reason: string };

/** The default namespace prefix applied to every user/project extension command. */
export const EXTENSION_NAMESPACE = "user";

/**
 * Validate + namespace ONE extension manifest, fail-closed. Governance rules:
 *  - the manifest must declare a non-empty `name` of safe characters (`[a-z0-9-]`, no slashes/colons),
 *  - it gets the reserved `EXTENSION_NAMESPACE` prefix (`/user:<name>`) so it can NEVER collide with — or
 *    shadow — a built-in command, which lives in the bare `/<name>` space,
 *  - its effect must be a recognized, sandboxed kind (`prompt`); anything else is rejected.
 * A user command is therefore a governed shortcut, not an escape hatch into the loop's internals.
 */
export function loadExtensionManifest(
  raw: unknown,
  file: string,
  reservedNames: ReadonlySet<string>
): ExtensionLoadResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, file, reason: "manifest is not a JSON object" };
  }
  const manifest = raw as Partial<ExtensionCommandManifest>;
  const rawName = typeof manifest.name === "string" ? manifest.name.trim().toLowerCase() : "";
  if (rawName.length === 0) {
    return { ok: false, file, reason: "missing 'name'" };
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(rawName)) {
    return { ok: false, file, reason: `invalid name '${maskEchoedSpan(rawName)}' (use [a-z0-9-], no slashes or colons)` };
  }
  if (typeof manifest.prompt !== "string" || manifest.prompt.trim().length === 0) {
    return { ok: false, file, reason: "missing 'prompt' (the only supported effect kind)" };
  }
  const namespaced = `/${EXTENSION_NAMESPACE}:${rawName}`;
  // Fail-closed: a namespaced extension can never equal a built-in token, but we ALSO refuse if the
  // namespaced form somehow collides with an already-reserved name (e.g. another extension or a future
  // built-in moving into the namespace), so loading is deterministic and a conflict is surfaced, not hidden.
  if (reservedNames.has(namespaced)) {
    return { ok: false, file, reason: `'${maskEchoedSpan(namespaced)}' conflicts with an existing command` };
  }
  return {
    ok: true,
    name: namespaced,
    summary: typeof manifest.summary === "string" && manifest.summary.trim().length > 0
      ? manifest.summary.trim()
      : `user command (${rawName})`,
    effect: {
      kind: "prompt",
      prompt: manifest.prompt,
      ...(typeof manifest.usage === "string" && manifest.usage.trim().length > 0 ? { usage: manifest.usage.trim() } : {}),
      ...(typeof manifest.argumentHint === "string" && manifest.argumentHint.trim().length > 0 ? { argumentHint: manifest.argumentHint.trim() } : {})
    }
  };
}

/** A diagnostic note about the extension-point load (surfaced to the user, never thrown). */
export interface ExtensionLoadNote {
  readonly level: "info" | "warn";
  readonly message: string;
}

/**
 * Discover the `<workspace>/.omega/slash-commands/` extension point: read every `*.json` manifest,
 * validate + namespace it, and return the accepted extension specs plus human-readable notes for the
 * rejected ones. Pure-ish (filesystem read only); never throws — a missing directory yields no commands.
 * The caller turns each accepted spec into a `prompt`-injecting `ChatSlashCommand`.
 */
export function discoverExtensionCommands(
  workspaceRoot: string,
  reservedNames: ReadonlySet<string>,
  io: { readonly readDir?: (dir: string) => string[]; readonly readFile?: (file: string) => string } = {}
): { readonly accepted: readonly ExtensionCommandSpec[]; readonly notes: ExtensionLoadNote[] } {
  const dir = path.join(workspaceRoot, ".omega", "slash-commands");
  const readDir = io.readDir ?? ((d: string) => readdirSync(d));
  const readFile = io.readFile ?? ((f: string) => readFileSync(f, "utf8"));
  let files: string[] = [];
  try {
    files = readDir(dir).filter((name) => name.toLowerCase().endsWith(".json")).sort();
  } catch {
    // A workspace need not define extension commands. Installed plugins are discovered below.
  }
  const accepted: ExtensionCommandSpec[] = [];
  const notes: ExtensionLoadNote[] = [];
  // Names reserved so far = built-ins + every extension already accepted in this pass (so two manifests
  // can't both claim `/user:deploy`; the first wins, the second is rejected — deterministic, fail-closed).
  const reserved = new Set<string>(reservedNames);
  for (const file of files) {
    const full = path.join(dir, file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFile(full));
    } catch (error) {
      notes.push({ level: "warn", message: maskCaughtErrorText(error, `slash-commands: skipped ${file} (invalid JSON: ${truncate(errorMessage(error))})`) });
      continue;
    }
    const result = loadExtensionManifest(parsed, file, reserved);
    if (!result.ok) {
      notes.push({ level: "warn", message: `slash-commands: skipped ${file} (${maskEchoedValue(result.reason)})` });
      continue;
    }
    reserved.add(result.name);
    accepted.push({ name: result.name, summary: result.summary, effect: result.effect });
  }
  if (accepted.length > 0) {
    notes.push({ level: "info", message: `slash-commands: loaded ${accepted.length} user command${accepted.length === 1 ? "" : "s"} from .omega/slash-commands` });
  }

  // Claude Code and compatible plugins use commands/*.md. The file is a prompt-only contribution,
  // so it enters the same governed extension path as `.omega/slash-commands/*.json`; executable hooks
  // are never inferred from markdown.
  for (const plugin of installedPluginRoots(process.env, { includeNeedsConfig: true })) {
    const pluginDir = path.join(plugin.root, "commands");
    let pluginFiles: string[];
    try { pluginFiles = readDir(pluginDir).filter((name) => name.toLowerCase().endsWith(".md")).sort(); } catch { continue; }
    for (const file of pluginFiles) {
      const full = path.join(pluginDir, file);
      let prompt: string;
      try { prompt = readFile(full).trim(); } catch { notes.push({ level: "warn", message: `plugin commands: skipped ${plugin.id}/${file} (could not be read)` }); continue; }
      if (!prompt) { notes.push({ level: "warn", message: `plugin commands: skipped ${plugin.id}/${file} (empty command)` }); continue; }
      const rawName = path.basename(file, path.extname(file)).toLowerCase().replace(/[^a-z0-9-]/gu, "-").replace(/^-+|-+$/gu, "");
      if (!rawName) { notes.push({ level: "warn", message: `plugin commands: skipped ${plugin.id}/${file} (invalid name)` }); continue; }
      const name = `/plugin:${plugin.id}:${rawName}`;
      if (reserved.has(name)) { notes.push({ level: "warn", message: `plugin commands: skipped ${plugin.id}/${file} (command conflicts with an existing command)` }); continue; }
      reserved.add(name);
      accepted.push({ name, summary: `Imported ${plugin.id} command: ${rawName}`, effect: { kind: "prompt", prompt } });
    }
  }
  return { accepted, notes };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The slash-command registry: an ordered set of {@link ChatSlashCommand}s with fail-closed resolution.
 *
 * Resolution order = registration order, and built-ins are registered before extensions, so a built-in
 * ALWAYS wins a lookup — a user extension can never shadow `/help`, `/model`, etc. (it is also namespaced,
 * a second, belt-and-suspenders guard). `register` rejects a duplicate name to keep the table deterministic.
 */
export class ChatSlashRegistry<Ctx> {
  private readonly commands: Array<ChatSlashCommand<Ctx>> = [];
  private readonly claimed = new Set<string>();
  /** Each dynamic source keeps the position it was registered at, so its commands list in registration order. */
  private readonly dynamicSources: Array<{ readonly at: number; readonly source: () => readonly ChatSlashCommand<Ctx>[] }> = [];

  /** Register one command. Throws on a duplicate name/alias so registration mistakes surface immediately. */
  register(command: ChatSlashCommand<Ctx>): this {
    const registered = withRegistryMetadata(command);
    for (const token of [registered.name, ...(registered.aliases ?? [])]) {
      const key = token.toLowerCase();
      if (this.claimed.has(key)) {
        throw new Error(`slash command '${token}' is already registered`);
      }
    }
    for (const token of [registered.name, ...(registered.aliases ?? [])]) {
      this.claimed.add(token.toLowerCase());
    }
    this.commands.push(registered);
    return this;
  }

  /** Register many commands in order (built-ins first). */
  registerAll(commands: Iterable<ChatSlashCommand<Ctx>>): this {
    for (const command of commands) {
      this.register(command);
    }
    return this;
  }

  /** Register a source whose commands are rebuilt when the registry is inspected or dispatched. */
  registerDynamic(source: () => readonly ChatSlashCommand<Ctx>[]): this {
    this.dynamicSources.push({ at: this.commands.length, source });
    return this;
  }

  /** Is `token` (or alias) already claimed, by a registered or a dynamic command? Later registrations check it so they never shadow one. */
  has(token: string): boolean {
    const lower = token.toLowerCase();
    return this.claimed.has(lower) || this.dynamicCommands().some(({ command }) => [command.name, ...(command.aliases ?? [])].some((name) => name.toLowerCase() === lower));
  }

  /** The set of every claimed token/alias (lower-case) — the reserved set for extension namespacing. */
  reservedNames(): ReadonlySet<string> {
    return new Set(this.claimed);
  }

  /**
   * Resolve a line to the command that handles it, or `undefined` if none does (a normal turn / capture
   * signal). The FIRST registered command whose matcher claims the line wins — built-ins, registered first,
   * therefore shadow extensions by construction.
   */
  resolve(line: string): ChatSlashMatch<Ctx> | undefined {
    for (const command of [...this.commands, ...this.dynamicCommands().map(({ command: dynamic }) => dynamic)]) {
      if (commandMatches(command, line)) {
        return { command };
      }
    }
    return undefined;
  }

  private dynamicCommands(): readonly { readonly at: number; readonly command: ChatSlashCommand<Ctx> }[] {
    const seen = new Set(this.claimed);
    const commands: { readonly at: number; readonly command: ChatSlashCommand<Ctx> }[] = [];
    for (const { at, source } of this.dynamicSources) {
      for (const command of source()) {
        const registered = withRegistryMetadata(command);
        const tokens = [registered.name, ...(registered.aliases ?? [])].map((token) => token.toLowerCase());
        if (tokens.some((token) => seen.has(token))) continue;
        tokens.forEach((token) => seen.add(token));
        commands.push({ at, command: registered });
      }
    }
    return commands;
  }

  /** Every command in registration order, a dynamic source's commands where the source was registered. */
  private ordered(): readonly ChatSlashCommand<Ctx>[] {
    const dynamic = this.dynamicCommands();
    return [...this.commands, undefined].flatMap((command, index) => [
      ...dynamic.filter((entry) => entry.at === index).map((entry) => entry.command),
      ...(command === undefined ? [] : [command])
    ]);
  }

  /** Run the command matching `line`, if any. Returns `true` when a command handled it. */
  async dispatch(line: string, ctx: Ctx): Promise<boolean> {
    const match = this.resolve(line);
    if (match === undefined) {
      return false;
    }
    await match.command.run(line, ctx);
    return true;
  }

  /** Palette entries (name + summary + source) for every non-hidden command, in registration order. */
  palette(): ChatSlashPaletteEntry[] {
    return this.ordered()
      .filter((command) => command.hidden !== true)
      .map((command) => ({
        name: command.name,
        aliases: [...(command.aliases ?? [])],
        summary: command.summary,
        acceptsArgs: command.acceptsArgs === true,
        source: command.source ?? "builtin"
      }));
  }

  /** Every command name plus aliases for non-hidden commands — what the Tab-completer offers. */
  completionNames(): string[] {
    return this.ordered()
      .filter((command) => command.hidden !== true)
      .flatMap((command) => {
        const hiddenAliases = new Set((command.hiddenCompletionAliases ?? []).map((alias) => alias.toLowerCase()));
        return [
          command.name,
          ...(command.aliases ?? []).filter((alias) => !hiddenAliases.has(alias.toLowerCase()))
        ];
      });
  }
}

function withRegistryMetadata<Ctx>(command: ChatSlashCommand<Ctx>): ChatSlashCommand<Ctx> {
  if (command.acceptsArgs === true) {
    return command;
  }
  if (!BRIDGE_COMMANDS_WITH_SUBCOMMANDS.has(command.name.toLowerCase())) {
    return command;
  }
  return { ...command, acceptsArgs: true };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";
