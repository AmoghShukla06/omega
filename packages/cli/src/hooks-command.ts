import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  LIFECYCLE_HOOK_EVENTS,
  MAX_HOOK_TIMEOUT_MS,
  parseLifecycleHooksConfig,
  runWorkspaceLifecycleHooks,
  type LifecycleHookEvent,
} from "./chat/lifecycle-hooks.js";
import {
  omegaToolCallContext,
  processAncestry,
  type ProcessEntry,
} from "./chat/tool-call-ancestry.js";

export interface HooksCommandIo {
  readonly workspace?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  readonly confirm?: (question: string) => Promise<boolean>;
  readonly isTty?: boolean;
  /** Test seam: the processes above this one (tool-call-ancestry.ts). */
  readonly ancestry?: () => readonly ProcessEntry[] | undefined;
}

const HELP = [
  "omega hooks <add|test|import>",
  "",
  "omega hooks add <event> --command <command> [--matcher <pattern>] [--name <name>] [--timeout-ms <ms>] [--json]",
  "  Add a command hook to .omega/hooks.json.",
  "",
  "omega hooks test <event> [--tool <name>] [--reason <text>] [--json]",
  "  Run matching hooks with a sample payload and print the decision and latency.",
  "",
  "omega hooks import <.claude/settings.json> [--yes] [--json]",
  "  Import compatible Claude Code command hooks. Prints the exact commands before writing",
  "  .omega/hooks.json; imported commands still run behind Omega's workspace trust gate.",
  "",
  `Events: ${LIFECYCLE_HOOK_EVENTS.join(", ")}`,
].join("\n");

/** A link at `.omega/hooks.json` that leaves the project came with the repository: Omega never loads its target, so nothing of it is kept. */
function isPlantedLink(file: string, workspace: string): boolean {
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return false;
  try {
    const inside = path.relative(realpathSync(workspace), realpathSync(file));
    return inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
  } catch {
    return true;
  }
}

/** Replace `.omega/hooks.json` by rename, so a link a cloned repository planted there is replaced, never written through. */
function writeHooksFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
  renameSync(temporary, file);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function eventFrom(value: string | undefined): LifecycleHookEvent | undefined {
  return value !== undefined && (LIFECYCLE_HOOK_EVENTS as readonly string[]).includes(value)
    ? (value as LifecycleHookEvent)
    : undefined;
}

function usageError(err: Pick<NodeJS.WriteStream, "write">, message: string): number {
  err.write(`hooks: ${message}\n\n${HELP}\n`);
  return 2;
}

async function readConfig(configPath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(".omega/hooks.json must contain a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { hooks: {} };
    }
    throw error;
  }
}

/** The hooks of one event. A value that is no list holds something a person wrote, so it is never replaced. */
function hookList(byEvent: Record<string, unknown>, event: LifecycleHookEvent): unknown[] {
  const existing = byEvent[event];
  if (existing === undefined) return [];
  if (!Array.isArray(existing))
    throw new Error(`${event} in .omega/hooks.json is not a list of hooks. Make it a list first.`);
  return existing;
}

function addHook(
  config: Record<string, unknown>,
  event: LifecycleHookEvent,
  hook: Record<string, unknown>,
): void {
  const current = config.hooks;
  if (current === undefined) {
    config[event] = [...hookList(config, event), hook];
    return;
  }
  if (Array.isArray(current)) {
    current.push({ event, ...hook });
    return;
  }
  if (typeof current !== "object" || current === null) {
    throw new Error(".omega/hooks.json hooks must be an object or array");
  }
  const byEvent = current as Record<string, unknown>;
  byEvent[event] = [...hookList(byEvent, event), hook];
}
/** How many hooks the config holds, in any of the shapes `addHook` writes. */
function hookCount(config: Record<string, unknown>): number {
  const current = config.hooks;
  if (Array.isArray(current)) return current.length;
  const byEvent = isRecord(current) ? current : config;
  return LIFECYCLE_HOOK_EVENTS.reduce((count, event) => {
    const list = byEvent[event];
    return count + (Array.isArray(list) ? list.length : 0);
  }, 0);
}
/** Whether the config already runs this exact hook for this event. */
function hasHook(
  config: Record<string, unknown>,
  event: LifecycleHookEvent,
  hook: Record<string, unknown>,
): boolean {
  const current = config.hooks;
  const wanted = Array.isArray(current) ? { event, ...hook } : hook;
  const list = Array.isArray(current)
    ? current
    : isRecord(current)
      ? current[event]
      : config[event];
  return Array.isArray(list) && list.some((entry) => isDeepStrictEqual(entry, wanted));
}

/** Refuses a file Omega would not load at all, as one over a limit: then no hook of the project runs, a guard included. */
function assertHooksLoad(config: Record<string, unknown>): void {
  const parsed = parseLifecycleHooksConfig(config);
  if (!parsed.ok && parsed.hooksByEvent === undefined)
    throw new Error(`none of the project's hooks would run after that: ${parsed.errors.join(" ")}`);
}

/** The hooks file as it is now, with the wanted hooks it does not have yet added. */
async function mergeHooks(
  targetPath: string,
  workspace: string,
  hooks: ClaudeHooksImportPreview["config"]["hooks"],
): Promise<{
  readonly config: Record<string, unknown>;
  readonly added: number;
  readonly kept: number;
}> {
  const config = isPlantedLink(targetPath, workspace)
    ? { hooks: {} }
    : await readConfig(targetPath);
  const kept = hookCount(config);
  let added = 0;
  for (const event of LIFECYCLE_HOOK_EVENTS)
    for (const hook of hooks[event] ?? []) {
      if (hasHook(config, event, { ...hook })) continue;
      addHook(config, event, { ...hook });
      added += 1;
    }
  if (added > 0) assertHooksLoad(config);
  return { config, added, kept };
}

async function addCommand(
  args: readonly string[],
  io: Required<Pick<HooksCommandIo, "workspace" | "stdout" | "stderr">>,
): Promise<number> {
  const event = eventFrom(args[0]);
  if (event === undefined)
    return usageError(io.stderr, `event must be one of ${LIFECYCLE_HOOK_EVENTS.join(", ")}`);
  const command = valueAfter(args, "--command");
  if (command === undefined || command.trim().length === 0 || command.startsWith("-")) {
    return usageError(io.stderr, "--command is required");
  }
  const timeoutText = valueAfter(args, "--timeout-ms");
  const timeoutMs = timeoutText === undefined ? undefined : Number(timeoutText);
  if (
    timeoutMs !== undefined &&
    (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000)
  ) {
    return usageError(io.stderr, "--timeout-ms must be between 1 and 30000");
  }
  const configPath = path.join(io.workspace, ".omega", "hooks.json");
  try {
    const config = await readConfig(configPath);
    const hook = {
      ...(valueAfter(args, "--name") !== undefined ? { name: valueAfter(args, "--name") } : {}),
      ...(valueAfter(args, "--matcher") !== undefined
        ? { matcher: valueAfter(args, "--matcher") }
        : {}),
      command,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
    addHook(config, event, hook);
    assertHooksLoad(config);
    writeHooksFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const result = { ok: true, event, configPath, hook };
    if (hasFlag(args, "--json")) io.stdout.write(`${JSON.stringify(result)}\n`);
    else
      io.stdout.write(
        `Added ${event} hook${hook.name === undefined ? "" : ` '${hook.name}'`} to ${configPath}\n`,
      );
    return 0;
  } catch (error) {
    io.stderr.write(`hooks add: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function testCommand(
  args: readonly string[],
  io: Required<Pick<HooksCommandIo, "workspace" | "env" | "stdout" | "stderr">>,
): Promise<number> {
  const event = eventFrom(args[0]);
  if (event === undefined)
    return usageError(io.stderr, `event must be one of ${LIFECYCLE_HOOK_EVENTS.join(", ")}`);
  const toolName = valueAfter(args, "--tool");
  const reason = valueAfter(args, "--reason");
  const result = await runWorkspaceLifecycleHooks({
    workspaceRoot: io.workspace,
    env: io.env,
    event,
    ...(toolName !== undefined ? { toolName } : {}),
    ...(reason !== undefined ? { reason } : {}),
    message: "omega hooks test",
  });
  const output = {
    ok: result.skipped === undefined && result.audit.errors === undefined,
    event,
    trusted: result.trusted,
    ...(result.skipped !== undefined ? { skipped: result.skipped } : {}),
    blocked: result.blocked,
    decision: result.blocked ? "block" : "allow",
    outcomes: result.outcomes,
    audit: result.audit,
  };
  if (hasFlag(args, "--json")) io.stdout.write(`${JSON.stringify(output)}\n`);
  else {
    const last = result.outcomes[result.outcomes.length - 1];
    io.stdout.write(
      `Hook test ${event}: ${output.decision}${last === undefined ? "" : ` · ${last.elapsedMs}ms`}${result.skipped === undefined ? "" : ` · skipped: ${result.skipped}`}\n`,
    );
  }
  return output.ok ? 0 : 1;
}

export const OMEGA_HOOKS_IMPORT_PROTOCOL = "omega-hooks-import/v1" as const;

interface ClaudeHookRule {
  readonly matcher?: unknown;
  readonly hooks?: unknown;
  readonly command?: unknown;
  readonly type?: unknown;
  readonly args?: unknown;
  readonly timeoutMs?: unknown;
  readonly timeout?: unknown;
}

interface ConvertedHook {
  readonly matcher?: string | readonly string[];
  readonly type: "command";
  readonly command: string | readonly string[];
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
}

export interface ClaudeHooksImportPreview {
  readonly config: {
    readonly hooks: Partial<Record<LifecycleHookEvent, readonly ConvertedHook[]>>;
  };
  readonly commands: readonly string[];
  readonly unsupported: readonly string[];
}

const SUPPORTED_EVENTS = new Set<string>(LIFECYCLE_HOOK_EVENTS);
const IMPORT_FLAGS = ["--yes", "--json"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRuleList(value: unknown): ClaudeHookRule[] {
  return Array.isArray(value) ? (value.filter(isRecord) as ClaudeHookRule[]) : [];
}

/**
 * The approval preview shows what will run, byte for byte: control, bidi and zero-width characters are
 * printed as `\u` escapes, so a carriage return or an escape sequence cannot hide part of a command.
 */
function visibleText(text: string): string {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function commandDisplay(command: string | readonly string[], args?: readonly string[]): string {
  if (typeof command !== "string") return JSON.stringify(command);
  return args === undefined || args.length === 0 ? command : `${command} ${args.join(" ")}`;
}

/** Claude Code tool names and the Omega tools that do the same job. */
const CLAUDE_TOOL_NAMES: Readonly<Record<string, readonly string[]>> = {
  Bash: ["shell", "terminal_exec"],
  Edit: ["edit_file"],
  MultiEdit: ["edit_file"],
  Write: ["file_write"],
  Read: ["file_read"],
  Glob: ["find_files"],
  Grep: ["grep"],
  LS: ["file_list"],
  WebFetch: ["web_fetch", "web_fetch_many"],
  WebSearch: ["web_search"],
};

/**
 * Claude matchers are tool-name regexes (`Bash`, `Edit|Write`); Omega matches its own tool names.
 * Returns undefined for a match-everything matcher and null when the matcher cannot be translated.
 */
function translateMatcher(matcher: unknown): string | readonly string[] | undefined | null {
  if (matcher === undefined || matcher === "" || matcher === "*" || matcher === ".*")
    return undefined;
  if (typeof matcher !== "string") return null;
  const names: string[] = [];
  for (const part of matcher.split("|")) {
    const claudeName = part.trim();
    if (!Object.hasOwn(CLAUDE_TOOL_NAMES, claudeName)) return null;
    for (const name of CLAUDE_TOOL_NAMES[claudeName]!) if (!names.includes(name)) names.push(name);
  }
  return names.length === 1 ? names[0]! : names;
}

/** Claude's `timeout` is in seconds; Omega's `timeoutMs` is capped at MAX_HOOK_TIMEOUT_MS. */
function importedTimeoutMs(
  source: ClaudeHookRule,
  label: string,
  unsupported: string[],
): number | undefined {
  const wanted =
    typeof source.timeoutMs === "number" &&
    Number.isFinite(source.timeoutMs) &&
    source.timeoutMs > 0
      ? Math.round(source.timeoutMs)
      : typeof source.timeout === "number" && Number.isFinite(source.timeout) && source.timeout > 0
        ? Math.round(source.timeout * 1000)
        : undefined;
  if (wanted === undefined || wanted <= MAX_HOOK_TIMEOUT_MS) return wanted;
  unsupported.push(
    `${label}: timeout ${wanted}ms is over Omega's limit; imported as ${MAX_HOOK_TIMEOUT_MS}ms`,
  );
  return MAX_HOOK_TIMEOUT_MS;
}

function normalizeCommand(
  rule: ClaudeHookRule,
  label: string,
  unsupported: string[],
): ConvertedHook[] {
  const matcher = translateMatcher(rule.matcher);
  if (matcher === null) {
    unsupported.push(
      `${label}: matcher ${JSON.stringify(rule.matcher)} has no Omega tool equivalent; hook not imported`,
    );
    return [];
  }
  const nested = asRuleList(rule.hooks);
  const sources = nested.length > 0 ? nested : [rule];
  const converted: ConvertedHook[] = [];
  for (const source of sources) {
    if (source.type !== undefined && source.type !== "command") continue;
    if (typeof source.command !== "string" && !Array.isArray(source.command)) continue;
    if (Array.isArray(source.command) && source.command.some((part) => typeof part !== "string"))
      continue;
    const args =
      Array.isArray(source.args) && source.args.every((part) => typeof part === "string")
        ? (source.args as string[])
        : undefined;
    const command = Array.isArray(source.command)
      ? (source.command as string[])
      : (source.command as string);
    const timeoutMs = importedTimeoutMs(source, label, unsupported);
    converted.push({
      ...(matcher !== undefined ? { matcher } : {}),
      type: "command",
      command,
      ...(args !== undefined ? { args } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }
  return converted;
}

/** Convert Claude Code's settings.json hook shape without executing or trusting any command. */
export function convertClaudeCodeHooks(raw: unknown): ClaudeHooksImportPreview {
  if (!isRecord(raw) || !isRecord(raw.hooks)) {
    return {
      config: { hooks: {} },
      commands: [],
      unsupported: ["settings.json must contain a hooks object"],
    };
  }

  const hooks: Partial<Record<LifecycleHookEvent, ConvertedHook[]>> = {};
  const commands: string[] = [];
  const unsupported: string[] = [];
  for (const [event, value] of Object.entries(raw.hooks)) {
    if (!SUPPORTED_EVENTS.has(event)) {
      unsupported.push(`${event}: event is not supported by Omega`);
      continue;
    }
    const converted: ConvertedHook[] = [];
    for (const [index, rule] of asRuleList(value).entries()) {
      const before = unsupported.length;
      const rules = normalizeCommand(rule, `${event}[${index}]`, unsupported);
      if (rules.length === 0) {
        if (unsupported.length === before)
          unsupported.push(`${event}[${index}]: no command hook found`);
        continue;
      }
      converted.push(...rules);
      for (const hook of rules)
        commands.push(
          `${event}${hook.matcher === undefined ? "" : ` matcher=${JSON.stringify(hook.matcher)}`}: ${commandDisplay(hook.command, hook.args)}`,
        );
    }
    if (converted.length > 0) hooks[event as LifecycleHookEvent] = converted;
  }
  return { config: { hooks }, commands, unsupported };
}

function unknownImportFlags(args: readonly string[]): string[] {
  return args.filter(
    (arg) => arg.startsWith("--") && !IMPORT_FLAGS.includes(arg as (typeof IMPORT_FLAGS)[number]),
  );
}

async function confirmImport(io: HooksCommandIo, question: string): Promise<boolean> {
  if (io.confirm !== undefined) return io.confirm(question);
  if (io.isTty === false || !process.stdin.isTTY) return false;
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await readline.question(`${question} [y/N] `);
    return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
  } finally {
    readline.close();
  }
}

async function importHooks(
  args: readonly string[],
  io: HooksCommandIo,
  out: (text: string) => void,
): Promise<number> {
  const unknown = unknownImportFlags(args);
  if (unknown.length > 0) {
    out(
      `Nothing was imported: unknown flag(s) ${unknown.join(", ")}. Supported: ${IMPORT_FLAGS.join(", ")}\n`,
    );
    return 2;
  }
  const sourceArg = args.find((arg) => !arg.startsWith("--"));
  if (sourceArg === undefined) {
    out("Usage: omega hooks import <.claude/settings.json> [--yes] [--json]\n");
    return 2;
  }
  const cwd = path.resolve(io.workspace ?? process.cwd());
  const sourcePath = path.resolve(cwd, sourceArg);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(sourcePath, "utf8")) as unknown;
  } catch (error) {
    out(
      `Nothing was imported: cannot read ${sourcePath}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  const preview = convertClaudeCodeHooks(raw);
  if (preview.commands.length === 0) {
    out(`Nothing was imported: no supported command hooks found in ${sourcePath}.\n`);
    for (const issue of preview.unsupported) out(`  - ${visibleText(issue)}\n`);
    return 1;
  }

  const targetPath = path.join(cwd, ".omega", "hooks.json");
  // Hooks that are already there stay: one of them may be what keeps a command from running.
  let added: number;
  let kept: number;
  const cannotAdd = (error: unknown): number => {
    out(
      `Nothing was imported: cannot add to ${targetPath}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  };
  try {
    ({ added, kept } = await mergeHooks(targetPath, cwd, preview.config.hooks));
  } catch (error) {
    return cannotAdd(error);
  }
  const result = {
    protocol: OMEGA_HOOKS_IMPORT_PROTOCOL,
    source: sourcePath,
    target: targetPath,
    commands: preview.commands,
    unsupported: preview.unsupported,
    added,
    kept,
    imported: false,
  };
  if (args.includes("--json")) {
    out(`${JSON.stringify(result)}\n`);
  } else {
    out(
      `Found ${preview.commands.length} command hook${preview.commands.length === 1 ? "" : "s"} in ${sourcePath}:\n`,
    );
    for (const command of preview.commands) out(`  ${visibleText(command)}\n`);
    for (const issue of preview.unsupported) out(`  skipped: ${visibleText(issue)}\n`);
  }

  const stays = (count: number): string =>
    count === 0
      ? ""
      : ` The ${count} hook${count === 1 ? "" : "s"} already there stay${count === 1 ? "s" : ""}.`;
  if (added === 0) {
    if (!args.includes("--json")) out(`Nothing to import: ${targetPath} already has them.\n`);
    return 0;
  }
  const approved =
    args.includes("--yes") ||
    (await confirmImport(
      io,
      `${stays(kept).trimStart()}${kept === 0 ? "" : " "}Trust these exact commands and add them to ${targetPath}?`,
    ));
  if (!approved) {
    out("Import cancelled; no commands were trusted and no files were changed.\n");
    return 1;
  }

  // The file may have changed while the question was open: another hook added there must stay.
  let config: Record<string, unknown>;
  try {
    ({ config, added, kept } = await mergeHooks(targetPath, cwd, preview.config.hooks));
    if (added > 0) writeHooksFile(targetPath, `${JSON.stringify(config, null, 2)}\n`);
  } catch (error) {
    return cannotAdd(error);
  }
  if (args.includes("--json")) {
    out(`${JSON.stringify({ ...result, added, kept, imported: true })}\n`);
  } else {
    out(
      `Imported ${added} command hook${added === 1 ? "" : "s"} into ${targetPath}.${stays(kept)}\n`,
    );
  }
  return 0;
}

export async function hooksCommand(
  args: readonly string[],
  io: HooksCommandIo = {},
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const workspace = io.workspace ?? process.cwd();
  const common = { workspace, stdout: out, stderr: err } as const;
  const sub = args[0] ?? "help";
  if (sub === "help" || sub === "--help" || sub === "-h") {
    out.write(`${HELP}\n`);
    return 0;
  }
  // A hook runs on every matching tool call, so a model's own shell must not add one: the same rule, and the same
  // check (marker or process ancestry), as `omega permissions trust-directory`. Not a security boundary.
  const underToolCall =
    sub === "add" || sub === "import"
      ? omegaToolCallContext(io.env ?? process.env, (io.ancestry ?? processAncestry)())
      : undefined;
  if (underToolCall !== undefined) {
    err.write(
      `omega hooks ${sub}: nothing was written. It is running under an Omega tool call (${underToolCall}); add hooks from your own terminal.\n`,
    );
    return 1;
  }
  if (sub === "add") return await addCommand(args.slice(1), common);
  if (sub === "test")
    return await testCommand(args.slice(1), { ...common, env: io.env ?? process.env });
  if (sub === "import")
    return await importHooks(args.slice(1), { ...io, workspace }, (text) => {
      out.write(text);
    });
  return usageError(err, `unknown subcommand '${sub}'`);
}
