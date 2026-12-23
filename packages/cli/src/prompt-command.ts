import { readFile } from "node:fs/promises";
import {
  FilePromptRegistry,
  createPromptVersionFromAgentSpec,
  diffPromptVersions,
  parseAgentSpec,
  promptVersionDiffToJson,
  promptVersionToJson,
  renderPromptVersion,
  summarizePromptVersion,
  type JsonObject,
  type JsonValue,
  type PromptRegistry,
  type PromptTemplateRole,
  type PromptVariable,
  type PromptVersionFilter,
  type PromptVersionCreateInput,
  type PromptVariableType,
  type PromptVersion
} from "@omega/core";
import { promptRemoteCommand } from "./prompt-remote.js"; import { fileReadReason } from "./file-read-reason.js";
import { readStdinBounded } from "./stdin-input.js";
import { PROMPT_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";

export interface PromptCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
  /** Where remote commands write errors (default: standard error). */
  readonly stderr?: {
    write(chunk: string): unknown;
  };
  readonly stdin: AsyncIterable<Buffer | string>;
}

const DEFAULT_PROMPT_STORE = ".omega/prompts.json";
const PROMPT_ROLES = ["system", "developer", "user", "assistant", "template"] as const;
const PROMPT_VARIABLE_TYPES = ["string", "number", "boolean", "json"] as const;

export async function promptCommand(args: string[], io: PromptCommandIo = { stdout: process.stdout, stdin: process.stdin }): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);

  if (!command || command === "help" || command === "--help") {
    printPromptHelp(io);
    return 0;
  }

  // push and pull always talk to a Studio server; list, get and diff do when a server connection is given.
  const remote = await promptRemoteCommand(args, io);
  if (remote !== undefined) {
    return remote;
  }

  if (command === "version" || command === "create") {
    await promptCreate(commandArgs, io);
    return 0;
  }

  if (command === "from-spec") {
    await promptFromSpec(commandArgs, io);
    return 0;
  }

  if (command === "list" || command === "ls") {
    await promptList(commandArgs, io);
    return 0;
  }

  if (command === "get") {
    await promptGet(commandArgs, io);
    return 0;
  }

  if (command === "render") {
    await promptRender(commandArgs, io);
    return 0;
  }

  if (command === "diff") {
    await promptDiff(commandArgs, io);
    return 0;
  }

  throw new Error(`Unknown prompt command: ${command}`);
}

function printPromptHelp(io: PromptCommandIo = { stdout: process.stdout, stdin: process.stdin }): void {
  io.stdout.write(`omega prompt

Commands:
${renderFamilyHelp(PROMPT_COMMANDS)}
  omega prompt list|get|diff ... --server <url> --token-file <path> [--prompt-id id]

Pass --server and --token-file to read prompts from a Studio server with list, get or diff; OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE, or a profile, never make them remote on their own. A remote get or diff needs --prompt-id; a remote list does not. push and pull also take the environment pair; push changes the server, so it never uses a profile.

Templates infer {{variables}} automatically. Use --variable name:type:required, --variable name:type:optional, or --variable name:type=default to pin types and defaults.
`);
}

async function promptCreate(args: string[], io: PromptCommandIo): Promise<void> {
  const store = promptStoreFromArgs(args);
  const name = valueAfter(args, "--name");
  const template = await templateFromArgs(args, io);
  if (!name) {
    throw new Error("Usage: omega prompt version --name <name> --template <template>");
  }
  const input: PromptVersionCreateInput = cleanPromptInput({
    promptId: valueAfter(args, "--prompt-id"),
    name,
    template,
    role: roleFromArgs(args),
    model: valueAfter(args, "--model"),
    label: valueAfter(args, "--label"),
    authorId: valueAfter(args, "--author-id"),
    previousVersionId: valueAfter(args, "--previous-version-id"),
    tags: tagsFromArgs(args),
    variables: variablesFromArgs(args),
    metadata: metadataFromArgs(args)
  });
  const version = await store.createVersion(input);
  output(io, args, { store: storePathFromArgs(args), version: promptVersionToJson(version) }, [
    `prompt ${version.id} v${version.version} stored (${version.promptId})`
  ]);
}

async function promptFromSpec(args: string[], io: PromptCommandIo): Promise<void> {
  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  const agent = parseAgentSpec(JSON.parse(await readFile(specPath, "utf8")));
  const store = promptStoreFromArgs(args);
  const version = await store.createVersion(createPromptVersionFromAgentSpec(agent, cleanPromptFromSpecOptions({
    promptId: valueAfter(args, "--prompt-id"),
    label: valueAfter(args, "--label"),
    authorId: valueAfter(args, "--author-id"),
    tags: tagsFromArgs(args),
    metadata: metadataFromArgs(args)
  })));
  output(io, args, { store: storePathFromArgs(args), spec: specPath, version: promptVersionToJson(version) }, [
    `prompt ${version.id} v${version.version} captured from ${specPath} (${version.promptId})`
  ]);
}

async function promptList(args: string[], io: PromptCommandIo): Promise<void> {
  const store = promptStoreFromArgs(args);
  const versions = await store.listVersions(cleanPromptFilter({
    promptId: valueAfter(args, "--prompt-id"),
    tag: valueAfter(args, "--tag"),
    tags: valuesAfter(args, "--tags").flatMap((value) => value.split(",")),
    limit: optionalInt(args, "--limit")
  }));
  output(io, args, {
    store: storePathFromArgs(args),
    count: versions.length,
    versions: versions.map((version) => hasFlag(args, "--full") ? promptVersionToJson(version) : summarizePromptVersion(version))
  }, versions.map((version) => `${version.id} v${version.version} ${version.promptId} ${version.name}`));
}

async function promptGet(args: string[], io: PromptCommandIo): Promise<void> {
  const store = promptStoreFromArgs(args);
  const id = firstPositionalArg(args, PROMPT_GET_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const version = await resolvePromptVersion(store, id, args);
  output(io, args, { store: storePathFromArgs(args), version: promptVersionToJson(version) }, [
    `${version.id} v${version.version} ${version.promptId}\n${version.template}`
  ]);
}

async function promptRender(args: string[], io: PromptCommandIo): Promise<void> {
  const store = promptStoreFromArgs(args);
  const id = firstPositionalArg(args, PROMPT_RENDER_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const version = await resolvePromptVersion(store, id, args);
  const rendered = renderPromptVersion(version, { values: renderValuesFromArgs(args) });
  output(io, args, { store: storePathFromArgs(args), version: summarizePromptVersion(version), render: rendered }, [rendered.rendered]);
}

async function promptDiff(args: string[], io: PromptCommandIo): Promise<void> {
  const store = promptStoreFromArgs(args);
  const fromId = valueAfter(args, "--from");
  const toId = valueAfter(args, "--to");
  if (!fromId || !toId) {
    throw new Error("Usage: omega prompt diff --from <versionId> --to <versionId>");
  }
  const from = await requiredPromptVersion(store, fromId);
  const to = await requiredPromptVersion(store, toId);
  const diff = diffPromptVersions(from, to);
  output(io, args, { store: storePathFromArgs(args), diff: promptVersionDiffToJson(diff) }, [
    `prompt diff ${diff.changed ? "changed" : "unchanged"} (${diff.changes.length} changes)`,
    ...diff.changes.map((change) => `${change.status} ${change.path}`)
  ]);
}

async function resolvePromptVersion(store: PromptRegistry, id: string | undefined, args: string[]): Promise<PromptVersion> {
  if (id === "latest") {
    const promptId = valueAfter(args, "--prompt-id");
    if (!promptId) {
      throw new Error("Resolving latest prompt requires --prompt-id <id>.");
    }
    const latest = await store.latestVersion(promptId);
    if (latest === undefined) {
      throw new Error(`Prompt not found: ${promptId}`);
    }
    return latest;
  }
  if (!id) {
    throw new Error("Expected prompt version id or latest.");
  }
  return requiredPromptVersion(store, id);
}

async function requiredPromptVersion(store: PromptRegistry, id: string): Promise<PromptVersion> {
  const version = await store.getVersion(id);
  if (version === undefined) {
    throw new Error(`Prompt version not found: ${id}`);
  }
  return version;
}

async function templateFromArgs(args: string[], io: PromptCommandIo): Promise<string> {
  const inline = valueAfter(args, "--template");
  if (inline !== undefined) {
    return inline;
  }
  const templateFile = valueAfter(args, "--template-file");
  if (templateFile === "-") {
    return readStdin(io.stdin);
  }
  if (templateFile !== undefined) {
    return readTemplateFile(templateFile);
  }
  throw new Error("Expected --template <text> or --template-file <path|->.");
}

function promptStoreFromArgs(args: string[]): FilePromptRegistry {
  return new FilePromptRegistry(storePathFromArgs(args));
}

function storePathFromArgs(args: string[]): string {
  return valueAfter(args, "--store") ?? DEFAULT_PROMPT_STORE;
}

function roleFromArgs(args: string[]): PromptTemplateRole | undefined {
  const role = valueAfter(args, "--role");
  if (role === undefined) {
    return undefined;
  }
  if (PROMPT_ROLES.includes(role as PromptTemplateRole)) {
    return role as PromptTemplateRole;
  }
  throw new Error(`Unsupported prompt role: ${role}`);
}

function cleanPromptInput(input: Record<string, unknown>): PromptVersionCreateInput {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as unknown as PromptVersionCreateInput;
}

function cleanPromptFromSpecOptions(options: Record<string, unknown>): {
  readonly promptId?: string;
  readonly label?: string;
  readonly authorId?: string;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
} {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as {
    readonly promptId?: string;
    readonly label?: string;
    readonly authorId?: string;
    readonly tags?: readonly string[];
    readonly metadata?: JsonObject;
  };
}

function cleanPromptFilter(filter: Record<string, unknown>): PromptVersionFilter {
  return Object.fromEntries(Object.entries(filter).filter(([, value]) => value !== undefined)) as PromptVersionFilter;
}

function variablesFromArgs(args: string[]): PromptVariable[] | undefined {
  const variables = valuesAfter(args, "--variable").map(parsePromptVariable);
  return variables.length ? variables : undefined;
}

function parsePromptVariable(raw: string): PromptVariable {
  const [head, defaultRaw] = splitOnce(raw, "=");
  const [nameRaw, typeRaw, requiredRaw] = head.split(":");
  const name = nameRaw?.trim();
  if (!name) {
    throw new Error(`Invalid --variable value: ${raw}`);
  }
  const type = parsePromptVariableType(typeRaw ?? "string");
  const variable: {
    name: string;
    type: PromptVariableType;
    required?: boolean;
    defaultValue?: JsonValue;
  } = { name, type };
  if (requiredRaw === "required") {
    variable.required = true;
  } else if (requiredRaw === "optional") {
    variable.required = false;
  } else if (requiredRaw !== undefined && requiredRaw.trim() !== "") {
    throw new Error(`Unsupported variable requirement '${requiredRaw}'. Use required or optional.`);
  }
  if (defaultRaw !== undefined) {
    variable.defaultValue = parseJsonLiteral(defaultRaw);
    if (variable.required === undefined) {
      variable.required = false;
    }
  }
  return variable;
}

function parsePromptVariableType(value: string): PromptVariableType {
  if (PROMPT_VARIABLE_TYPES.includes(value as PromptVariableType)) {
    return value as PromptVariableType;
  }
  throw new Error(`Unsupported prompt variable type: ${value}`);
}

function renderValuesFromArgs(args: string[]): JsonObject {
  const values = metadataFromArgs(args, "--values") ?? {};
  for (const raw of valuesAfter(args, "--var")) {
    const [name, value] = splitOnce(raw, "=");
    if (!name || value === undefined) {
      throw new Error(`Invalid --var value: ${raw}`);
    }
    values[name] = parseJsonLiteral(value);
  }
  return values;
}

function metadataFromArgs(args: string[], flag = "--metadata"): JsonObject | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

async function readStdin(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  return readStdinBounded(stdin);
}

function tagsFromArgs(args: string[]): string[] {
  return uniqueStrings([
    ...valuesAfter(args, "--tag"),
    ...valuesAfter(args, "--tags").flatMap((value) => value.split(","))
  ]);
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected integer for ${flag}: ${value}`);
  }
  return parsed;
}

function splitOnce(value: string, separator: string): [string, string | undefined] {
  const index = value.indexOf(separator);
  return index === -1 ? [value, undefined] : [value.slice(0, index), value.slice(index + separator.length)];
}

function parseJsonLiteral(value: string): JsonValue {
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

function output(io: PromptCommandIo, args: string[], json: unknown, humanLines: string[]): void {
  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  io.stdout.write(`${humanLines.join("\n")}\n`);
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

const PROMPT_GET_VALUE_FLAGS = ["--store", "--prompt-id", "--id"] as const;
const PROMPT_RENDER_VALUE_FLAGS = ["--store", "--prompt-id", "--id", "--var", "--values"] as const;

async function readTemplateFile(templateFile: string): Promise<string> {
  try {
    return await readFile(templateFile, "utf8");
  } catch (error) {
    throw new Error(`Template file ${templateFile} could not be read: ${fileReadReason(error)}.`);
  }
}
