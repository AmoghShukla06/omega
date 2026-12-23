import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { modelRetryEnabled, type AgentSpec } from "@omega/core";
import { createProviderFromModel, NATIVE_PROTOCOL_VENDOR_INFO, type CreateProviderFromModelOptions, type ModelProvider } from "@omega/core";
import { parseStrictFlags, refuseStrictFlags } from "./strict-flags.js";
import { RUN_FLAG_TABLE } from "./strict-flag-tables.js";

/**
 * `omega run`'s arguments with every `--flag=value` split, or undefined after refusing a flag `omega run`
 * does not read (exit code 2, the message on standard error, nothing run). `--polcy release` and
 * `--policy=release` used to run without the release gate and exit 0.
 */
export function strictRunArgs(args: readonly string[]): string[] | undefined {
  const parsed = parseStrictFlags(args, RUN_FLAG_TABLE);
  if (parsed.ok) return flagShapedValueRefused(parsed.args) ? undefined : parsed.args;
  process.exitCode = refuseStrictFlags(process.stdout, false, parsed);
  return undefined;
}

/**
 * True, after refusing with exit code 2, when a value flag's value is the name of one of `omega run`'s own flags
 * (`--reason=--no-route-policy`): the command reads its flags by name, so that value would also switch the flag on. Any
 * other value, `--policy=--odd` included, reaches its reader as before. The refusal names the flag and that value (only ever a flag-table name).
 */
function flagShapedValueRefused(args: readonly string[]): boolean {
  const valueFlags = new Set(RUN_FLAG_TABLE.valueFlags);
  const flagNames = new Set([...RUN_FLAG_TABLE.valueFlags, ...RUN_FLAG_TABLE.booleanFlags]);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") return false;
    if (!valueFlags.has(token)) continue;
    const value = args[index + 1];
    if (value !== undefined && flagNames.has(value)) {
      process.stderr.write(`omega run: ${token} got "${value}", which is also an omega run flag, so it is ambiguous; give ${token} a different value.\nNothing was run. A prompt that starts with "--" goes after a bare --; \`omega run --help\` lists its options.\n`);
      process.exitCode = 2;
      return true;
    }
    index += 1;
  }
  return false;
}

/** The arguments the command reads its flags from: those before a bare `--` (after it, everything is the prompt). */
export function runFlagArgs(args: readonly string[]): string[] {
  const end = args.indexOf("--");
  return end < 0 ? [...args] : args.filter((_, index) => index < end);
}

/**
 * The words `omega run` was given that are no flag and no flag's value, in order: a loose word is the prompt. Everything
 * after a bare `--` counts. `args` are the output of {@link strictRunArgs}, where every `--flag=value` is already split.
 */
function looseRunArguments(args: readonly string[]): { readonly loose: string[]; readonly input: boolean; readonly inputValue?: string; readonly dashed: boolean } {
  const valueFlags = new Set(RUN_FLAG_TABLE.valueFlags);
  const loose: string[] = [];
  let input = false;
  let inputValue: string | undefined;
  let dashed = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      loose.push(...args.slice(index + 1));
      break;
    }
    if (token.startsWith("--") && token.length > 2) {
      // --input counts only where it stands as a flag, never as another flag's value (`--reason=--input`); its value is
      // read here too, by position, so a search for the token cannot pick another flag's value (lens 14871 A1).
      if (token === "--input") { input = true; inputValue = args[index + 1]; }
      if (valueFlags.has(token)) index += 1;
      continue;
    }
    // A loose `-x` before `--` is most likely a mistyped flag, not a prompt.
    if (token.startsWith("-") && token.length > 1) dashed = true;
    loose.push(token);
  }
  return { loose, input, ...(inputValue === undefined ? {} : { inputValue }), dashed };
}

/**
 * The prompt typed after `omega run` (`omega run --spec S hello`), or undefined when there is none. A loose word is never
 * dropped: more than one, one together with --input, one that starts with `-` before `--`, or an empty one, is refused
 * with exit code 2 and nothing run, returned as `refused`. The refusal does not repeat what was typed, since a prompt
 * may carry a secret.
 */
export function runPromptFromArgs(args: readonly string[]): { readonly prompt?: string; readonly input?: string; readonly refused?: true } {
  const { loose, input, inputValue, dashed } = looseRunArguments(args);
  if (loose.length === 0) return inputValue === undefined ? {} : { input: inputValue };
  if (loose.length === 1 && !input && !dashed && loose[0] !== "") return { prompt: loose[0]! };
  const reason = input
    ? "the prompt was given twice, as --input and as a loose argument; give it once."
    : loose.length > 1
      ? `got ${loose.length} loose words; quote the prompt as one argument ("like this"), or give it as --input "<text>".`
      : dashed
        ? "a loose argument starts with - but is not an omega run flag; put a prompt that starts with - after a bare --, or give it as --input \"<text>\"."
        : "the prompt is empty; type some text in quotes, or give it as --input \"<text>\".";
  process.stderr.write(`omega run: ${reason}\nNothing was run. \`omega run --help\` lists its options.\n`);
  process.exitCode = 2;
  return { refused: true };
}

/**
 * The spec's sandbox made runnable from where the spec lives. A relative `root` of a `local` or `docker`
 * sandbox resolves against the spec's folder, not the shell's working directory, and when it names a folder
 * inside the spec's folder that does not exist yet, it is created (owner-only): `omega init` puts
 * `.omega/workspace` under the gitignored `.omega/`, so a fresh clone has none.
 */
export async function prepareRunSpecSandbox(agent: AgentSpec, specPath: string): Promise<AgentSpec> {
  const sandbox = agent.sandbox;
  if (sandbox === undefined || (sandbox.mode !== "local" && sandbox.mode !== "docker") || sandbox.root === undefined || path.isAbsolute(sandbox.root)) {
    return agent;
  }
  const specDir = path.resolve(path.dirname(specPath));
  const root = path.resolve(specDir, sandbox.root);
  if (root.startsWith(`${specDir}${path.sep}`)) {
    await mkdir(root, { recursive: true, mode: 0o700 });
  }
  return { ...agent, sandbox: { ...sandbox, root } };
}

/**
 * Produce a safe JSON parse failure reason without echoing raw file content prefixes
 * (V8's `SyntaxError.message` includes leading file bytes such as `Unexpected token '#', "##\\n# User "...`).
 */
export function sanitizeJsonParseError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/^Unexpected end of JSON input/i.test(message)) {
    return "unexpected end of JSON input";
  }
  const location = /\bat position \d+(?: \(line \d+ column \d+\))?|\bat line \d+ column \d+/i.exec(message)?.[0];
  return location !== undefined ? `invalid JSON syntax ${location}` : "invalid JSON syntax";
}

/** Read the spec for `omega run` (or `command`), naming the file and the `--spec` flag when it is missing or is not JSON. */
export async function readRunSpecJson(specPath: string, command = "omega run"): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(specPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`${command}: cannot read the agent spec ${specPath}: no such file. Pass --spec <file> (default omega.agent.json).${specHereHint(command)}`);
    }
    throw error;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, "")); // a UTF-8 BOM (Notepad, PowerShell) is not JSON syntax
  } catch (error) {
    throw new Error(`${command}: the agent spec ${specPath} is not valid JSON: ${sanitizeJsonParseError(error)}`);
  }
}

/**
 * RC walk 3 R4: where the spec named is missing but this folder has omega.agent.json (an `omega init` project), the
 * error ends with the command that works here. Empty otherwise, and for the default spec itself, which is then missing.
 */
function specHereHint(command: string): string {
  if (!existsSync("omega.agent.json")) return "";
  return ` This folder has omega.agent.json: ${command} --spec omega.agent.json${command === "omega run" ? " --input \"...\"" : ""}`;
}

/**
 * A provider from @omega/core's own `vendor:model` routes, for a `--backend` the connect store does not
 * know (cohere, bedrock, azure, ...). Never called for a vendor the store knows: a missing key there is the
 * store's own message. Returns the reason instead of a provider when `--model` is missing, a key variable
 * is unset (so the prompt is never sent unauthenticated), or core has no route. `call` is what the chat sets: its fetch and stall limits. `maxRetries` caps refused and dropped requests together; 0 turns that retry off.
 */
export function coreRouteProvider(
  backend: string | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv, { maxRetries, ...call }: Pick<CreateProviderFromModelOptions, "fetch" | "firstByteTimeoutMs" | "streamIdleTimeoutMs"> & { readonly maxRetries?: number | undefined } = {}
): { readonly provider: ModelProvider } | { readonly reason: string } {
  if (backend === undefined || backend.length === 0) return { reason: "--backend needs a vendor name" };
  if (model === undefined || model.length === 0) {
    return { reason: `unknown custom provider: ${backend}. If it is a vendor Omega routes natively (cohere, bedrock, azure, ...), also pass --model <id>.` };
  }
  const info = NATIVE_PROTOCOL_VENDOR_INFO.find((entry) => entry.vendor === backend.toLowerCase());
  for (const group of info?.requiredEnv ?? []) {
    if (!group.some((name) => (env[name] ?? "").length > 0)) {
      return { reason: `No ${backend} credential found. Set ${group.join(" or ")}.` };
    }
  }
  try {
    // `omega run` sends a call the vendor refuses (429, 502, 503, 504, 529) again, as `runAgent` does.
    return { provider: createProviderFromModel(`${backend}:${model}`, { ...call, env, retry: maxRetries !== 0 && modelRetryEnabled(env.OMEGA_MODEL_RETRY, true) ? { resendStreamCutBeforeOutput: true, resendGatewayErrorStatus: true, ...(maxRetries === undefined ? { connectionBackoff: {} } : { maxRetries, connectionBackoff: { maxResends: maxRetries } }) } : false, totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env) }) };
  } catch (error) {
    return { reason: maskCaughtErrorText(error, (error as Error).message) };
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above stay put.
import { clientModelTotalTimeoutMs } from "./model-total-timeout.js";

/**
 * Read a JSON file named on the command line of `command`. A leading UTF-8 BOM (Notepad, PowerShell) is dropped. Invalid
 * JSON is reported by file name and position only: V8's own message quotes the start of the file. A missing file keeps
 * its ENOENT error.
 */
export async function readJsonInput(filePath: string, command: string): Promise<unknown> {
  const text = await readFile(filePath, "utf8");
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch (error) {
    throw new Error(`${command}: invalid JSON in ${filePath}: ${sanitizeJsonParseError(error)}`);
  }
}
