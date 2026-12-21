// Start from a sample (STUDIO-10X §6.2.1): one concern, the files. The samples Studio ships live in this package's
// `samples/` folder; one can be created only in a project with no omega.studio.json and no agents, never over a folder
// that is already there. Creating one copies its folder to ./studio-samples/<id> and writes omega.studio.json, listing
// its agents with their modules under that folder: the only writes to the person's disk (made after they confirmed),
// nothing else in the project changes, and a failure part-way removes what was written.
//
// The samples import the core Studio runs on. A folder created here has no install of its own, so the copy gets one
// link, node_modules/<that core's package name> inside the created folder, to the core this Studio runs on: its modules
// load with no `npm install`, from any folder, and use the same Omega as the worker that runs them.
//
// Two layouts. In the workspace (or a package install) the samples are this package's `samples/` and the core is found
// in node_modules. The standalone CLI bundle copies the samples next to its files as `studio-samples` and the core as
// `omega-core` (with its own package.json, under its published name). The bundle root is found exactly as
// @omega/studio-ui's findStudioUiApp() finds `studio-ui-app` (packages/studio-ui/src/node/app-files.ts LAYOUTS): beside
// this module, or one folder up (a module in the bundle's chunks/), so the two can never disagree.
//
// The link takes the shape the worker's project-core loading (module-scope.ts projectDependencyNamespaces) accepts for
// that core. The workspace core found in node_modules is linked as a symlink, as before (the worker reuses its own core
// through it). The bundle's core is linked as a small package folder under its published name, whose module re-exports
// the bundle's omega-core by its file URL: the worker accepts a published core only as a real folder inside the project
// (or a pnpm store), never as a symlink out of it, and the bundle's core cannot be copied, since its module imports the
// bundle's shared chunks beside it. The worker admits that file because it lies in the installed Omega runtime.
//
// A Studio installed without its samples never leaves an empty folder at a dead end: the list's reason then is the next
// step, first words first. In an empty folder that is the one command (between backticks, the only ones in the reason,
// so the card can show it on its own line and offer to copy it) that makes a first agent with the omega that started
// this Studio and installs what it imports: `cd <folder> && omega init . && npm install` for an installed CLI,
// `cd <folder> && node <checkout>/packages/cli/dist/index.js init . && pnpm install` for a repository checkout (the
// package manager `omega init` names for each, scaffold-dependencies.ts). The words before the command say where to run
// it: in another terminal, since the one running omega dev reads keys, not commands (in a new Command Prompt window on
// Windows: PowerShell refuses `cd /d`, and Windows PowerShell 5.1 refuses `&&`). The words after it say when Studio
// shows the agent, in the words the Add Studio to my code card uses: omega dev serves what `omega init` writes in a
// folder with no omega.studio.json, its agent says the package it imports is missing until the install is done, and the
// lockfile the install writes is a project change, so Studio reloads on its own (worker/host.ts says the same after a
// fix). With reloads off, or should the agent still say a package is missing, restarting omega dev loads it, and the
// reason says so. The command is offered only in a folder holding none of the files `omega init` writes: it refuses to
// overwrite them, and its --force would replace a person's own README.md or package.json. A folder that already has a
// project is pointed at the Add Studio to my code card instead, naming the files found. When omega did not start this
// Studio, the reason says only that there are no samples.

import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StudioProtocolError, type StudioSample, type StudioSampleCreated, type StudioSampleList } from "@omega/studio-protocol";

/** Where the samples may be, nearest first: this package's `samples/`, then the bundle's `studio-samples/`. */
const SAMPLE_LAYOUTS = ["../../samples/", "./studio-samples/", "../studio-samples/"] as const;
/** Where the bundle's core may be when node_modules has none: beside this module, or one folder up. */
const CORE_LAYOUTS = ["./omega-core/", "../omega-core/"] as const;
/** The folder samples are created in, inside the project. */
export const STUDIO_SAMPLES_FOLDER = "studio-samples";
const MANIFEST = "omega.studio.json";

/** The samples Studio ships, in the order the card lists them: their words; the agents come from their manifests. */
const SHIPPED: ReadonlyArray<Omit<StudioSample, "folder" | "agents">> = [
  {
    id: "support-desk", name: "Support desk",
    purpose: "Four agents on fictional Acme data: Support chats and asks before it writes a file or issues a refund; " +
      "Research team runs two researchers side by side, then a writer; Order router needs no model (branches, a pause, a retry); " +
      "Draft and review revises a draft until a critic approves it (a loop of at most 3 passes, then a branch)."
  }
];

/** The shipped samples folder for a module at `from`: the first layout holding a shipped sample, else this package's. */
export function studioSamplesDir(from: string | URL = import.meta.url): string {
  const candidates = SAMPLE_LAYOUTS.map((layout) => fileURLToPath(new URL(layout, from)));
  return candidates.find((dir) => SHIPPED.some((sample) => existsSync(path.join(dir, sample.id, MANIFEST)))) ??
    fileURLToPath(new URL(SAMPLE_LAYOUTS[0], from));
}

/** Where the shipped samples are (this package's `samples/`, beside `src/` and `dist/`; `studio-samples/` in the bundle). */
export const STUDIO_SAMPLES_DIR = studioSamplesDir();
const samplesDirFor = (from: string | URL): string => (from === import.meta.url ? STUDIO_SAMPLES_DIR : studioSamplesDir(from));

const KIND_WORD: Readonly<Record<string, string>> = { workflow: "Workflow", team: "Team", agent: "Agent", tree: "Workflow", society: "Team" };

interface SampleManifest {
  readonly name?: unknown;
  readonly entries?: ReadonlyArray<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

function manifestOf(id: string, dir: string = STUDIO_SAMPLES_DIR): SampleManifest {
  return JSON.parse(readFileSync(path.join(dir, id, MANIFEST), "utf8")) as SampleManifest;
}

/** The samples this Studio has on disk (`from`: the module the samples are looked up from; this one by default). */
export function shippedSamples(from: string | URL = import.meta.url): StudioSample[] {
  const dir = samplesDirFor(from);
  return SHIPPED.filter((sample) => existsSync(path.join(dir, sample.id, MANIFEST))).map((sample) => ({
    ...sample, folder: `${STUDIO_SAMPLES_FOLDER}/${sample.id}`,
    agents: (manifestOf(sample.id, dir).entries ?? []).map((entry) => ({
      label: typeof entry.label === "string" ? entry.label : String(entry.id), kind: KIND_WORD[String(entry.kind)] ?? "Workflow"
    }))
  }));
}

/** Why no sample can be created in `root` now (a project with `agents` agents), or undefined when one can. */
export function whyNotHere(root: string, agents: number, sample?: StudioSample): string | undefined {
  if (existsSync(path.join(root, MANIFEST))) return `This project already has ${MANIFEST}; a sample goes in a folder with none.`;
  if (agents > 0) return "This project already has agents; a sample goes in a folder with none.";
  if (sample !== undefined && existsSync(path.join(root, sample.folder))) return `./${sample.folder} is already there.`;
  return undefined;
}

/** `GET /studio/v1/samples` for a project at `root` with `agents` agents (`start`: how this Studio was started). */
export function studioSampleList(
  root: string, agents: number, from: string | URL = import.meta.url, start: StudioStart = currentStudioStart()
): StudioSampleList {
  const samples = shippedSamples(from);
  const why = samples.length === 0 ? noSamplesReason(root, agents, start) : whyNotHere(root, agents, samples[0]);
  return { samples, canCreate: why === undefined, reason: why ?? null };
}

/** What a Studio without its samples says when it has no next step to give. */
export const NO_SAMPLES = "This Studio was installed without its samples.";
/** The next step in a folder that already has a project: the empty project's Add Studio to my code card (EmptyProject.tsx). */
const ADD_YOUR_AGENT = `Add your agent to ${MANIFEST} as shown under Add Studio to my code.`;
/**
 * When Studio shows the agent the command makes, in the Add Studio to my code card's words: Studio reloads on its own,
 * and restarting omega dev covers reloads turned off and a reload that came before the install was done.
 */
const SHOWS_WHEN = "Studio reloads on its own once the install finishes. While it installs, Studio may say a package is missing; " +
  "that clears when the install is done. If the agent still does not load after that, restart omega dev.";

/**
 * What `omega init` writes at fixed places in a project (packages/cli/src/init-command.ts; sandbox/Dockerfile for some
 * sandboxes only, and its framework bundle under .omega/framework/<agent id>/). It refuses to overwrite any of them.
 */
const INIT_WRITES = [
  "omega.agent.json", "omega.capabilities.json", "omega.workflow.json", "omega.blueprint.json", "omega.eval.json",
  "omega.simulation.json", ".omega/first-run.json", ".omega/first-run-evidence.json", ".omega/framework", "quickstart.ts",
  "tools.ts", "skills.ts", "scripts/check-scaffold.ts", "sandbox/Dockerfile", "AGENTS.md", "README.md", "package.json",
  "tsconfig.json", ".env.example", ".gitignore"
] as const;

/** How this Studio's process was started, as far as the command that makes a first agent depends on it. */
export interface StudioStart {
  /** The script Node ran: `process.argv[1]`, which omega's launchers point at omega's own entry. */
  readonly entry: string | undefined;
  readonly platform: NodeJS.Platform;
}

/** This process's start, read again on each call. */
export const currentStudioStart = (): StudioStart => ({ entry: process.argv[1], platform: process.platform });

/**
 * The command that makes a first agent in the folder at `root` with the omega that started this Studio and installs
 * what that agent imports, or undefined when omega did not start it. An installed CLI (npm or install.sh; its entry is
 * the bundle's omega.mjs) is the `omega` command, and the project it writes installs with npm; a repository checkout's
 * built CLI (packages/cli/dist/index.js) runs as `node <that file>`, as the installation guide's omega() does, and its
 * project installs with pnpm. The command first changes to the folder, named whole, so it works from any terminal (on
 * Windows with `cd /d`, which changes the drive too: a plain cd to another drive would leave init in the wrong folder).
 */
export function firstAgentCommand(root: string, start: StudioStart = currentStudioStart()): string | undefined {
  const { entry, platform } = start;
  if (entry === undefined || entry === "") return undefined;
  const parts = entry.split(/[\\/]/);
  const omega = parts.at(-1) === "omega.mjs" ? { run: "omega", install: "npm install" }
    : parts.slice(-4).join("/") === "packages/cli/dist/index.js" ? { run: `node ${shellWord(entry, platform)}`, install: "pnpm install" }
    : undefined;
  if (omega === undefined) return undefined;
  const command = `${platform === "win32" ? "cd /d" : "cd"} ${shellWord(root, platform)} && ${omega.run} init . && ${omega.install}`;
  // The reason marks the command with backticks, so a command holding one is not offered.
  return command.includes("`") ? undefined : command;
}

/** `word` as one shell word: as it is when nothing in it needs quoting, else in single quotes (double on Windows). */
function shellWord(word: string, platform: NodeJS.Platform): string {
  const plain = platform === "win32" ? /^[\w@+:,.\\/-]+$/ : /^[\w@+:,./-]+$/;
  if (plain.test(word)) return word;
  return platform === "win32" ? `"${word}"` : `'${word.replace(/'/g, "'\\''")}'`;
}

/** Up to three files by name, then how many more: "README.md, package.json, tsconfig.json and 2 other files". */
function fileList(files: readonly string[]): string {
  const named = files.slice(0, 3);
  const more = files.length - named.length;
  if (more > 0) return `${named.join(", ")} and ${more === 1 ? "1 other file" : `${more} other files`}`;
  return named.length === 1 ? named.join("") : `${named.slice(0, -1).join(", ")} and ${named.at(-1) ?? ""}`;
}

/**
 * The next step a Studio without samples gives for the folder at `root`, first words first: the command and when the
 * agent shows, or, in a folder that already has a project, the card to use instead and what was found. With no command
 * to give (omega did not start this Studio), only that there are no samples.
 */
function noSamplesReason(root: string, agents: number, start: StudioStart): string {
  if (existsSync(path.join(root, MANIFEST))) return `Add your agent to the ${MANIFEST} in this folder, as shown under Add Studio to my code.`;
  if (agents > 0) return `${ADD_YOUR_AGENT} This project already has agents.`;
  const found = INIT_WRITES.filter((file) => existsSync(path.join(root, file)));
  if (found.length > 0) return `${ADD_YOUR_AGENT} This folder already has ${fileList(found)}, which omega init would replace.`;
  const command = firstAgentCommand(root, start);
  if (command === undefined) return NO_SAMPLES;
  // The terminal running omega dev reads keys (o opens Studio, q stops it), so a command pasted there never runs.
  const where = start.platform === "win32" ? "in a new Command Prompt window" : "in another terminal";
  return `Run this ${where} and leave omega dev running: \`${command}\` ${SHOWS_WHEN}`;
}

/**
 * The core this Studio runs on: its package folder, found as Node finds it from `from` (a directory; this module's by
 * default), else the bundle's `omega-core` beside it or one folder up.
 */
export function omegaCoreFolder(from = path.dirname(fileURLToPath(import.meta.url))): string {
  return findOmegaCore(from).folder;
}

/** The core folder for {@link omegaCoreFolder}, and whether it is the bundle's (found by CORE_LAYOUTS, not node_modules). */
function findOmegaCore(from: string): { readonly folder: string; readonly bundled: boolean } {
  // Resolve the bundle's own core library first so a copy higher in the directory tree never wins.
  // In the workspace these layouts (src/start-sample/omega-core, src/omega-core) never exist.
  for (const layout of CORE_LAYOUTS) {
    const candidate = path.resolve(from, layout);
    if (existsSync(path.join(candidate, "package.json"))) return { folder: realpathSync(candidate), bundled: true };
  }
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "@omega", "core");
    if (existsSync(path.join(candidate, "package.json"))) return { folder: realpathSync(candidate), bundled: false };
    if (path.dirname(dir) === dir) break;
  }
  throw new Error("Studio could not find the Omega core it runs on, so a sample would not load.");
}

const CORE_UNUSABLE = "The Omega core this Studio runs on has no usable package name, so a sample would not load.";
const coreManifest = (folder: string): Readonly<Record<string, unknown>> =>
  JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as Readonly<Record<string, unknown>>;

/** The package name a created sample imports the core at `folder` by: that folder's own package.json `name`. */
export function omegaCoreName(folder: string): string {
  const { name } = coreManifest(folder);
  if (typeof name !== "string" || !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(CORE_UNUSABLE);
  return name;
}

/** The file a package import of the core at `folder` loads: its package.json root export (a string, or its `import`). */
function omegaCoreEntryFile(folder: string): string {
  const { exports } = coreManifest(folder);
  const root: unknown = exports !== null && typeof exports === "object" && "." in exports ? (exports as Record<string, unknown>)["."] : exports;
  const target: unknown = root !== null && typeof root === "object" ? (root as Record<string, unknown>)["import"] : root;
  if (typeof target !== "string" || !target.startsWith("./")) {
    throw new Error("The Omega core this Studio runs on names no module to import, so a sample would not load.");
  }
  const file = path.resolve(folder, target);
  if (!existsSync(file)) throw new Error("The Omega core this Studio runs on is missing its module, so a sample would not load.");
  return realpathSync(file);
}

/**
 * Writes, at `slot`, the package a created sample imports the bundle's core by: a folder (not a symlink) with a
 * package.json under the core's name and version and one module re-exporting the core's own module by its file URL.
 */
function writeBundledCoreLink(core: string, name: string, moduleUrl: string, slot: string): void {
  const { version } = coreManifest(core);
  mkdirSync(slot, { recursive: true });
  writeFileSync(path.join(slot, "package.json"), `${JSON.stringify({
    name, ...(typeof version === "string" ? { version } : {}), private: true, type: "module", exports: { ".": { import: "./index.mjs" } }
  }, null, 2)}\n`, { flag: "wx" });
  writeFileSync(path.join(slot, "index.mjs"),
    `// The Omega core this sample runs on: the one installed with Studio.\nexport * from ${JSON.stringify(moduleUrl)};\n`,
    { flag: "wx" });
}

/** Creates sample `id` in the project at `root` (with `agents` agents); throws a 404 or a 409 before writing anything. */
export function createStudioSample(root: string, id: string, agents: number, from: string | URL = import.meta.url): StudioSampleCreated {
  const sample = shippedSamples(from).find((item) => item.id === id);
  if (sample === undefined) throw new StudioProtocolError("not_found", `Studio ships no sample ${JSON.stringify(id)}.`, 404, { sample: id });
  const why = whyNotHere(root, agents, sample);
  if (why !== undefined) throw new StudioProtocolError("sample_not_here", why, 409, { sample: id });
  const samplesDir = samplesDirFor(from);
  const source = path.join(samplesDir, sample.id);
  const target = path.join(root, sample.folder);
  const manifest = manifestOf(sample.id, samplesDir);
  const entries: Array<Record<string, unknown>> = (manifest.entries ?? []).map((entry) => ({
    ...entry, ...(typeof entry.module === "string" ? { module: `./${sample.folder}/${entry.module.replace(/^\.\//, "")}` } : {})
  }));
  const { $schema: _schema, ...rest } = manifest;
  const written = `${JSON.stringify({ ...rest, name: path.basename(root), entries }, null, 2)}\n`;
  // Everything the link needs is read before the first write, so a core Studio cannot use leaves the project untouched.
  const core = findOmegaCore(path.dirname(fileURLToPath(from)));
  const coreName = omegaCoreName(core.folder);
  const coreModule = core.bundled ? pathToFileURL(omegaCoreEntryFile(core.folder)).href : undefined;
  const link = path.join(target, "node_modules", ...coreName.split("/"));
  const parent = path.dirname(target);
  const madeParent = !existsSync(parent);
  try {
    mkdirSync(parent, { recursive: true });
    cpSync(source, target, {
      recursive: true, errorOnExist: true, force: false,
      filter: (file) => !/(^|[\\/])(\.omega|node_modules)([\\/]|$)/.test(path.relative(source, file))
    });
    if (coreModule !== undefined) writeBundledCoreLink(core.folder, coreName, coreModule, link);
    else {
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(core.folder, link, process.platform === "win32" ? "junction" : "dir");
    }
    writeFileSync(path.join(root, MANIFEST), written, { flag: "wx" });
  } catch (error) {
    rmSync(madeParent ? parent : target, { recursive: true, force: true });
    throw error;
  }
  return { sample: sample.id, folder: sample.folder, manifest: MANIFEST, entries: entries.map((entry) => String(entry.id)) };
}
