import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  checkFrameworkBundleFiles,
  createFrameworkBundle,
  createFrameworkReleaseCommandPlanStatus,
  frameworkBundleToFiles,
  frameworkReleaseCommandPlanFromManifest,
  parseAgentSpec,
  parseAgentWorkflow,
  parseFrameworkBundleManifest,
  summarizeOmegaProofReceiptStatus,
  type AgentSpec,
  type AgentWorkflow,
  type FrameworkBundleCheckFile,
  type FrameworkBundleCheckResult,
  type JsonObject,
  type OmegaFrameworkReleaseCommand,
  type OmegaFrameworkReleaseCommandArtifactEvidence,
  type OmegaFrameworkReleaseCommandPlan,
  type OmegaFrameworkReleaseCommandPlanStatus,
  type OmegaTeamProtocolPreset,
  type OmegaFrameworkBundleManifest
} from "@omega/core";

export interface FrameworkCommandIo {
  readonly stdout?: {
    write(chunk: string): void;
  };
  readonly stderr?: {
    write(chunk: string): void;
  };
}

export async function frameworkCommand(args: readonly string[], io: FrameworkCommandIo = {}): Promise<number> {
  const command = args[0];
  if (!command || command === "help" || command === "--help") {
    printFrameworkHelp(io);
    return 0;
  }

  if (command === "check") {
    return frameworkCheck(args.slice(1), io);
  }

  if (command === "bundle" || command === "create") {
    return frameworkBundle(args.slice(1), io);
  }

  if (command === "commands" || command === "plan") {
    return frameworkCommands(args.slice(1), io);
  }

  if (command === "status" || command === "receipts") {
    return frameworkStatus(args.slice(1), io);
  }

  throw new Error(`Unknown framework command: ${command}`);
}

function projectRootForManifest(manifestPath: string): string {
  const manifestDir = path.dirname(path.resolve(manifestPath));
  const parts = manifestDir.split(path.sep);
  const omegaIdx = parts.lastIndexOf(".omega");
  if (omegaIdx > 0 && parts[omegaIdx + 1] === "framework") {
    return parts.slice(0, omegaIdx).join(path.sep) || path.sep;
  }
  return manifestDir;
}

async function frameworkCheck(args: readonly string[], io: FrameworkCommandIo): Promise<number> {
  const manifestPath = await frameworkCheckManifestPath(positional(args));
  if (!manifestPath) {
    throw new Error(`Usage: ${FRAMEWORK_CHECK_USAGE}`);
  }
  const manifest = parseFrameworkBundleManifest(await readJsonFile(manifestPath));
  const files = await loadFrameworkBundleFiles(manifestPath, manifest);
  const result = checkFrameworkBundleFiles({ manifest, files, baseDir: projectRootForManifest(manifestPath) });
  printFrameworkCheckResult(manifestPath, result, hasFlag(args, "--json"), io);
  return result.passed ? 0 : 1;
}

async function frameworkBundle(args: readonly string[], io: FrameworkCommandIo): Promise<number> {
  const specPaths = uniqueStrings(valuesAfter(args, "--spec"));
  const workflowPaths = uniqueStrings(valuesAfter(args, "--workflow"));
  if (specPaths.length === 0 && workflowPaths.length === 0) {
    throw new Error(`Usage: ${FRAMEWORK_BUNDLE_USAGE}`);
  }

  const agents = await Promise.all(specPaths.map(readAgentSpec));
  const workflows = await Promise.all(workflowPaths.map(readAgentWorkflow));
  const id = valueAfter(args, "--id");
  const description = valueAfter(args, "--description");
  const version = valueAfter(args, "--version");
  const caseInput = valueAfter(args, "--case-input");
  const expectedOutputContains = valueAfter(args, "--expected-output-contains");
  const teamProtocol = frameworkProtocolFromArg(valueAfter(args, "--team-protocol"));
  const bundle = createFrameworkBundle({
    ...(id !== undefined ? { id } : {}),
    name: valueAfter(args, "--name") ?? defaultBundleName(agents, workflows),
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    agents,
    workflows,
    ...(caseInput !== undefined ? {
      cases: [{
        id: valueAfter(args, "--case-id") ?? "smoke",
        input: caseInput,
        ...(expectedOutputContains !== undefined
          ? { expectedOutputContains }
          : {})
      }]
    } : {}),
    ...(teamProtocol !== undefined ? { communicationProfile: teamProtocol } : {}),
    metadata: {
      source: "omega.framework.bundle",
      specPaths,
      workflowPaths
    }
  });
  const outDir = valueAfter(args, "--out-dir") ?? `.omega/framework/${bundle.id}`;
  const basePath = frameworkBundleBasePath(outDir);
  const files = frameworkBundleToFiles(bundle, { basePath });
  await Promise.all(files.map((file) => writeJsonFile(file.path, file.content)));
  const manifestFile = files.find((file) => file.kind === "manifest");
  const manifest = parseFrameworkBundleManifest(manifestFile?.content);
  const result = checkFrameworkBundleFiles({
    manifest,
    files: files
      .filter((file) => file.kind !== "manifest")
      .map((file) => ({ path: file.path, content: file.content }))
  });
  printFrameworkBundleResult({
    manifestPath: manifestFile?.path ?? path.join(basePath, "omega.framework.json"),
    files,
    result,
    json: hasFlag(args, "--json"),
    io
  });
  return result.passed ? 0 : 1;
}

async function frameworkCommands(args: readonly string[], io: FrameworkCommandIo): Promise<number> {
  const manifestPath = positional(args)[0];
  if (!manifestPath) {
    throw new Error(`Usage: ${FRAMEWORK_COMMANDS_USAGE}`);
  }
  const manifest = parseFrameworkBundleManifest(await readJsonFile(manifestPath));
  const files = await loadFrameworkBundleFiles(manifestPath, manifest);
  const result = checkFrameworkBundleFiles({ manifest, files });
  const commandPlan = requiredFrameworkReleaseCommandPlan(manifest);
  printFrameworkCommandPlan(manifestPath, commandPlan, result, {
    json: hasFlag(args, "--json"),
    script: hasFlag(args, "--script")
  }, io);
  return result.passed ? 0 : 1;
}

async function frameworkStatus(args: readonly string[], io: FrameworkCommandIo): Promise<number> {
  const manifestPath = positional(args)[0];
  if (!manifestPath) {
    throw new Error(`Usage: ${FRAMEWORK_STATUS_USAGE}`);
  }
  const manifest = parseFrameworkBundleManifest(await readJsonFile(manifestPath));
  const files = await loadFrameworkBundleFiles(manifestPath, manifest);
  const result = checkFrameworkBundleFiles({ manifest, files });
  const commandPlan = requiredFrameworkReleaseCommandPlan(manifest);
  const artifacts = await loadFrameworkCommandArtifactEvidence(manifestPath, manifest, commandPlan, hasFlag(args, "--require-integrity"));
  const status = createFrameworkReleaseCommandPlanStatus({ plan: commandPlan, artifacts });
  printFrameworkCommandStatus(manifestPath, commandPlan, result, status, artifacts, hasFlag(args, "--json"), io);
  const requireComplete = hasFlag(args, "--require-complete");
  return result.passed && status.failedCommands === 0 && (!requireComplete || status.state === "complete") ? 0 : 1;
}

async function loadFrameworkBundleFiles(
  manifestPath: string,
  manifest: OmegaFrameworkBundleManifest
): Promise<FrameworkBundleCheckFile[]> {
  const files: FrameworkBundleCheckFile[] = [];
  const manifestDir = path.dirname(path.resolve(manifestPath));
  const commonRoot = commonManifestRoot(manifest.files.map((file) => file.path));
  for (const file of manifest.files) {
    // Bundle entries belong to the selected manifest, not an original copy in cwd.
    const relativePath = commonRoot
      ? path.posix.relative(commonRoot, normalizeManifestPath(file.path))
      : normalizeManifestPath(file.path);
    const diskPath = path.resolve(manifestDir, relativePath);
    try {
      files.push({
        path: file.path,
        content: await readJsonFile(diskPath) as FrameworkBundleCheckFile["content"]
      });
    } catch (error) {
      if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
        continue;
      }
      throw error;
    }
  }
  return files;
}

async function loadFrameworkCommandArtifactEvidence(
  manifestPath: string,
  manifest: OmegaFrameworkBundleManifest,
  commandPlan: OmegaFrameworkReleaseCommandPlan, requireIntegrity = false
): Promise<OmegaFrameworkReleaseCommandArtifactEvidence[]> {
  const commonRoot = commonManifestRoot(manifest.files.map((file) => file.path));
  const paths = uniqueStrings(commandPlan.commands.flatMap((command) => [
    ...(command.consumes ?? []),
    ...(command.produces ?? []),
    ...(command.stdoutPath !== undefined ? [command.stdoutPath] : [])
  ]));
  return Promise.all(paths.map((item) => readFrameworkArtifactEvidence(manifestPath, item, commonRoot, requireIntegrity)));
}

async function readFrameworkArtifactEvidence(
  manifestPath: string,
  artifactPath: string,
  commonRoot: string, requireIntegrity = false
): Promise<OmegaFrameworkReleaseCommandArtifactEvidence> {
  let diskPath: string;
  try {
    diskPath = await resolveFrameworkBundleDiskPath(manifestPath, artifactPath, commonRoot);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Framework bundle file not found:")) {
      return { path: artifactPath, exists: false };
    }
    throw error;
  }
  const raw = await readFile(diskPath, "utf8");
  try {
    const parsed = JSON.parse(raw) as unknown;
    const receipt = verifiedFrameworkReceiptStatus(parsed, requireIntegrity);
    return {
      path: artifactPath,
      exists: true,
      resolvedPath: diskPath,
      jsonReadable: true,
      ...(receipt.passed !== undefined ? { passed: receipt.passed } : {}),
      ...(receipt.summary !== undefined ? { summary: receipt.summary } : {}), integrity: receipt.integrity
    };
  } catch {
    return {
      path: artifactPath,
      exists: true,
      resolvedPath: diskPath,
      jsonReadable: false,
      summary: "Artifact exists but is not readable JSON."
    };
  }
}

async function resolveFrameworkBundleDiskPath(manifestPath: string, manifestFilePath: string, commonRoot: string): Promise<string> {
  const manifestDir = path.dirname(path.resolve(manifestPath));
  const candidates = uniqueStrings([
    path.isAbsolute(manifestFilePath) ? manifestFilePath : "",
    path.resolve(manifestFilePath),
    path.resolve(manifestDir, manifestFilePath),
    path.resolve(manifestDir, commonRoot ? path.posix.relative(commonRoot, normalizeManifestPath(manifestFilePath)) : manifestFilePath)
  ]);

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next location. Bundles may store paths relative to cwd or to the manifest root.
    }
  }
  throw new Error(`Framework bundle file not found: ${manifestFilePath}`);
}

function commonManifestRoot(paths: readonly string[]): string {
  if (paths.length === 0) {
    return "";
  }
  const parts = paths.map((item) => normalizeManifestPath(item).split("/").slice(0, -1));
  let cursor = 0;
  while (parts.every((item) => item[cursor] !== undefined && item[cursor] === parts[0]?.[cursor])) {
    cursor += 1;
  }
  return parts[0]?.slice(0, cursor).join("/") ?? "";
}

function normalizeManifestPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function printFrameworkCheckResult(
  manifestPath: string,
  result: FrameworkBundleCheckResult,
  json: boolean,
  io: FrameworkCommandIo
): void {
  if (json) {
    writeOut(io, `${JSON.stringify(withMaskedEvidenceIntegrity({ action: "framework.check", manifestPath, result }), null, 2)}\n`);
    return;
  }

  writeOut(
    io,
    `Framework bundle ${result.passed ? "passed" : "failed"}: ${manifestPath} (${result.files} files, ${result.errors} error(s), ${result.warnings} warning(s))\n`
  );
  writeOut(
    io,
    `agents=${result.counts.agent_spec} workflows=${result.counts.workflow} evals=${result.counts.eval_suite} workflowEvals=${result.counts.workflow_eval_suite} optimizations=${result.counts.agent_optimization_plan + result.counts.workflow_optimization_plan}\n`
  );
  for (const issue of result.issues) {
    writeOut(io, `${issue.severity}: ${issue.path}: ${issue.message}${issue.filePath ? ` (${issue.filePath})` : ""}\n`);
  }
}

function printFrameworkBundleResult(input: {
  readonly manifestPath: string;
  readonly files: readonly { readonly path: string; readonly kind: string }[];
  readonly result: FrameworkBundleCheckResult;
  readonly json: boolean;
  readonly io: FrameworkCommandIo;
}): void {
  if (input.json) {
    writeOut(input.io, `${JSON.stringify({
      action: "framework.bundle",
      manifestPath: input.manifestPath,
      files: input.files.map((file) => ({ path: file.path, kind: file.kind })),
      result: input.result
    }, null, 2)}\n`);
    return;
  }
  writeOut(
    input.io,
    `Framework bundle written: ${input.manifestPath} (${input.files.length} file(s), ${input.result.errors} error(s), ${input.result.warnings} warning(s))\n`
  );
  writeOut(input.io, `Inspect commands: omega framework commands ${input.manifestPath}\n`);
}

function printFrameworkCommandPlan(
  manifestPath: string,
  commandPlan: OmegaFrameworkReleaseCommandPlan,
  result: FrameworkBundleCheckResult,
  options: { readonly json: boolean; readonly script: boolean },
  io: FrameworkCommandIo
): void {
  if (options.json) {
    writeOut(io, `${JSON.stringify({ action: "framework.commands", manifestPath, result, commandPlan }, null, 2)}\n`);
    return;
  }

  if (options.script) {
    for (const command of commandPlan.commands) {
      writeOut(io, `${shellCommand(command)}\n`);
    }
    return;
  }

  writeOut(io, `Framework command plan: ${commandPlan.id} (${commandPlan.commands.length} command(s))\n`);
  writeOut(io, `bundle=${commandPlan.bundleId} check=${result.passed ? "passed" : "failed"} errors=${result.errors} warnings=${result.warnings}\n`);
  for (const [index, command] of commandPlan.commands.entries()) {
    writeOut(io, `${index + 1}. ${command.label}\n`);
    writeOut(io, `   ${shellCommand(command)}\n`);
  }
}

function printFrameworkCommandStatus(
  manifestPath: string,
  commandPlan: OmegaFrameworkReleaseCommandPlan,
  result: FrameworkBundleCheckResult,
  status: OmegaFrameworkReleaseCommandPlanStatus,
  artifacts: readonly OmegaFrameworkReleaseCommandArtifactEvidence[],
  json: boolean,
  io: FrameworkCommandIo
): void {
  if (json) {
    writeOut(io, `${JSON.stringify({
      action: "framework.status",
      manifestPath,
      result,
      commandPlan,
      artifacts,
      status
    }, null, 2)}\n`);
    return;
  }

  writeOut(io, `Framework command status: ${status.state} (${status.completedCommands}/${status.totalCommands} complete, ${status.readyCommands} ready, ${status.blockedCommands} blocked, ${status.failedCommands} failed)\n`);
  writeOut(io, `bundle=${status.bundleId} check=${result.passed ? "passed" : "failed"} errors=${result.errors} warnings=${result.warnings}\n`);
  if (status.nextCommandId !== undefined) {
    const next = status.commands.find((item) => item.id === status.nextCommandId);
    writeOut(io, `Next: ${status.nextCommandLabel}\n`);
    if (next !== undefined) {
      writeOut(io, `      ${shellCommand(next.command)}\n`);
    }
  }
  for (const command of status.commands) {
    writeOut(io, `${command.index + 1}. ${command.state} ${command.label}\n${unverifiedFrameworkReceiptLines(command.receipts)}`);
    if (command.missingConsumes.length > 0) {
      writeOut(io, `   missing inputs: ${command.missingConsumes.join(", ")}\n`);
    }
    if (command.missingProduces.length > 0) {
      writeOut(io, `   missing receipts: ${command.missingProduces.join(", ")}\n`);
    }
    for (const receipt of command.receipts.filter((item) => item.exists && item.passed === false)) {
      writeOut(io, `   failed receipt: ${receipt.path}${receipt.summary ? ` (${receipt.summary})` : ""}\n`);
    }
  }
}

function printFrameworkHelp(io: FrameworkCommandIo): void {
  writeOut(io, `omega framework

Commands:
${renderFamilyHelp(FRAMEWORK_COMMANDS)}
`);
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function readAgentSpec(filePath: string): Promise<AgentSpec> {
  return parseAgentSpec(await readJsonFile(filePath));
}

async function readAgentWorkflow(filePath: string): Promise<AgentWorkflow> {
  return parseAgentWorkflow(await readJsonFile(filePath));
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await writeFile(path.resolve(filePath), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function positional(args: readonly string[]): string[] {
  return args.filter((arg) => !arg.startsWith("--"));
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function frameworkBundleBasePath(outDir: string): string {
  const relative = path.relative(process.cwd(), path.resolve(outDir));
  return normalizeManifestPath(relative);
}

function defaultBundleName(agents: readonly AgentSpec[], workflows: readonly AgentWorkflow[]): string {
  if (workflows.length === 1) {
    return `${workflows[0]!.name} Framework`;
  }
  if (agents.length === 1) {
    return `${agents[0]!.name} Framework`;
  }
  return "Omega Framework Bundle";
}

function frameworkProtocolFromArg(value: string | undefined): OmegaTeamProtocolPreset | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "compact" || value === "handoff-review" || value === "governed-deliberation") {
    return value;
  }
  throw new Error("--team-protocol must be compact, handoff-review, or governed-deliberation.");
}

function requiredFrameworkReleaseCommandPlan(manifest: OmegaFrameworkBundleManifest): OmegaFrameworkReleaseCommandPlan {
  const value = frameworkReleaseCommandPlanFromManifest(manifest);
  if (value === undefined) {
    throw new Error("Framework bundle manifest does not include a valid release command plan.");
  }
  return value;
}

function shellCommand(command: OmegaFrameworkReleaseCommand): string {
  const base = command.args.map(shellQuote).join(" ");
  return command.stdoutPath !== undefined ? `${base} > ${shellQuote(command.stdoutPath)}` : base;
}

function frameworkReceiptStatus(value: unknown): { readonly passed?: boolean; readonly summary?: string } {
  const proofReceipt = summarizeOmegaProofReceiptStatus(value);
  if (proofReceipt !== undefined) {
    return {
      passed: proofReceipt.passed,
      summary: proofReceipt.summary
    };
  }
  if (!isJsonObject(value)) {
    return {};
  }
  if (typeof value.passed === "boolean") {
    return { passed: value.passed, summary: `passed=${value.passed}` };
  }
  if (isJsonObject(value.result) && typeof value.result.passed === "boolean") {
    return { passed: value.result.passed, summary: `passed=${value.result.passed}` };
  }
  if (isJsonObject(value.release) && typeof value.release.status === "string") {
    const releaseStatus = value.release.status;
    return {
      passed: releaseStatus === "ready" || releaseStatus === "promoted",
      summary: `release status=${releaseStatus}`
    };
  }
  if (typeof value.selectedCandidateId === "string" && Array.isArray(value.candidates)) {
    const selected = value.candidates.find((candidate) => isJsonObject(candidate) && candidate.id === value.selectedCandidateId);
    if (isJsonObject(selected) && typeof selected.passed === "boolean") {
      return {
        passed: selected.passed,
        summary: `selected=${value.selectedCandidateId} passed=${selected.passed}`
      };
    }
  }
  return {};
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+,\-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function writeOut(io: FrameworkCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

// Known issue #80: a receipt is verified, not trusted. Its sha256 digest is checked first: a receipt that changed
// after it was written fails, whatever it says, and one with no digest keeps what it says but is labelled
// unverified, or fails under --require-integrity when it states a result. A file that claims a proof receipt
// protocol but is not a valid receipt fails instead of throwing into the "not readable JSON" path, which counted
// it as complete. Kept outside that path's try on purpose.
type FrameworkReceiptIntegrity = OmegaEvidenceIntegrityState;

function verifiedFrameworkReceiptStatus(value: unknown, requireIntegrity = false): {
  readonly passed?: boolean;
  readonly summary?: string;
  readonly integrity: FrameworkReceiptIntegrity;
} {
  const integrity = verifyOmegaEvidenceIntegrity(value);
  if (integrity.state === "mismatch") {
    return { passed: false, summary: integrity.summary, integrity: integrity.state };
  }
  let receipt: { readonly passed?: boolean; readonly summary?: string };
  try {
    receipt = frameworkReceiptStatus(value);
  } catch (caught) { const error = receiptErrorForDisplay(caught); // framework-command.ts:567: lines 3+ joined in and masked whole before the two-line cut (receiptErrorForDisplay)
    return {
      passed: false,
      // framework-command.ts:570: the message is NORMALISED then masked WHOLE for registered values (displayText, r5) before its first two lines are kept, so a multi-line registered value (a receipt evidenceRefs key, for one) is replaced whole, never left as its first line.
      summary: `invalid proof receipt: ${maskForDisplay(error instanceof Error ? displayText(error.message, { keepTab: true, keepNewline: true }).split(/\r\n|\n|\r/u).slice(0, 2).join(" ") : String(error))}`, // masked again after the join on every branch: the join can make a value whole (r8 P2-3)
      integrity: integrity.state
    };
  }
  if (integrity.state === "unverified" && requireIntegrity && receipt.passed !== undefined) {
    return { passed: false, summary: "unverified: no sha256 digest recorded, and --require-integrity is set", integrity: integrity.state };
  }
  if (integrity.state === "unverified") {
    return {
      ...receipt,
      summary: `${receipt.summary !== undefined ? `${receipt.summary}; ` : ""}unverified: no sha256 digest recorded`,
      integrity: integrity.state
    };
  }
  return { ...receipt, integrity: integrity.state };
}

function unverifiedFrameworkReceiptLines(receipts: readonly OmegaFrameworkReleaseCommandArtifactEvidence[]): string {
  return receipts
    .filter((item) => item.exists && item.passed !== false && item.integrity === "unverified")
    .map((item) => `   unverified receipt: ${item.path} (no sha256 digest; its result is read as written)\n`)
    .join("");
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { verifyOmegaEvidenceIntegrity, type OmegaEvidenceIntegrityState } from "@omega/core";
import { renderFamilyHelp } from "./family-command-lines.js";
import {
  FRAMEWORK_BUNDLE_USAGE,
  FRAMEWORK_CHECK_USAGE,
  FRAMEWORK_COMMANDS,
  FRAMEWORK_COMMANDS_USAGE,
  FRAMEWORK_STATUS_USAGE
} from "./family-inventories/framework.js";
import { withMaskedEvidenceIntegrity } from "./environment-variable-name.js";
import { displayText, maskForDisplay } from "./display-cut.js";

/**
 * A receipt error whose message line 570 cuts to its first two lines joined with a space (adversarial S4): the
 * join can turn a registered value carried with newlines for its spaces into the value itself, so the cut must see it
 * whole. The message is normalised and masked whole (displayText), ALL its lines are joined with a space, and that text is cut by
 * displayText (masked whole again before the cut, a trailing registered start dropped) where the first two lines end.
 * A message of at most two lines, or a thrown non-Error, is returned as it was (line 570 masks it whole).
 */
function receiptErrorForDisplay(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const lines = displayText(error.message, { keepTab: true, keepNewline: true }).split(/\r\n|\n|\r/u); // normalised (a CR is a newline) and masked whole first, also across the newlines the join removes (r5)
  if (lines.length <= 2) return error;
  return new Error(displayText(lines.join(" "), { max: (lines[0] ?? "").length + 1 + (lines[1] ?? "").length, keepTab: true }));
}

// `omega init` once wrote `omega framework check .omega/framework/*/omega.framework.json --json` as the scaffold's
// `framework` script. cmd.exe never expands a `*`, so on Windows the pattern itself reached `frameworkCheck` and the
// read failed with a raw ENOENT (on POSIX too, when nothing matched). `framework check` now expands a `*` or `?` in a
// path that does not exist itself, the same way on every OS. Imported last, as above, so the cited lines do not move.
import { readdir, stat } from "node:fs/promises";
import { regExpTester } from "./own-fields.js";

/** A `framework check` pattern that names no manifest, or several. Thrown, so it exits 1 as the command's usage error does. */
class FrameworkManifestPatternError extends Error {
  readonly pattern: string;
  readonly matches: readonly string[];
  constructor(pattern: string, matches: readonly string[]) {
    super(
      matches.length === 0
        ? `Framework manifest file not found: nothing matches ${pattern}. Pass the bundle's manifest path, for example: omega framework check .omega/framework/<id>/omega.framework.json --json`
        : `Invalid argument: ${pattern} matches ${matches.length} framework manifests, and framework check reads one. Pass one of them:\n${matches.map((match) => `  ${match}`).join("\n")}`
    );
    this.name = "FrameworkManifestPatternError";
    this.pattern = pattern;
    this.matches = matches;
  }
}

/**
 * The manifest `framework check` reads for its arguments. Several paths are refused by name. The one argument is returned as it is when it is missing or
 * empty (the usage error), when it has no `*` or `?`, or when that path exists or cannot be looked at for another
 * reason than being absent (the read then fails as it always did). Otherwise it is expanded: exactly one match is
 * returned, and none or several throw FrameworkManifestPatternError, which names them. It never picks the first.
 */
async function frameworkCheckManifestPath(paths: readonly string[]): Promise<string | undefined> {
  if (paths.length > 1) {
    // A shell that expands the old scaffold's `.omega/framework/*/omega.framework.json` passes every match. Reading
    // only the first would report the others as checked when they were not, so several paths are refused by name.
    throw new Error(
      `Invalid argument: framework check reads one manifest and was given ${paths.length}:\n${paths.map((manifest) => `  ${manifest}`).join("\n")}\nRun it once for each manifest.`
    );
  }
  const requested = paths[0];
  if (!requested || !hasFrameworkPatternWildcard(requested) || !(await frameworkPathIsMissing(requested))) {
    return requested;
  }
  const matches = await expandFrameworkManifestPattern(requested);
  if (matches.length !== 1) {
    throw new FrameworkManifestPatternError(requested, matches);
  }
  return matches[0];
}

/** True only when the path is absent. Windows reports a path holding `*` as absent (ENOENT), as the crash did. */
async function frameworkPathIsMissing(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return false;
  } catch (error) {
    return isMissingPathError(error);
  }
}

/**
 * Every file the pattern names, sorted. A segment with `*` or `?` is matched against the names `readdir` lists: `*`
 * is any run of characters, `?` is one, everything else is literal, and neither matches a leading `.` (as in a POSIX
 * shell). Any other segment is joined as it is. A folder that is absent, or is a file, matches nothing; any other
 * error is thrown. Only files are kept.
 */
async function expandFrameworkManifestPattern(pattern: string): Promise<string[]> {
  const { root, segments } = frameworkManifestPatternSegments(pattern);
  let candidates = [root];
  for (const segment of segments) {
    if (!hasFrameworkPatternWildcard(segment)) {
      candidates = candidates.map((candidate) => path.join(candidate, segment));
      continue;
    }
    const matchesSegment = frameworkPatternSegmentMatcher(segment);
    const next: string[] = [];
    for (const candidate of candidates) {
      for (const name of await frameworkPatternDirectoryNames(candidate === "" ? "." : candidate)) {
        if (matchesSegment(name)) {
          next.push(path.join(candidate, name));
        }
      }
    }
    candidates = next;
  }
  const files: string[] = [];
  for (const candidate of candidates) {
    if (await isFrameworkManifestFile(candidate)) {
      files.push(candidate);
    }
  }
  return files.sort();
}

/**
 * A pattern's root (`""` when it is relative) and its segments. On Windows both `/` and `\` separate segments: the
 * scaffold's script uses `/`, and cmd.exe passes it as it is. Exported for its test, which runs the win32 rules on
 * any OS.
 */
export function frameworkManifestPatternSegments(
  pattern: string,
  platform: NodeJS.Platform = process.platform
): { readonly root: string; readonly segments: readonly string[] } {
  const win32 = platform === "win32";
  const root = (win32 ? path.win32 : path.posix).parse(pattern).root;
  const segments = pattern.slice(root.length).split(win32 ? /[\\/]+/u : /\/+/u).filter((segment) => segment !== "");
  return { root, segments };
}

function hasFrameworkPatternWildcard(value: string): boolean {
  return value.includes("*") || value.includes("?");
}

/** `*` becomes any run of characters and `?` one; every other character matches only itself (a regular-expression one is escaped). */
function frameworkPatternSegmentMatcher(segment: string): (name: string) => boolean {
  const source = Array.from(segment, (char) => (char === "*" ? ".*" : char === "?" ? "." : "\\^$.*+?()[]{}|/".includes(char) ? `\\${char}` : char)).join("");
  const matchesName = regExpTester(new RegExp(`^${source}$`, "su"));
  return (name) => (segment.startsWith(".") || !name.startsWith(".")) && matchesName(name);
}

async function frameworkPatternDirectoryNames(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }
}

async function isFrameworkManifestFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
