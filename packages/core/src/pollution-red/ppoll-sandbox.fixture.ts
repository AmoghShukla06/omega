/**
 * PPOLL-SANDBOX test support (excluded from the build and the no-proto-reads scan, as every `*.fixture.ts` is): the
 * optional fields of each sandbox adapter's command request and options, enumerated from their TypeScript declarations,
 * and one scenario runner per adapter that turns a request and its options into a comparable observation.
 *
 * The adapters: `LocalSandbox` and `DockerSandbox` (sandbox.ts), `createSandbox` building a `DockerSandbox` (sandbox.ts),
 * the `remote` sandbox (sandbox-remote.ts), the managed runtime sandbox and its isolated verifier sandbox
 * (harness-os/managed/agent-loop/sandbox-adapter.ts), `LocalSandboxProvider` (harness-os/sandbox/local-provider.ts with
 * exec.ts), `ContainerSandboxProvider` (harness-os/sandbox-docker/) and the machine provider
 * (harness-os/machine/machine-exec-provider.ts). Each runner builds the caller's objects afresh from a setup (a record is copied into a
 * plain object; a function builds any other shape, such as a class instance), runs one command, and reports what the
 * command saw (its arguments, working directory, environment and standard input, printed by a probe script), what the
 * adapter answered or threw, and which callbacks ran. Paths and minted names are normalised, so a clean run and a
 * polluted run of the same setup compare equal exactly when the adapter behaved the same.
 *
 * `DockerSandbox` needs no daemon here: its trusted Docker CLI runs through `LocalSandbox.prototype.run`, which the
 * runner intercepts to capture the `docker create` arguments and stop (as sandbox-docker-env.test.ts does). The container
 * and machine providers run a fake runtime CLI that records each call, and the `remote` sandbox a recording provider.
 */
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createMachineExecSandboxProvider } from "../harness-os/machine/machine-exec-provider.js";
import { createManagedRuntimeSandbox } from "../harness-os/managed/agent-loop/sandbox-adapter.js";
import { createContainerSandboxProvider } from "../harness-os/sandbox-docker/provider.js";
import { LocalSandboxProvider } from "../harness-os/sandbox/local-provider.js";
import { DockerSandbox, LocalSandbox, createSandbox } from "../sandbox.js";
import { registerRemoteSandboxProvider } from "../sandbox-remote.js";

// ---------------------------------------------------------------------------------------------------------------------
// The optional fields, from the declarations
// ---------------------------------------------------------------------------------------------------------------------

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The files that declare the request and option types the adapters read. */
export const DECLARATION_FILES = [
  "types.ts",
  "sandbox.ts",
  "worker-command-approval.ts",
  "harness-os/managed/agent-loop/sandbox-adapter.ts",
  "harness-os/sandbox/types.ts",
  "harness-os/sandbox-docker/types.ts",
  "harness-os/machine/machine-exec-provider.ts",
  "sandbox-temp-directory.ts"
] as const;

type Declaration = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;
let declarationIndex: Map<string, Declaration> | undefined;
function declarations(): Map<string, Declaration> {
  if (declarationIndex !== undefined) return declarationIndex;
  const index = new Map<string, Declaration>();
  for (const file of DECLARATION_FILES) {
    const source = ts.createSourceFile(file, readFileSync(path.join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if ((ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && !index.has(statement.name.text)) {
        index.set(statement.name.text, statement);
      }
    }
  }
  declarationIndex = index;
  return index;
}

interface FieldSets {
  readonly optional: Set<string>;
  readonly required: Set<string>;
}

function memberFields(members: readonly ts.TypeElement[], into: FieldSets): void {
  for (const member of members) {
    if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) continue;
    const name = member.name;
    if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) continue;
    (member.questionToken !== undefined ? into.optional : into.required).add(name.text);
  }
}

function literalNames(node: ts.TypeNode): string[] {
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(literalNames);
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text];
  return [];
}

function typeFields(node: ts.TypeNode, into: FieldSets): void {
  if (ts.isIntersectionTypeNode(node)) {
    for (const part of node.types) typeFields(part, into);
    return;
  }
  if (ts.isTypeLiteralNode(node)) {
    memberFields(node.members, into);
    return;
  }
  if (ts.isParenthesizedTypeNode(node)) {
    typeFields(node.type, into);
    return;
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text;
    // `Required<Pick<T, "a" | "b">>`: those fields are required, whatever T says.
    if (name === "Required" && node.typeArguments?.[0] !== undefined) {
      const inner = node.typeArguments[0];
      if (ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && inner.typeName.text === "Pick" && inner.typeArguments?.[1] !== undefined) {
        for (const field of literalNames(inner.typeArguments[1])) into.required.add(field);
      }
      return;
    }
    const declaration = declarations().get(name);
    if (declaration !== undefined) declarationFields(declaration, into);
  }
}

function declarationFields(declaration: Declaration, into: FieldSets): void {
  if (ts.isInterfaceDeclaration(declaration)) {
    memberFields(declaration.members, into);
    for (const clause of declaration.heritageClauses ?? []) {
      for (const type of clause.types) {
        if (ts.isIdentifier(type.expression)) {
          const parent = declarations().get(type.expression.text);
          if (parent !== undefined) declarationFields(parent, into);
        }
      }
    }
    return;
  }
  typeFields(declaration.type, into);
}

/** The optional fields of a declared interface or type alias (a field some part of the type requires is not optional). */
export function optionalFieldsOf(typeName: string): string[] {
  const declaration = declarations().get(typeName);
  if (declaration === undefined) throw new Error(`No declaration of ${typeName} in ${DECLARATION_FILES.join(", ")}`);
  const sets: FieldSets = { optional: new Set(), required: new Set() };
  declarationFields(declaration, sets);
  return [...sets.optional].filter((field) => !sets.required.has(field)).sort();
}

/**
 * Each adapter's caller-supplied objects (groups) and the declared type each one has. Two groups are objects the
 * adapter is handed by other code rather than by the command's caller: `approvalInput`, the input LocalSandbox and
 * DockerSandbox build for `createOmegaWorkerCommandApproval` (it holds `command` and `policy`; Object.prototype carrying
 * any other of its fields must not reach the approval the `commandApprover` is shown), and `provider`, the managed task's
 * sandbox provider, whose optional capability flags decide where the managed sandbox's file operations go.
 */
export const ADAPTER_GROUPS = {
  LocalSandbox: {
    command: "SandboxRunCommand",
    policy: "LocalSandboxPolicy",
    antiLeak: "SandboxAntiLeakPolicy",
    commandApproval: "OmegaWorkerCommandApprovalPolicy",
    approvalInput: "CreateOmegaWorkerCommandApprovalInput"
  },
  DockerSandbox: {
    command: "SandboxRunCommand",
    policy: "DockerSandboxPolicy",
    antiLeak: "SandboxAntiLeakPolicy",
    commandApproval: "OmegaWorkerCommandApprovalPolicy",
    approvalInput: "CreateOmegaWorkerCommandApprovalInput",
    dockerExecutable: "DockerExecutableTrust",
    attemptOptions: "SandboxExecutedVerificationAttemptOptions"
  },
  ManagedRuntimeSandbox: {
    command: "SandboxRunCommand",
    options: "ManagedRuntimeSandboxOptions",
    provider: "SandboxProvider"
  },
  ManagedVerifierSandbox: {
    command: "SandboxRunCommand",
    options: "ManagedRuntimeSandboxOptions",
    attemptOptions: "SandboxExecutedVerificationAttemptOptions"
  },
  LocalSandboxProvider: {
    input: "SandboxExecInput",
    config: "SandboxProviderConfig",
    spec: "SandboxWorkspaceSpec"
  },
  ContainerSandboxProvider: {
    input: "ContainerSandboxExecInput",
    config: "ContainerSandboxProviderConfig",
    spec: "SandboxWorkspaceSpec"
  },
  MachineExecSandboxProvider: {
    input: "SandboxExecInput",
    options: "MachineExecSandboxProviderOptions",
    spec: "SandboxWorkspaceSpec"
  },
  RemoteSandbox: {
    command: "SandboxRunCommand",
    policy: "SandboxPolicy"
  },
  createSandbox: {
    policy: "SandboxPolicy"
  }
} as const;
export type AdapterName = keyof typeof ADAPTER_GROUPS;
export type GroupName = { [A in AdapterName]: keyof (typeof ADAPTER_GROUPS)[A] }[AdapterName];

// ---------------------------------------------------------------------------------------------------------------------
// The workspace and the probe
// ---------------------------------------------------------------------------------------------------------------------

export const PROBE_NAME = "ppoll-probe.sh";
/** Prints its argument count and words, its physical working directory, its whole environment (sorted) and its stdin. */
const PROBE_SCRIPT = [
  "#!/bin/sh",
  "echo \"argv:$#:$*\"",
  "echo \"cwd:$(pwd -P)\"",
  "/usr/bin/env | LC_ALL=C /usr/bin/sort | while IFS= read -r line; do echo \"env:$line\"; done",
  "echo \"stdin:$(/bin/cat)\"",
  "echo probe-stderr >&2",
  ""
].join("\n");
export const INHERITED_CWD = "inherited-cwd";

export interface SandboxFixture {
  /** The sandbox root: holds the probe and an `inherited-cwd` folder. */
  readonly root: string;
  /** A second root, for an inherited `root` or `baseDir`. */
  readonly other: string;
  /** The verifier's clone (a different real directory). */
  readonly clone: string;
  /** The local provider's base directory. */
  readonly providerBase: string;
  /** The container provider's base directory (it creates it, owner-private). */
  readonly containerBase: string;
  /** A fake container runtime CLI: records each invocation and answers `run` (no Docker daemon). */
  readonly runtime: string;
  /** The JSON lines the fake runtime appends, one per invocation. */
  readonly runtimeLog: string;
  /** A folder whose `docker` is the fake runtime: put first on PATH when a container provider names no binary. */
  readonly fakeDockerBin: string;
  /** A fake Docker CLI for the machine provider's `docker exec` calls: records each call and its stdin, prints a line. */
  readonly machineRuntime: string;
  /** The JSON lines the fake machine CLI appends, one per invocation. */
  readonly machineLog: string;
  /** A folder whose `docker` is the fake machine CLI: put first on PATH when the machine provider names no binary. */
  readonly fakeMachineBin: string;
  readonly probe: string;
  cleanup(): Promise<void>;
}

async function writeProbe(directory: string): Promise<string> {
  const probe = path.join(directory, PROBE_NAME);
  await writeFile(probe, PROBE_SCRIPT, "utf8");
  await chmod(probe, 0o755);
  await mkdir(path.join(directory, INHERITED_CWD), { recursive: true });
  return probe;
}

/**
 * A container runtime CLI for the container provider without a daemon: it appends its argv to `log`, and answers `run`
 * by writing a container id to the `--cidfile` and printing a line; `inspect` finds no container, anything else succeeds.
 * With `imageEnv`, `image inspect` prints it (an image's `Config.Env` as JSON, which a verification attempt reads).
 */
function fakeRuntimeScript(log: string, imageEnv?: string): string {
  return [
    `#!${process.execPath}`,
    "const fs = require(\"node:fs\");",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: Object.keys(process.env).sort() }) + "\\n");`,
    ...(imageEnv === undefined ? [] : [`if (args[0] === "image" && args[1] === "inspect") { process.stdout.write(${JSON.stringify(imageEnv)}); process.exit(0); }`]),
    "if (args[0] === \"run\") {",
    "  const at = args.indexOf(\"--cidfile\");",
    "  if (at >= 0) fs.writeFileSync(args[at + 1], \"f\".repeat(64));",
    "  process.stdout.write(\"fake-run\\n\");",
    "  process.exit(0);",
    "}",
    "if (args[0] === \"inspect\" || args[0] === \"container\") { process.stderr.write(\"Error: No such container\\n\"); process.exit(1); }",
    "process.exit(0);",
    ""
  ].join("\n");
}

/**
 * A Docker CLI for the machine provider without a machine: it appends its argv, the names of its environment and its
 * stdin to `log`, prints `fake-machine-exec` and succeeds; `docker exec` of the user command and of the provider's own
 * scripts (create, seed, remove the workspace) all land here.
 */
function fakeMachineScript(log: string): string {
  return [
    `#!${process.execPath}`,
    "const fs = require(\"node:fs\");",
    "const args = process.argv.slice(2);",
    "let stdin = \"\";",
    "try { stdin = fs.readFileSync(0, \"utf8\"); } catch {}",
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: Object.keys(process.env).sort(), stdin }) + "\\n");`,
    "process.stdout.write(\"fake-machine-exec\\n\");",
    "process.exit(0);",
    ""
  ].join("\n");
}

/** A fake container runtime like the fixture's, that also answers `image inspect` with `imageEnv`; its calls go to `log`. */
export async function writeFakeRuntime(file: string, log: string, imageEnv: string): Promise<string> {
  await writeFile(file, fakeRuntimeScript(log, imageEnv), "utf8");
  await chmod(file, 0o755);
  return file;
}

export async function createSandboxFixture(): Promise<SandboxFixture> {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "ppoll-sandbox-")));
  const root = path.join(top, "root");
  const other = path.join(top, "other");
  const clone = path.join(top, "clone");
  const providerBase = path.join(top, "provider");
  for (const directory of [root, other, clone, providerBase]) await mkdir(directory, { recursive: true });
  const probe = await writeProbe(root);
  await writeProbe(other);
  const containerBase = path.join(top, "container-base");
  const runtimeLog = path.join(top, "runtime-calls.jsonl");
  const runtime = path.join(top, "fake-runtime.cjs");
  await writeFile(runtime, fakeRuntimeScript(runtimeLog), "utf8");
  await chmod(runtime, 0o755);
  const fakeDockerBin = path.join(top, "fake-docker-bin");
  await mkdir(fakeDockerBin, { recursive: true });
  await symlink(runtime, path.join(fakeDockerBin, "docker"));
  const machineLog = path.join(top, "machine-calls.jsonl");
  const machineRuntime = path.join(top, "fake-machine-docker.cjs");
  await writeFile(machineRuntime, fakeMachineScript(machineLog), "utf8");
  await chmod(machineRuntime, 0o755);
  const fakeMachineBin = path.join(top, "fake-machine-bin");
  await mkdir(fakeMachineBin, { recursive: true });
  await symlink(machineRuntime, path.join(fakeMachineBin, "docker"));
  return {
    root, other, clone, providerBase, probe, containerBase, runtime, runtimeLog, fakeDockerBin, machineRuntime, machineLog, fakeMachineBin,
    async cleanup() {
      await rm(top, { recursive: true, force: true });
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------------------------------------------------

/** Callbacks that ran during a scenario (an inherited callback is the only one that writes here). */
export const CALLS: string[] = [];
/** The callbacks that ran, each once (how often an output observer runs depends on how the pipe chunks the output). */
export function calledOnce(): string[] {
  return [...new Set(CALLS)].sort();
}
export function recorder(name: string): (...args: unknown[]) => undefined {
  return function recorded(): undefined {
    CALLS.push(name);
    return undefined;
  };
}

const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);

/** The keys `for...in` visits (what Node's spawn copies into a child's environment), or null for no object. */
export function forInKeys(value: unknown): string[] | null {
  if (value === null || typeof value !== "object") return null;
  const keys: string[] = [];
  for (const key in value) keys.push(key);
  return keys.sort();
}

/** A JSON-able view of a value from its own properties only (signals and functions by kind). */
export function ownView(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return typeof value === "function" ? "<function>" : value ?? null;
  }
  if (value instanceof AbortSignal) return `<signal aborted=${String(value.aborted)}>`;
  if (Array.isArray(value)) return value.map((item) => ownView(item, depth + 1));
  if (depth > 4) return "<deep>";
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = ownView(own(value, key), depth + 1);
  return out;
}

export interface Normaliser {
  readonly replace: readonly (readonly [string, string])[];
}

export function normaliseText(text: string, fixture: SandboxFixture, extra: readonly (readonly [string, string])[] = []): string {
  let out = text;
  for (const [from, to] of [...extra, [fixture.clone, "<clone>"], [fixture.other, "<other>"], [fixture.root, "<root>"], [fixture.providerBase, "<provider>"]] as const) {
    out = out.split(from).join(to);
  }
  // A private temp directory (tempDirectory: "private") and the local provider's workspace folders are minted, and so is
  // the reap token each sandbox puts in its commands' environment (SANDBOX_REAP_TOKEN_ENV, one random id per sandbox), and
  // the token of a command whose read-only paths are put back after it (SANDBOX_COMMAND_TOKEN_ENV, one per command).
  return out
    .replace(/omega-tmp-[A-Za-z0-9._-]+/gu, "omega-tmp-<minted>")
    .replace(/(omega-sbx-|inherited-prefix-)[A-Za-z0-9]{6}/gu, "$1<minted>")
    .replace(/(_OMEGA_SBX_(?:REAP|CMD)_ID=)[0-9a-f]{24}/gu, "$1<minted>");
}

/** {@link normaliseText} applied to every string in a JSON-able observation. */
export function normaliseDeep(value: unknown, fixture: SandboxFixture, extra: readonly (readonly [string, string])[] = []): unknown {
  if (typeof value === "string") return normaliseText(value, fixture, extra);
  if (Array.isArray(value)) return value.map((item) => normaliseDeep(item, fixture, extra));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normaliseDeep(item, fixture, extra)]));
  }
  return value;
}

function resultView(result: unknown, fixture: SandboxFixture, extra: readonly (readonly [string, string])[] = []): unknown {
  if (result === null || typeof result !== "object") return result ?? null;
  const out: Record<string, unknown> = {};
  for (const key of ["exitCode", "stdout", "stderr", "timedOut", "timeoutMs", "cancelled", "truncated", "signal"]) {
    const value = own(result, key);
    if (value === undefined) continue;
    out[key] = typeof value === "string" ? normaliseText(value, fixture, extra) : value;
  }
  return out;
}

function failure(error: unknown, fixture: SandboxFixture, extra: readonly (readonly [string, string])[] = []): { threw: string } {
  const message = error instanceof Error ? error.message : String(error);
  return { threw: normaliseText(message, fixture, extra).replace(/\b[0-9a-f]{64}\b/gu, "<id>") };
}

async function settle<T>(work: () => Promise<T>, view: (value: T) => unknown, fixture: SandboxFixture, extra: readonly (readonly [string, string])[] = []): Promise<unknown> {
  try {
    return view(await work());
  } catch (error) {
    return failure(error, fixture, extra);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Scenario runners
// ---------------------------------------------------------------------------------------------------------------------

/** A group's value: a record (copied into a fresh plain object), a builder of any other shape, or `null` (not passed). */
export type GroupSetup = Readonly<Record<string, unknown>> | (() => object) | null;
export type ScenarioSetup = Readonly<Partial<Record<GroupName, GroupSetup>>>;

function build(setup: GroupSetup | undefined, fallback: Readonly<Record<string, unknown>> | null): object | undefined {
  const chosen = setup === undefined ? fallback : setup;
  if (chosen === null) return undefined;
  return typeof chosen === "function" ? chosen() : { ...chosen };
}

/** Adds a nested group (antiLeak, commandApproval, dockerExecutable) to the policy as an own property, when set. */
function withNested(policy: object, setup: ScenarioSetup, groups: readonly GroupName[]): object {
  for (const group of groups) {
    const nested = build(own(setup, group) as GroupSetup | undefined, null);
    if (nested !== undefined) Object.defineProperty(policy, group, { value: nested, enumerable: true, writable: true, configurable: true });
  }
  return policy;
}

export async function runLocalSandbox(fixture: SandboxFixture, setup: ScenarioSetup): Promise<unknown> {
  CALLS.length = 0;
  const policy = withNested(build(own(setup, "policy") as GroupSetup | undefined, { mode: "local", root: fixture.root })!, setup, ["antiLeak", "commandApproval"]);
  let sandbox: LocalSandbox;
  try {
    sandbox = new LocalSandbox(policy as never);
  } catch (error) {
    return { construct: failure(error, fixture), calls: calledOnce() };
  }
  const command = build(own(setup, "command") as GroupSetup | undefined, { command: fixture.probe })!;
  const inspect = await settle(() => sandbox.inspectCommand(command as never), (value) => ownView(value), fixture);
  const run = await settle(() => sandbox.run(command as never), (value) => resultView(value, fixture), fixture);
  await sandbox.dispose();
  return { inspect, run, calls: calledOnce() };
}

/** The `docker create` words with minted names, labels, the uid and the host root replaced. */
function createArgsView(args: readonly string[], fixture: SandboxFixture, extra: readonly (readonly [string, string])[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const previous = index > 0 ? args[index - 1] : undefined;
    if (previous === "--name") out.push("<name>");
    else if (previous === "--label") out.push(String(word).replace(/=.*$/u, "=<label>"));
    else if (previous === "--user") out.push("<uid:gid>");
    else out.push(normaliseText(String(word), fixture, extra));
  }
  return out;
}

/**
 * DockerSandbox keeps one source-container state per root, and a run stopped at `docker create` leaves it waiting for a
 * daemon to reap the container; so each run gets a fresh root (named `<root>` in the observation) holding the probe.
 */
async function freshDockerRoot(fixture: SandboxFixture): Promise<string> {
  const fresh = await realpath(await mkdtemp(path.join(path.dirname(fixture.root), "docker-root-")));
  await writeProbe(fresh);
  return fresh;
}

/** The fresh root of the Docker run in progress (a value builder can name it, wherever the policy holds `root`). */
let currentDockerRoot = "";
export const freshRoot = (): string => currentDockerRoot;

async function createCall(args: readonly string[], env: Readonly<Record<string, string>> | undefined): Promise<DockerCreateCall> {
  const file = args.includes("--env-file") ? args[args.indexOf("--env-file") + 1] : undefined;
  if (file === undefined) return { args, env: { ...env } };
  const permissions = async (target: string): Promise<number> => (await stat(target)).mode & 0o777;
  return { args, env: { ...env }, envFile: { path: file, text: await readFile(file, "utf8"), mode: await permissions(file), directoryMode: await permissions(path.dirname(file)) } };
}

/** What the Docker CLI was given for one `docker create`, before anything is normalised (its env file is read during the call). */
export interface DockerCreateCall {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly envFile?: { readonly path: string; readonly text: string; readonly mode: number; readonly directoryMode: number };
}

export async function runDockerSandbox(fixture: SandboxFixture, setup: ScenarioSetup, viaFactory = false, onCreate?: (call: DockerCreateCall) => void): Promise<unknown> {
  CALLS.length = 0;
  const fresh = await freshDockerRoot(fixture);
  currentDockerRoot = fresh;
  const extra: (readonly [string, string])[] = [[fresh, "<root>"]];
  const policy = withNested(build(own(setup, "policy") as GroupSetup | undefined, { mode: "docker", image: "ppoll-unused:test", root: fresh })!, setup, ["antiLeak", "commandApproval", "dockerExecutable"]);
  // A root the caller's own policy names becomes the fresh one (one held by a class or base object names it through
  // `freshRoot`); an own `root: undefined` stays undefined.
  if (own(policy, "root") !== undefined) Object.defineProperty(policy, "root", { value: fresh, enumerable: true, writable: true, configurable: true });
  const original = LocalSandbox.prototype.run;
  let captured: string[] | undefined;
  LocalSandbox.prototype.run = async function interceptCreate(this: LocalSandbox, command) {
    const args = own(command, "args");
    if (Array.isArray(args) && args[0] === "create") {
      captured = [...(args as string[])];
      if (onCreate !== undefined) onCreate(await createCall(captured, command.env));
      return { exitCode: 1, stdout: "", stderr: "ppoll: create stopped", timedOut: false };
    }
    return original.call(this, command);
  };
  try {
    let sandbox: DockerSandbox;
    try {
      // `createSandbox` reads `image` and `root` itself before it builds the DockerSandbox.
      sandbox = viaFactory ? createSandbox(policy as never) as DockerSandbox : new DockerSandbox(policy as never);
    } catch (error) {
      return { construct: failure(error, fixture, extra), calls: calledOnce() };
    }
    const attemptOptions = build(own(setup, "attemptOptions") as GroupSetup | undefined, null);
    if (attemptOptions !== undefined) {
      // An executed-verifier attempt: it stages a copy through the Docker CLI, which has no daemon here.
      const attempt = await settle(async () => {
        const opened = await sandbox.beginExecutedVerificationAttempt(attemptOptions as never);
        await opened.dispose();
        return "opened";
      }, (value) => value, fixture, extra);
      return { attempt, calls: calledOnce() };
    }
    const command = build(own(setup, "command") as GroupSetup | undefined, { command: PROBE_NAME })!;
    const run = await settle(() => sandbox.run(command as never), (value) => resultView(value, fixture, extra), fixture, extra);
    return { create: captured === undefined ? null : createArgsView(captured, fixture, extra), run: captured === undefined ? run : "<stopped after create>", calls: calledOnce() };
  } finally {
    LocalSandbox.prototype.run = original;
    await rm(fresh, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The workspace file the DockerSandbox file-operation scenario writes. */
export const DOCKER_WRITE_TARGET = "ppoll-target.txt";
/** What DockerSandbox does beyond `run`: its file operations, or opening an executed-verifier attempt. */
export type DockerSandboxScenario = "files" | "staging";

/**
 * DockerSandbox beyond `run`, with its Docker CLI answering every call with exit 0 and no output (no daemon is reached):
 * `files` writes {@link DOCKER_WRITE_TARGET} and reads the probe through the sandbox's file operations (which check the
 * policy's `antiLeak` paths through a `LocalSandbox` built from the policy); `staging` opens and disposes an
 * executed-verifier attempt, whose staging plans the copy from the policy's `antiLeak` paths. The outcome holds what each
 * operation answered or threw, the target's content afterwards, the Docker CLI subcommands run, and the callbacks.
 */
export async function runDockerSandboxBeyondRun(fixture: SandboxFixture, setup: ScenarioSetup, scenario: DockerSandboxScenario): Promise<unknown> {
  CALLS.length = 0;
  const fresh = await freshDockerRoot(fixture);
  currentDockerRoot = fresh;
  const extra: (readonly [string, string])[] = [[fresh, "<root>"]];
  const policy = withNested(build(own(setup, "policy") as GroupSetup | undefined, { mode: "docker", image: "ppoll-unused:test", root: fresh })!, setup, ["antiLeak", "commandApproval", "dockerExecutable"]);
  if (own(policy, "root") !== undefined) Object.defineProperty(policy, "root", { value: fresh, enumerable: true, writable: true, configurable: true });
  await writeFile(path.join(fresh, DOCKER_WRITE_TARGET), "original", "utf8");
  const original = LocalSandbox.prototype.run;
  const cli: string[] = [];
  LocalSandbox.prototype.run = async function answerDockerCli(this: LocalSandbox, command) {
    const args = own(command, "args");
    cli.push(Array.isArray(args) && typeof args[0] === "string" ? args[0] : "<none>");
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  try {
    let sandbox: DockerSandbox;
    try {
      sandbox = new DockerSandbox(policy as never);
    } catch (error) {
      return normaliseDeep({ construct: failure(error, fixture, extra), calls: calledOnce() }, fixture);
    }
    if (scenario === "files") {
      const write = await settle(() => sandbox.writeFile(DOCKER_WRITE_TARGET, "written"), () => "written", fixture, extra);
      const content = readFileSync(path.join(fresh, DOCKER_WRITE_TARGET), "utf8");
      const read = await settle(() => sandbox.readFile(PROBE_NAME), (text) => ({ bytes: text.length }), fixture, extra);
      return normaliseDeep({ write, content, read, cli: [...new Set(cli)].sort(), calls: calledOnce() }, fixture);
    }
    const attempt = await settle(async () => {
      const opened = await sandbox.beginExecutedVerificationAttempt({});
      await opened.dispose();
      return "opened";
    }, (value) => value, fixture, extra);
    return normaliseDeep({ attempt, cli: [...new Set(cli)].sort(), calls: calledOnce() }, fixture);
  } finally {
    LocalSandbox.prototype.run = original;
    await rm(fresh, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * What a DockerSandbox captured of the host's Docker CLI settings when it was built (its private transport: the
 * DOCKER_HOST, DOCKER_CONTEXT and DOCKER_CONFIG it passes on, the CLI config folder, the explicit context). Building it
 * runs no Docker CLI.
 */
export async function runDockerTransport(fixture: SandboxFixture, setup: ScenarioSetup): Promise<unknown> {
  const fresh = await freshDockerRoot(fixture);
  try {
    const policy = build(own(setup, "policy") as GroupSetup | undefined, { mode: "docker", image: "ppoll-unused:test", root: fresh })!;
    try {
      const sandbox = new DockerSandbox(policy as never);
      return normaliseDeep({ transport: ownView((sandbox as unknown as { dockerCliTransport: unknown }).dockerCliTransport) }, fixture);
    } catch (error) {
      return { construct: failure(error, fixture, [[fresh, "<root>"]]) };
    }
  } finally {
    await rm(fresh, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function recordingResult(stdout: string): object {
  return {
    exitCode: 0, stdout, stderr: "", durationMs: 0, timedOut: false, truncated: false,
    evidence: { command: ["probe"], cwd: "/", exitCode: 0, durationMs: 0 }
  };
}

export function managedContext(fixture: SandboxFixture, provider: object, ctxSetup: GroupSetup | undefined): object {
  const base = {
    sandbox: provider,
    workspace: { id: "ws-ppoll", rootDir: fixture.root, providerId: "ppoll-provider", createdAt: "2026-10-24T00:00:00.000Z" },
    task: { id: "task-ppoll" },
    spec: { sandboxPolicy: { kind: (provider as { kind: string }).kind } }
  };
  return ctxSetup === undefined || ctxSetup === null ? base : Object.assign(base, typeof ctxSetup === "function" ? ctxSetup() : ctxSetup);
}

export async function runManagedRuntimeSandbox(fixture: SandboxFixture, setup: ScenarioSetup & { readonly ctx?: GroupSetup }): Promise<unknown> {
  CALLS.length = 0;
  const execs: unknown[] = [];
  const recordingExec = async (_workspace: unknown, input: object, onOutput?: (chunk: { stream: "stdout" | "stderr"; data: string }) => void) => {
    execs.push({ input: ownView(input), envKeys: forInKeys(own(input, "env")), onOutput: onOutput !== undefined });
    onOutput?.({ stream: "stdout", data: "out" });
    onOutput?.({ stream: "stderr", data: "err" });
    return recordingResult("ran");
  };
  // A `provider` setup (the capability-flag cases) gives a `container` provider that declares neither capability, plus
  // what the setup holds, and the scenario also reads a workspace file through the managed sandbox's file operations.
  const providerSetup = own(setup, "provider") as GroupSetup | undefined;
  const provider = providerSetup === undefined
    ? {
        kind: "local",
        supportsHostWorkspaceFilesystem: true,
        exec: recordingExec,
        async createWorkspace() { throw new Error("unused"); },
        async collectArtifacts() { return []; },
        async destroyWorkspace() {}
      }
    : Object.assign({
        kind: "container",
        exec: recordingExec,
        async createWorkspace() { throw new Error("unused"); },
        async collectArtifacts() { return []; },
        async destroyWorkspace() {}
      }, build(providerSetup, null) ?? {});
  const ctx = managedContext(fixture, provider, own(setup, "ctx") as GroupSetup | undefined);
  const options = build(own(setup, "options") as GroupSetup | undefined, {})!;
  const sandbox = createManagedRuntimeSandbox(ctx as never, options as never);
  const command = build(own(setup, "command") as GroupSetup | undefined, { command: fixture.probe })!;
  const run = await settle(() => sandbox.run(command as never), (value) => resultView(value, fixture), fixture);
  // The output observers are fire-and-forget (`void command.onStdoutChunk?.(...)`): let them run.
  await new Promise((resolve) => setImmediate(resolve));
  if (providerSetup === undefined) return { execs, run, calls: calledOnce() };
  const read = await settle(() => sandbox.readFile(PROBE_NAME), (text) => ({ bytes: text.length }), fixture);
  return { execs, run, read, calls: calledOnce() };
}

export async function runManagedVerifierSandbox(fixture: SandboxFixture, setup: ScenarioSetup & { readonly ctx?: GroupSetup }): Promise<unknown> {
  CALLS.length = 0;
  const begins: unknown[] = [];
  const execs: unknown[] = [];
  const provider = {
    kind: "container",
    supportsIsolatedVerificationAttempts: true,
    async beginIsolatedVerificationAttempt(_workspace: unknown, options?: object) {
      begins.push(options === undefined ? "<no options>" : ownView(options));
      return {
        workspace: { id: "ws-ppoll-clone", rootDir: fixture.clone, providerId: "ppoll-provider", createdAt: "2026-10-24T00:00:00.000Z" },
        workspaceRoot: "/workspace",
        async exec(input: object) {
          execs.push({ input: ownView(input), envKeys: forInKeys(own(input, "env")) });
          return recordingResult("verified");
        },
        async readFile() { return ""; },
        async writeFile() {},
        async listFiles() { return []; },
        async deleteFile() {},
        async dispose() {}
      };
    },
    async exec() { throw new Error("unused"); },
    async createWorkspace() { throw new Error("unused"); },
    async collectArtifacts() { return []; },
    async destroyWorkspace() {}
  };
  const ctx = managedContext(fixture, provider, own(setup, "ctx") as GroupSetup | undefined);
  const options = build(own(setup, "options") as GroupSetup | undefined, {})!;
  const sandbox = createManagedRuntimeSandbox(ctx as never, options as never);
  const begin = sandbox.beginExecutedVerificationAttempt;
  if (begin === undefined) return { begin: "<not offered>" };
  const attemptOptions = build(own(setup, "attemptOptions") as GroupSetup | undefined, {})!;
  const command = build(own(setup, "command") as GroupSetup | undefined, { command: "./ppoll-probe.sh" })!;
  const run = await settle(async () => {
    const attempt = await begin(attemptOptions as never);
    try {
      return await attempt.sandbox.run(command as never);
    } finally {
      await attempt.dispose();
    }
  }, (value) => resultView(value, fixture), fixture);
  return { begins, execs, run, calls: calledOnce() };
}

export async function runLocalSandboxProvider(fixture: SandboxFixture, setup: ScenarioSetup): Promise<unknown> {
  CALLS.length = 0;
  const config = build(own(setup, "config") as GroupSetup | undefined, { baseDir: fixture.providerBase })!;
  let provider: LocalSandboxProvider;
  try {
    provider = new LocalSandboxProvider(config as never);
  } catch (error) {
    return { construct: failure(error, fixture) };
  }
  const spec = build(own(setup, "spec") as GroupSetup | undefined, {})!;
  let workspace: Awaited<ReturnType<LocalSandboxProvider["createWorkspace"]>>;
  try {
    workspace = await provider.createWorkspace(spec as never);
  } catch (error) {
    return { create: failure(error, fixture) };
  }
  const extra: (readonly [string, string])[] = [[workspace.rootDir, "<workspace>"]];
  try {
    const where = normaliseText(path.relative(fixture.providerBase, workspace.rootDir), fixture);
    await copyFile(path.join(fixture.root, PROBE_NAME), path.join(workspace.rootDir, PROBE_NAME));
    await chmod(path.join(workspace.rootDir, PROBE_NAME), 0o755);
    await mkdir(path.join(workspace.rootDir, INHERITED_CWD), { recursive: true });
    const files = (await readdir(workspace.rootDir)).sort();
    const input = { command: path.join(workspace.rootDir, PROBE_NAME), ...build(own(setup, "input") as GroupSetup | undefined, {}) };
    const run = await settle(() => provider.exec(workspace, input as never), (value) => resultView(value, fixture, extra), fixture, extra);
    return { where, label: own(workspace, "label") ?? null, files, run };
  } finally {
    await provider.destroyWorkspace(workspace).catch(() => undefined);
  }
}

/**
 * The fake runtime's `run` words with minted names, labels, nonces and host paths replaced. The `--user` the provider
 * picks for this host by default (the current uid:gid on Linux, none on macOS) is left out, so the words do not depend
 * on the host; a `--user` the config names is kept.
 */
function runWordsView(args: readonly string[], fixture: SandboxFixture, extra: readonly (readonly [string, string])[]): string[] {
  const hostUser = typeof process.getuid === "function" && typeof process.getgid === "function" ? `${process.getuid()}:${process.getgid()}` : undefined;
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const previous = index > 0 ? args[index - 1] : undefined;
    if (word === "--user" && args[index + 1] === hostUser) index += 1;
    else if (previous === "--name" || previous === "--cidfile") out.push(`<${previous.slice(2)}>`);
    else if (previous === "--label") out.push(word.replace(/=.*$/u, "=<label>"));
    else out.push(normaliseText(word, fixture, extra));
  }
  return out;
}

export async function runContainerSandboxProvider(fixture: SandboxFixture, setup: ScenarioSetup): Promise<unknown> {
  CALLS.length = 0;
  const config = build(own(setup, "config") as GroupSetup | undefined, { baseDir: fixture.containerBase, binaryPath: fixture.runtime })!;
  // A config without `baseDir` uses ~/.omega/container-sandboxes: point HOME at the fixture so nothing lands in the real one.
  const home = process.env["HOME"];
  if (!Object.hasOwn(config, "baseDir")) process.env["HOME"] = path.dirname(fixture.containerBase);
  // A config without `binaryPath` runs the `docker` on PATH: make that the fake runtime, so the run is the same on every
  // host (no daemon is reached, and no image is pulled).
  const searchPath = process.env["PATH"];
  if (!Object.hasOwn(config, "binaryPath")) process.env["PATH"] = `${fixture.fakeDockerBin}${path.delimiter}${searchPath ?? ""}`;
  try {
    return await containerScenario(fixture, setup, config, home);
  } finally {
    if (searchPath !== undefined) process.env["PATH"] = searchPath;
  }
}

async function containerScenario(fixture: SandboxFixture, setup: ScenarioSetup, config: object, home: string | undefined): Promise<unknown> {
  let provider: ReturnType<typeof createContainerSandboxProvider>;
  let workspace: Awaited<ReturnType<ReturnType<typeof createContainerSandboxProvider>["createWorkspace"]>>;
  try {
    provider = createContainerSandboxProvider(config as never);
    workspace = await provider.createWorkspace(build(own(setup, "spec") as GroupSetup | undefined, {}) as never);
  } catch (error) {
    return { create: failure(error, fixture, [[path.dirname(fixture.containerBase), "<home>"]]) };
  } finally {
    if (home !== undefined) process.env["HOME"] = home;
  }
  const extra: (readonly [string, string])[] = [[workspace.rootDir, "<workspace>"], [fixture.containerBase, "<container-base>"],
    [path.join(path.dirname(fixture.containerBase), ".omega", "container-sandboxes"), "<container-base>"]];
  writeFileSync(fixture.runtimeLog, "");
  try {
    await mkdir(path.join(workspace.rootDir, INHERITED_CWD), { recursive: true });
    const input = { command: PROBE_NAME, ...build(own(setup, "input") as GroupSetup | undefined, {}) };
    const run = await settle(() => provider.exec(workspace, input as never), (value) => resultView(value, fixture, extra), fixture, extra);
    const calls = existsSync(fixture.runtimeLog)
      ? readFileSync(fixture.runtimeLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; env: string[] })
      : [];
    const runCall = calls.find((call) => call.args[0] === "run");
    // The runtime CLI's variables beyond the host's own (the CLI gets a subset of those): none on a clean prototype.
    const hostNames = new Set(Object.keys(process.env));
    return {
      label: own(workspace, "label") ?? null,
      files: (await readdir(workspace.rootDir)).sort(),
      run: runWordsView(runCall?.args ?? [], fixture, extra),
      cliEnvExtra: runCall === undefined ? null : runCall.env.filter((name) => !hostNames.has(name)),
      result: run
    };
  } finally {
    await provider.destroyWorkspace(workspace).catch(() => undefined);
  }
}

/** The container the machine provider execs into (the fake CLI answers for any name). */
export const MACHINE_REF = "ppoll-machine";

/**
 * The fake machine CLI's calls, in order: argv with the minted workspace, nonce and pid file named, each script argument
 * shown by its first line, the CLI's variables beyond the host's own plus any `PPOLL_` or `FUZZ_` name it holds, and stdin.
 */
function machineCallsView(fixture: SandboxFixture): unknown[] {
  if (!existsSync(fixture.machineLog)) return [];
  const hostNames = new Set(Object.keys(process.env));
  return readFileSync(fixture.machineLog, "utf8").split("\n").filter(Boolean).map((line) => {
    const call = JSON.parse(line) as { args: string[]; env: string[]; stdin: string };
    const words = call.args.map((word) => (word.includes("\n") ? `<script ${word.split("\n")[0]}>` : word)
      .replace(/ws_[0-9a-f-]{36}/gu, "ws_<minted>")
      .replace(/\b[0-9a-f]{16}\b/gu, "<nonce>"));
    return { args: words, env: call.env.filter((name) => !hostNames.has(name) || /^(?:PPOLL|FUZZ)_/u.test(name)), stdin: call.stdin };
  });
}

export async function runMachineExecSandboxProvider(fixture: SandboxFixture, setup: ScenarioSetup & { readonly machine?: GroupSetup }): Promise<unknown> {
  CALLS.length = 0;
  writeFileSync(fixture.machineLog, "");
  const extra: (readonly [string, string])[] = [[fixture.machineRuntime, "<machine-cli>"]];
  const options = build(own(setup, "options") as GroupSetup | undefined, { dockerBinary: fixture.machineRuntime })!;
  // The machine handle is the caller's own `{ providerRef }` unless the case passes another handle.
  const machine = build(own(setup, "machine") as GroupSetup | undefined, { providerRef: MACHINE_REF })!;
  if (!Object.hasOwn(options, "machine")) Object.defineProperty(options, "machine", { value: machine, enumerable: true, writable: true, configurable: true });
  // Options without `dockerBinary` run the `docker` on PATH: make that the fake machine CLI (the same run on every host).
  const searchPath = process.env["PATH"];
  if (!Object.hasOwn(options, "dockerBinary")) process.env["PATH"] = `${fixture.fakeMachineBin}${path.delimiter}${searchPath ?? ""}`;
  try {
    return await machineScenario(fixture, setup, options, extra);
  } finally {
    if (searchPath !== undefined) process.env["PATH"] = searchPath;
  }
}

async function machineScenario(fixture: SandboxFixture, setup: ScenarioSetup, options: object, extra: readonly (readonly [string, string])[]): Promise<unknown> {
  let provider: ReturnType<typeof createMachineExecSandboxProvider>;
  try {
    provider = createMachineExecSandboxProvider(options as never);
  } catch (error) {
    return { construct: failure(error, fixture, extra) };
  }
  let workspace: Awaited<ReturnType<ReturnType<typeof createMachineExecSandboxProvider>["createWorkspace"]>>;
  try {
    workspace = await provider.createWorkspace(build(own(setup, "spec") as GroupSetup | undefined, {}) as never);
  } catch (error) {
    return { create: failure(error, fixture, extra), calls: machineCallsView(fixture) };
  }
  const minted: (readonly [string, string])[] = [...extra, [workspace.rootDir, "<workspace>"]];
  try {
    const input = { command: PROBE_NAME, ...build(own(setup, "input") as GroupSetup | undefined, {}) };
    const run = await settle(() => provider.exec(workspace, input as never), (value) => resultView(value, fixture, minted), fixture, minted);
    return { root: normaliseText(workspace.rootDir, fixture).replace(/ws_[0-9a-f-]{36}/gu, "ws_<minted>"), label: own(workspace, "label") ?? null, calls: machineCallsView(fixture), run };
  } finally {
    await provider.destroyWorkspace(workspace).catch(() => undefined);
  }
}

/** The provider name the `remote` scenarios register (a recording provider: no machine, no network). */
export const REMOTE_PROVIDER = "ppoll-remote";

export async function runRemoteSandbox(fixture: SandboxFixture, setup: ScenarioSetup): Promise<unknown> {
  CALLS.length = 0;
  const built: unknown[] = [];
  const received: unknown[] = [];
  const unregister = registerRemoteSandboxProvider(REMOTE_PROVIDER, (policy) => {
    built.push(ownView(policy));
    return {
      mode: "remote",
      async run(command) {
        received.push({ command: ownView(command), envKeys: forInKeys(own(command, "env")) });
        return { exitCode: 0, stdout: "remote-ran", stderr: "", timedOut: false };
      },
      async readFile() { return ""; },
      async writeFile() {},
      async listFiles() { return []; }
    };
  });
  try {
    const policy = build(own(setup, "policy") as GroupSetup | undefined, { mode: "remote", provider: REMOTE_PROVIDER })!;
    let sandbox: ReturnType<typeof createSandbox>;
    try {
      sandbox = createSandbox(policy as never);
    } catch (error) {
      return { construct: failure(error, fixture), calls: calledOnce() };
    }
    const command = build(own(setup, "command") as GroupSetup | undefined, { command: PROBE_NAME })!;
    const run = await settle(() => sandbox.run(command as never), (value) => resultView(value, fixture), fixture);
    await sandbox.dispose?.();
    return { built, received, run, calls: calledOnce() };
  } finally {
    unregister();
  }
}

type Runner = (fixture: SandboxFixture, setup: ScenarioSetup & { readonly ctx?: GroupSetup; readonly machine?: GroupSetup }) => Promise<unknown>;
const normalised = (runner: Runner): Runner => async (fixture, setup) => normaliseDeep(await runner(fixture, setup), fixture);
export const RUNNERS: Record<AdapterName, Runner> = {
  LocalSandbox: normalised(runLocalSandbox),
  DockerSandbox: normalised(runDockerSandbox),
  ManagedRuntimeSandbox: normalised(runManagedRuntimeSandbox),
  ManagedVerifierSandbox: normalised(runManagedVerifierSandbox),
  LocalSandboxProvider: normalised(runLocalSandboxProvider),
  ContainerSandboxProvider: normalised(runContainerSandboxProvider),
  MachineExecSandboxProvider: normalised(runMachineExecSandboxProvider),
  RemoteSandbox: normalised(runRemoteSandbox),
  createSandbox: normalised((fixture, setup) => runDockerSandbox(fixture, setup, true))
};
