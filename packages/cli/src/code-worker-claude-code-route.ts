import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CLAUDE_CODE_DEFAULT_PERMISSION_MODE,
  claudeCodePermissionModeProblem,
  claudeCodeRefusalLines,
  findClaudeCodeBinary,
  runClaudeCodeWorker,
  type ClaudeCodePermissionMode,
  type ClaudeCodeWorkerRun
} from "@omega/code-worker-adapter";
import { codeWorkerArgumentPosition, codeWorkerEqualsFormMessage, codeWorkerFlagForMessage, codeWorkerUnrecognisedOption } from "./code-worker-equals-form.js";

/**
 * `omega code-worker chat --provider claude-code`: the Claude subscription route.
 *
 * The task runs in the user's own, unmodified Claude Code (`claude`), signed in with the user's own
 * Claude account through Anthropic's flow. Omega starts it in the sandbox root with
 * `-p --output-format json --permission-mode <mode>`, writes the task to its standard input, removes
 * ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN from its environment (so it uses that sign-in), and
 * reports the one JSON result it prints. Omega reads no Claude credential and sends no request itself.
 *
 * The mode is Claude Code's `default` unless this command line names another (lead ruling 104, Q-d).
 * `acceptEdits` also needs `--allow-accept-edits`, and `bypassPermissions` needs
 * `--allow-bypass-permissions`; the route reads both from its own arguments only, never from the
 * environment, a config file, a profile or a parent process. A tool call Claude Code refuses in this
 * unattended run makes the run `refused` (exit 1), and the output lists each one with the flags it names.
 *
 * Claude Code runs its own agent loop and tools, so the Omega runtime's flags (mailboxes, interactive
 * sessions, patch capture, receipts, sandboxes) do not apply to it; each is refused by name.
 */

export const CLAUDE_CODE_PROVIDER = "claude-code";

/** Flags this route reads, each followed by a value. */
const VALUE_FLAGS = new Set([
  "--provider",
  "--task",
  "--input",
  "--prompt",
  "--task-file",
  "--input-file",
  "--prompt-file",
  "--sandbox-root",
  "--cwd",
  "--model",
  "--max-turns",
  "--resume",
  "--permission-mode",
  "--claude-bin",
  "--out"
]);

/** Flags this route reads that take no value, the two permission opt-ins among them. */
const BOOLEAN_FLAGS = new Set(["--json", "--stdin", "--allow-accept-edits", "--allow-bypass-permissions"]);

const ROUTE_FLAGS_TEXT =
  "It takes the task (--task, --task-file, --stdin or a positional), --sandbox-root/--cwd, --model, --max-turns, " +
  "--resume <session-id>, --permission-mode (with --allow-accept-edits or --allow-bypass-permissions), " +
  "--claude-bin, --json and --out.";

export interface ClaudeCodeRouteIo {
  readonly stdout?: { write(value: string): unknown };
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}

/** The route's flags, read by {@link parseClaudeCodeRouteArgs}. */
export interface ClaudeCodeRouteArgs {
  /** Each value flag and the argument after it. */
  readonly values: ReadonlyMap<string, string>;
  /** The flags that take no value. */
  readonly flags: ReadonlySet<string>;
}

/**
 * Read the route's flags, or throw a usage error before anything runs: a flag the route cannot honour
 * (named by its flag name, never its value), the `--flag=value` form, a value flag with no value or given
 * twice, and both `--sandbox-root` and `--cwd`. Tokens that do not start with `-` are the task and are skipped.
 */
export function parseClaudeCodeRouteArgs(args: readonly string[]): ClaudeCodeRouteArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("-")) continue;
    const equals = token.indexOf("=");
    const name = equals === -1 ? token : token.slice(0, equals);
    if (!VALUE_FLAGS.has(name) && !BOOLEAN_FLAGS.has(name)) {
      throw new Error(
        `--provider ${CLAUDE_CODE_PROVIDER} runs Claude Code's own agent loop and cannot honour ${codeWorkerFlagForMessage(token, codeWorkerUnrecognisedOption(codeWorkerArgumentPosition(index)))}. ${ROUTE_FLAGS_TEXT}`
      );
    }
    if (equals !== -1) {
      throw new Error(codeWorkerEqualsFormMessage(name));
    }
    if (BOOLEAN_FLAGS.has(name)) {
      flags.add(name);
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${name} needs a value: write ${name} <value>.`);
    }
    if (values.has(name)) {
      throw new Error(`${name} is given more than once; give it once.`);
    }
    values.set(name, value);
    index += 1;
  }
  if (values.has("--sandbox-root") && values.has("--cwd")) {
    throw new Error("Give --sandbox-root or --cwd, not both.");
  }
  return { values, flags };
}

/** The permission settings a run gets ({@link claudeCodeRoutePermissions}). */
export interface ClaudeCodeRoutePermissions {
  readonly permissionMode: ClaudeCodePermissionMode;
  readonly allowAcceptEdits: boolean;
  readonly allowBypassPermissions: boolean;
}

/**
 * The permission mode and opt-ins from this command line, and nothing else: `default` when no
 * `--permission-mode` is given. Throws a usage error for a mode the route does not run, for
 * `acceptEdits` or `bypassPermissions` without its opt-in, and for an opt-in whose mode is not named.
 */
export function claudeCodeRoutePermissions(parsed: ClaudeCodeRouteArgs): ClaudeCodeRoutePermissions {
  const permissionMode = (parsed.values.get("--permission-mode") ?? CLAUDE_CODE_DEFAULT_PERMISSION_MODE) as ClaudeCodePermissionMode;
  const allowAcceptEdits = parsed.flags.has("--allow-accept-edits");
  const allowBypassPermissions = parsed.flags.has("--allow-bypass-permissions");
  const problem = claudeCodePermissionModeProblem({ permissionMode, allowAcceptEdits, allowBypassPermissions });
  if (problem !== undefined) throw new Error(problem);
  for (const [optIn, mode, given] of [
    ["--allow-accept-edits", "acceptEdits", allowAcceptEdits],
    ["--allow-bypass-permissions", "bypassPermissions", allowBypassPermissions]
  ] as const) {
    if (given && permissionMode !== mode) {
      throw new Error(
        `${optIn} is the opt-in for --permission-mode ${mode}, which this command does not name: ` +
          `add --permission-mode ${mode}, or drop ${optIn}.`
      );
    }
  }
  return { permissionMode, allowAcceptEdits, allowBypassPermissions };
}

function positiveInteger(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} must be a positive whole number (the value given is not shown).`);
  }
  return value;
}

/**
 * Run one task through the user's Claude Code. Throws before starting on a usage error or when Claude
 * Code is not installed; otherwise returns 0 when Claude Code reported success and refused no tool
 * call, and 1 when it refused one (the output lists it with the flags it names) or did not succeed.
 */
export async function runClaudeCodeCodeWorker(
  args: readonly string[],
  task: string,
  io: ClaudeCodeRouteIo
): Promise<number> {
  const parsed = parseClaudeCodeRouteArgs(args);
  const permissions = claudeCodeRoutePermissions(parsed);
  const model = parsed.values.get("--model");
  const maxTurns = positiveInteger(parsed.values.get("--max-turns"), "--max-turns");
  const resumeSessionId = parsed.values.get("--resume");
  const env = io.env ?? process.env;
  const commandCwd = io.cwd ?? process.cwd();
  const explicitPath = parsed.values.get("--claude-bin");
  const found = findClaudeCodeBinary({
    env,
    ...(explicitPath !== undefined ? { explicitPath: path.resolve(commandCwd, explicitPath) } : {})
  });
  if (!found.ok) {
    throw new Error(found.reason);
  }
  const cwd = path.resolve(commandCwd, parsed.values.get("--sandbox-root") ?? parsed.values.get("--cwd") ?? ".");
  await mkdir(cwd, { recursive: true });
  const run = await runClaudeCodeWorker({
    binary: found.path,
    task,
    cwd,
    env,
    ...permissions,
    ...(model !== undefined ? { model } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
    ...(io.signal !== undefined ? { signal: io.signal } : {})
  });
  const outPath = parsed.values.get("--out");
  if (outPath !== undefined) {
    const file = path.resolve(commandCwd, outPath);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(run, null, 2)}\n`);
  }
  io.stdout?.write(parsed.flags.has("--json") ? `${JSON.stringify(run, null, 2)}\n` : claudeCodeRunText(run));
  return run.ok ? 0 : 1;
}

/**
 * The human-readable report of one Claude Code run. A refused run lists each refused call with the flags
 * it names ({@link claudeCodeRefusalLines}): none under `bypassPermissions`.
 */
export function claudeCodeRunText(run: ClaudeCodeWorkerRun): string {
  const lines: string[] = [];
  if (run.status === "success") {
    if (run.result?.result !== undefined) lines.push(run.result.result);
  } else if (run.status === "refused") {
    const refusals = run.refusals ?? [];
    lines.push(
      `Claude Code refused ${refusals.length} tool call${refusals.length === 1 ? "" : "s"} under --permission-mode ${run.permissionMode}:`
    );
    for (const line of claudeCodeRefusalLines(refusals)) lines.push(`  - ${line}`);
    if (run.result?.result !== undefined) lines.push(`Claude Code said: ${run.result.result}`);
    if (run.result !== undefined && (run.result.subtype !== "success" || run.result.isError)) {
      lines.push(`Claude Code also reported ${run.result.subtype}.`);
    }
  } else {
    lines.push(`Claude Code did not finish the task: ${run.reason ?? "unknown reason"}`);
    const limit = run.result?.usageLimit;
    const sessionId = run.result?.sessionId;
    if (limit !== undefined) {
      lines.push(`Wait for the usage limit to reset${limit.resetAt !== undefined ? `; it resets at ${limit.resetAt}` : ""}, then resume the same session:`);
      if (sessionId !== undefined) {
        lines.push(`  omega code-worker chat --provider claude-code --resume ${sessionId} --task "continue the task"`);
      }
    }
    if (run.stderrTail !== undefined) lines.push(run.stderrTail);
  }
  const usage = run.result?.usage;
  const facts = [
    `claude-code: ${run.binary}`,
    `cwd ${run.cwd}`,
    `health ${run.health.state}`,
    `permission mode ${run.permissionMode}`,
    `exit ${run.exitCode ?? "none"}`,
    ...(run.result?.numTurns !== undefined ? [`${run.result.numTurns} turn${run.result.numTurns === 1 ? "" : "s"}`] : []),
    ...(run.result?.sessionId !== undefined ? [`session ${run.result.sessionId}`] : []),
    ...(usage?.inputTokens !== undefined ? [`${usage.inputTokens} input tokens`] : []),
    ...(usage?.outputTokens !== undefined ? [`${usage.outputTokens} output tokens`] : [])
  ];
  lines.push(`(${facts.join(" · ")})`);
  return `${lines.join("\n")}\n`;
}
