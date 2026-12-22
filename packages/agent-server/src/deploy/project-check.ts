// Checking a project before it is bundled and deployed: one concern, and no project code runs. The project
// is found the way `omega dev` finds it: omega.studio.json, else the omega.workflow.json and omega.agent.json
// an `omega init` project has (so init, dev and deploy agree on its entries). Every entry must be valid and
// name a module inside the project that the bundle will carry. An env file it names must be bundled too, so a
// secret file (`.env`) named there is refused: its values belong in deploy-time secrets, never in a bundle.
// Dependencies on @omega packages are provided by the runtime; any other is installed from the project's
// lockfile, so the image stages are planned here too, and a project they cannot build is refused before
// anything is built, with every problem at once.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isShownName, NO_ENTRIES_MESSAGE, shownName, skippedConfigLine } from "@omega/studio";
import { STUDIO_PROJECT_MANIFEST_FILE, type StudioManifestEnv } from "@omega/studio-protocol";
import { applyBuildOverrides, parseBuildOverrides, readBuildConfig, type BuildConfig, type BuildOverrides } from "./build-config.js";
import { BundleError, isExcludedFromBundle, readLangGraphEnvPath } from "./bundle.js";
import { DependencyPlanError } from "./deps/install-plan.js";
import { installedDependencies, readPackageManifest } from "./deps/package-manifest.js";
import { planStages } from "./stages/index.js";
import type { StagePlan } from "./stages/types.js";

export interface DeployProjectEntry {
  readonly id: string;
  readonly kind: string;
  readonly module: string;
}

export interface DeployProject {
  readonly root: string;
  /** Manifest or first init file; for foreign discovery, the project directory (no manifest is generated). */
  readonly manifestPath: string;
  /** `foreign` is bridge discovery eligibility, not a described or ready agent. */
  readonly source: "manifest" | "init" | "foreign";
  /** The manifest's `name`, else the directory name. */
  readonly name: string;
  readonly entries: readonly DeployProjectEntry[];
  /** package.json production dependencies other than runtime-provided Omega packages: what a deploy installs. */
  readonly thirdPartyDependencies: readonly string[];
  /** omega.studio.json's `build` key (none: the runtime as it is). */
  readonly build: BuildConfig;
  /** Whether omega.studio.json has a `build` key at all (its runtime's Studio must then accept the key). */
  readonly buildKey: boolean;
  /** The image stages planned for the project; empty when its image is built straight FROM the runtime. */
  readonly stages: readonly StagePlan[];
  /** Explicit or discovered bridge: its runtime's Studio must start agent processes (BRIDGE_RUNTIME_CONTRACT). */
  readonly bridge?: true;
}

export class DeployProjectError extends Error {
  /** Set when the project has a root langgraph.json that was not loaded: the problems are its reasons, each with its fix. */
  readonly langgraphJson?: true;
  constructor(readonly problems: readonly string[], options: { readonly langgraphJson?: true } = {}) {
    super(problems.length === 1 ? problems[0]! : `The project cannot be deployed:\n${problems.map((item) => `  - ${item}`).join("\n")}`);
    this.name = "DeployProjectError";
    if (options.langgraphJson === true) this.langgraphJson = true;
  }
}

/** The options of a deploy project check. */
export interface DeployProjectCheckOptions {
  /**
   * The upload goes to a control plane, which applies or translates `env`, `node_version` and `image_distro` of a langgraph.json
   * itself (and refuses what it does not accept, in its own words): this check lets them through instead of guessing its rules.
   */
  readonly controlPlane?: boolean;
  /** Check an archive for export without requiring its graphs to start in local Docker. */
  readonly bundleOnly?: boolean;
  /** Whether the target serve runtime links published core packages (defaults to checkout detection). */
  readonly runtimeProvidesPublishedCore?: boolean;
}

/** The langgraph.json settings a control plane accepts although Omega's own server does not read them. */
const CONTROL_PLANE_LANGGRAPH_SETTINGS = ["env", "node_version", "image_distro"] as const;

/**
 * `buildOverrides` replace the project's build.install and build.command for this check only (they are validated with the
 * config's rules and never written back to omega.studio.json).
 */
export function checkDeployProject(projectPath: string, buildOverrides?: BuildOverrides, options: DeployProjectCheckOptions = {}): DeployProject {
  const resolved = path.resolve(projectPath);
  if (!existsSync(resolved)) throw new DeployProjectError([`Project ${resolved} does not exist.`]);
  const isManifest = path.basename(resolved) === STUDIO_PROJECT_MANIFEST_FILE;
  let root = isManifest ? path.dirname(resolved) : resolved;
  const exclusions = bundleSecretFiles(); // Caller policy errors are not project discovery errors.
  let source;
  try {
    if (options.controlPlane !== true && options.bundleOnly !== true) checkLocalLangGraphEnv(root);
    source = discoverStudioProject(isManifest ? resolved : root, exclusions, options.controlPlane === true ? { acceptedLangGraphSettings: CONTROL_PLANE_LANGGRAPH_SETTINGS } : undefined);
  } catch (error) {
    if (error instanceof DeployProjectError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    // Studio's own text suggests `--workflow <module>`, which a deploy does not take.
    throw new DeployProjectError([message === NO_ENTRIES_MESSAGE ? noEntriesMessage(root) : message]);
  }
  const problems: string[] = [];
  const entries: DeployProjectEntry[] = [];
  const bridges = source.bridges ?? [];
  const foreign = source.source === "fallback" && source.declarations.length === 0 && bridges.length > 0;
  if (foreign || source.langgraphSelection !== undefined) root = source.root;
  problems.push(...bridges.flatMap((bridge) => bridgeProblems(root, bridge)));
  const selections = source.langgraphSelections ?? (source.langgraphSelection === undefined ? [] : [source.langgraphSelection]);
  for (const selected of [...selections.length === 0 ? [] : [selections[0]!.config, ...selections.map((selection) => selection.module)],
    ...source.langgraphHttpApp === undefined ? [] : [source.langgraphHttpApp.module]]) {
    const file = path.resolve(root, selected), relative = relativeInside(root, file);
    if (relative === undefined) problems.push(`${selected} is outside the project, so the bundle cannot carry it.`);
    else if (!existsSync(file)) problems.push(`${selected} does not exist.`);
    else if (realpathSync(file) !== file) problems.push(`${selected} has a symbolic link; the bundle requires a real path inside the project.`);
    else if (isExcludedFromBundle(relative)) problems.push(`${selected} is in a path a bundle never carries.`);
  }
  if (source.declarations.length === 0 && bridges.length === 0 && (source.skippedConfigs?.length ?? 0) > 0) {
    // A root langgraph.json that was found and not loaded: its reason and fix, never "nothing to deploy".
    throw new DeployProjectError([...problems, ...source.skippedConfigs!.map(skippedConfigLine)], { langgraphJson: true });
  }
  if (source.declarations.length === 0 && bridges.length === 0) {
    problems.push(source.source === "fallback" ? noEntriesMessage(root) : `${STUDIO_PROJECT_MANIFEST_FILE} lists no entries.`);
  }
  if (source.env !== undefined) problems.push(...envProblems(source.env, root, "The project env"));
  for (const declaration of source.declarations) {
    if (declaration.type === "invalid") { problems.push(`${entryLabel(declaration.id)}: ${declaration.message}`); continue; }
    if (declaration.type === "json") { entries.push({ id: declaration.id, kind: declaration.kind, module: declaration.module }); continue; }
    const relative = relativeInside(root, declaration.modulePath);
    if (relative === undefined) problems.push(`${entryLabel(declaration.id)}: ${declaration.module} is outside the project, so the bundle cannot carry it.`);
    else if (!existsSync(declaration.modulePath)) problems.push(`${entryLabel(declaration.id)}: ${declaration.module} does not exist.`);
    else if (isExcludedFromBundle(relative)) problems.push(`${entryLabel(declaration.id)}: ${declaration.module} is in a path a bundle never carries.`);
    if (declaration.env !== undefined) problems.push(...envProblems(declaration.env, root, entryLabel(declaration.id)));
    entries.push({ id: declaration.id, kind: declaration.kind, module: declaration.module });
  }
  const packageJson = readPackageManifest(root);
  problems.push(...packageJson.problems);
  const read = readBuildConfig(root);
  const overridden = buildOverrides === undefined ? undefined : parseBuildOverrides(buildOverrides);
  const build = { ...read, config: applyBuildOverrides(read.config, overridden?.overrides) };
  problems.push(...read.problems, ...(overridden?.problems ?? []));
  let stages: StagePlan[] = [], refusalCause: unknown;
  if (packageJson.problems.length === 0 && read.problems.length === 0 && (overridden?.problems.length ?? 0) === 0) {
    try {
      stages = planStages({
        root, build: build.config,
        ...(packageJson.manifest === undefined ? {} : { manifest: packageJson.manifest }),
        ...(options.runtimeProvidesPublishedCore === undefined ? {} : { runtimeProvidesPublishedCore: options.runtimeProvidesPublishedCore })
      });
    } catch (error) {
      if (!(error instanceof DependencyPlanError)) throw error;
      problems.push(...error.problems); refusalCause ??= error.cause;
    }
  }
  if (problems.length > 0) throw withProjectCause(new DeployProjectError(problems), refusalCause);
  const init = source.source === "fallback";
  const first = source.declarations[0];
  return {
    root, source: foreign ? "foreign" : init ? "init" : "manifest",
    manifestPath: foreign ? root : init && first?.type === "json" ? first.filePath : path.join(root, STUDIO_PROJECT_MANIFEST_FILE),
    name: source.name, entries,
    thirdPartyDependencies: packageJson.manifest === undefined ? [] : Object.keys(installedDependencies(packageJson.manifest)).sort(),
    build: build.config, buildKey: build.present, stages,
    ...(bridges.length === 0 ? {} : { bridge: true as const })
  };
}

function noEntriesMessage(root: string): string {
  return `${root} has no ${STUDIO_PROJECT_MANIFEST_FILE}, and no omega.workflow.json or omega.agent.json from omega init, so it has ` +
    `nothing to deploy. Run \`omega init\` there, or list its entries in ${STUDIO_PROJECT_MANIFEST_FILE} ` +
    "(run omega dev in it to see what it serves).";
}

function checkLocalLangGraphEnv(root: string): void {
  let setting: string | undefined;
  try { setting = readLangGraphEnvPath(root); }
  catch (error) {
    // Let discovery report an unreadable config with its own diagnostic.
    if (error instanceof BundleError) return;
    throw error;
  }
  if (setting === undefined || !javaScriptGraphsOnly(root)) return;
  const shown = shownName(setting, "whose path is not shown"), quoted = shown === setting ? JSON.stringify(setting) : '"<path>"';
  throw new DeployProjectError([
    `langgraph.json env names the dotenv file ${shown}, which a local Docker bundle does not carry (it may hold secrets), so the deployed graphs cannot start. ` +
    `Fix: replace "env": ${quoted} with an inline map that declares each name, for example "env": {"OPENAI_API_KEY": ""}, then pass the values with --env NAME=value or --secret NAME.`
  ], { langgraphJson: true });
}

/** Whether the root langgraph.json selects graphs, every one a JavaScript or TypeScript module (the Node bridge path). */
function javaScriptGraphsOnly(root: string): boolean {
  let graphs: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(root, "langgraph.json"), "utf8"));
    graphs = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, "graphs") ? (parsed as Record<string, unknown>)["graphs"] : undefined;
  } catch { return false; }
  if (graphs === null || typeof graphs !== "object" || Array.isArray(graphs)) return false;
  const specs = Object.values(graphs as Record<string, unknown>).map((spec) => typeof spec === "string" ? spec
    : spec !== null && typeof spec === "object" && Object.hasOwn(spec, "path") ? (spec as Record<string, unknown>)["path"] : undefined);
  return specs.length > 0 && specs.every((spec) => typeof spec === "string" && /\.(?:m?js|m?ts|cts)$/.test(spec.slice(0, spec.lastIndexOf(":") > 0 ? spec.lastIndexOf(":") : spec.length)));
}

function envProblems(env: StudioManifestEnv, root: string, who: string): string[] {
  if (typeof env !== "string") return [];
  const file = path.resolve(root, env);
  const relative = relativeInside(root, file);
  if (relative === undefined) return [`${who} names env file ${env}, which is outside the project.`];
  if (isExcludedFromBundle(relative)) {
    return [`${who} names env file ${env}, which a bundle never carries (it may hold secrets). Remove \`env\` from ` +
      `${STUDIO_PROJECT_MANIFEST_FILE} for the deploy and pass the values with --env NAME=value or --secret NAME.`];
  }
  if (!existsSync(file)) return [`${who} names env file ${env}, which does not exist.`];
  return [];
}

function relativeInside(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join("/");
}

/**
 * The `bridge` key's process must start inside the bundle: its working directory is the project or a directory the
 * bundle carries, and a program named by a relative path (./server) is a file of the bundle. A program found on PATH
 * (python3, a venv's interpreter installed by a dockerfileLines RUN) is the image's, not the bundle's.
 */
function bridgeProblems(root: string, bridge: { readonly cwd: string; readonly argv: readonly string[] }): string[] {
  const problems: string[] = [];
  const cwd = path.relative(root, bridge.cwd);
  if (cwd.startsWith("..") || path.isAbsolute(cwd)) problems.push(`${STUDIO_PROJECT_MANIFEST_FILE} bridge.cwd is outside the project, so the bundle cannot carry it.`);
  else if (cwd !== "" && isExcludedFromBundle(cwd.split(path.sep).join("/"))) problems.push(`${STUDIO_PROJECT_MANIFEST_FILE} bridge.cwd is in a path a bundle never carries.`);
  else if (!existsSync(bridge.cwd)) problems.push(`${STUDIO_PROJECT_MANIFEST_FILE} bridge.cwd does not exist.`);
  const program = bridge.argv[0] ?? "";
  if (program.startsWith("./") || program.startsWith("../")) {
    const file = path.resolve(bridge.cwd, program);
    const relative = relativeInside(root, file);
    if (relative === undefined) problems.push(`${STUDIO_PROJECT_MANIFEST_FILE} bridge.command runs ${program}, which is outside the project.`);
    else if (!existsSync(file)) problems.push(`${STUDIO_PROJECT_MANIFEST_FILE} bridge.command runs ${program}, which does not exist.`);
    else if (isExcludedFromBundle(relative)) problems.push(`${STUDIO_PROJECT_MANIFEST_FILE} bridge.command runs ${program}, which is in a path a bundle never carries.`);
  }
  return problems;
}

// Imported last to keep the project validation's public citation ranges stable.
import { bundleSecretFiles } from "./bundle-secret-files.js";
import { discoverBundleProject as discoverStudioProject } from "./project-bundle-source.js";

/** `Entry "<id>"`, the id shown only in the safe shown-name shape (an id may be a token pasted into the file). */
function entryLabel(id: string): string {
  return isShownName(id) ? `Entry "${id}"` : `An entry whose id is not shown (${id.length} chars)`;
}

function withProjectCause(error: DeployProjectError, cause: unknown): DeployProjectError {
  if (cause !== undefined) Object.defineProperty(error, "cause", { value: cause, configurable: true, writable: true });
  return error;
}
