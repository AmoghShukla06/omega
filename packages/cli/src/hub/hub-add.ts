/**
 * `omega hub add <id>`: copy an entry's files into your project and record them in
 * `.omega/hub.lock.json`. It never runs entry code. With `--install`, plugin, skill and MCP entries go
 * through the existing `omega plugins`, `omega capability-packs` and `omega mcp` commands, gates
 * included: a plugin installs switched off, a skill pack is inspected and planned (installing it stays
 * a separate, reviewed step), and an MCP server is registered.
 *
 * `checkout` is null for an installed CLI copying a verified registry version (registry/install.ts).
 * The copy and the lock need nothing from a checkout: the rules run without the docs' prose word list
 * (the registry's checks applied it before approval), and only registering an MCP server, whose
 * command line starts the checkout's runner, is refused.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LOCK_SCHEMA, filesRootOf, validateEntry, readProseRules, walk, type HubCatalogEntry } from "@omega/hub";
import { runnerArgv, type HubCheckout } from "./hub-runner.js";
import type { HubSource } from "./hub-source.js";

export interface HubAddDelegates {
  readonly plugins: (args: string[]) => Promise<number>;
  readonly capabilityPacks: (args: string[]) => Promise<number>;
  readonly mcp: (args: string[]) => Promise<number>;
}

export interface HubAddOptions {
  readonly dir?: string;
  readonly install: boolean;
  readonly yes: boolean;
  readonly force: boolean;
  /** Extra lock fields (the registry, version, bundle hash and tier of a `hub:` reference). */
  readonly lockFields?: Readonly<Record<string, unknown>>;
  /** What to run next, when it is not `omega hub run <id>` (a registry reference). */
  readonly runHint?: string;
}

/** The `@omega/*` package a specifier belongs to (`@omega/core/testing` -> `@omega/core`). */
const packageOf = (specifier: string) => specifier.split("/").slice(0, 2).join("/");

/** Packages the target cannot resolve: no `node_modules/<name>` in the target or above it. */
export function unresolvedPackages(target: string, imports: readonly string[]): string[] {
  const missing: string[] = [];
  for (const name of [...new Set(imports.map(packageOf))]) {
    let dir = path.resolve(target);
    let found = false;
    for (;;) {
      if (existsSync(path.join(dir, "node_modules", name, "package.json"))) {
        found = true;
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!found) missing.push(name);
  }
  return missing;
}

/** Read the lock, or a new one. */
function readLock(lockPath: string): { schema: string; entries: Record<string, unknown> } {
  if (!existsSync(lockPath)) return { schema: LOCK_SCHEMA, entries: {} };
  const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
  return { schema: LOCK_SCHEMA, entries: typeof parsed?.entries === "object" && parsed.entries !== null ? parsed.entries : {} };
}

/** Make an argv's file arguments absolute when they name a file in `dir` (for `omega mcp add`). */
export function absoluteArgs(command: readonly string[], dir: string): string[] {
  return command.map((arg, index) => (index > 0 && !arg.startsWith("-") && existsSync(path.join(dir, arg)) ? path.join(dir, arg) : arg));
}

export async function addCommand(
  entry: HubCatalogEntry,
  source: HubSource,
  checkout: HubCheckout | null,
  options: HubAddOptions,
  io: { cwd: string; out: (text: string) => void; now: () => string; delegates: HubAddDelegates }
): Promise<number> {
  const { out } = io;
  const entryDir = path.join(source.root, entry.path);
  const check = validateEntry(source.root, entryDir, { words: checkout ? readProseRules(checkout.repoRoot) : [], ids: new Set([entry.id]) });
  const blocking = check.findings.filter((item) => item.rule !== "R10");
  if (blocking.length > 0) {
    out(`Nothing was copied: ${entry.id} does not pass the hub rules from ${source.label}:\n`);
    for (const item of blocking) out(`  ${printableName(`${item.rule} ${item.file}: ${item.message}`)}\n`);
    return 1;
  }
  const target = path.resolve(io.cwd, options.dir ?? entry.id);
  if (existsSync(target) && readdirSync(target).length > 0 && !options.force) {
    out(`Nothing was copied: ${path.relative(io.cwd, target) || "."} already exists and is not empty. Pass --force to overwrite it, or --dir to choose another folder.\n`);
    return 1;
  }
  const filesRoot = filesRootOf(source.root, entryDir, check.manifest);
  const castRel = check.manifest?.demo.cast ?? "demo.cast";
  const files = walk(filesRoot).files.filter((file) => filesRoot !== entryDir || file.rel !== castRel);
  for (const file of files) {
    const to = path.join(target, file.rel);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(file.abs, to);
  }
  const lockPath = path.join(io.cwd, ".omega", "hub.lock.json");
  const lock = readLock(lockPath);
  lock.entries[entry.id] = { source: source.label, commit: source.commit, digest: entry.digest, ...(options.lockFields ?? {}), dir: path.relative(io.cwd, target).split(path.sep).join("/") || ".", addedAt: io.now() };
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const shown = path.relative(io.cwd, target) || ".";
  out(`Copied ${files.length} file${files.length === 1 ? "" : "s"} of ${entry.id} to ${shown} (recorded in .omega/hub.lock.json).\n`);
  const missing = unresolvedPackages(target, entry.imports);
  if (missing.length > 0) {
    if (checkout) out(`It imports ${missing.join(", ")}. omega hub run ${entry.id} resolves these from your Omega checkout; plain node in ${shown} cannot resolve them until you link the workspace packages into this project.\n`);
    else out(`It imports ${missing.length === 1 ? "a package" : "packages"} this project cannot resolve yet (${missing.join(", ")}). The installation page names the published packages to use; or run it with omega hub run from an Omega checkout's CLI.\n`);
  }
  const runHint = options.runHint ?? `omega hub run ${entry.id}${shown === entry.id ? "" : ` (checks ./${entry.id} first, then the copy recorded at ./${shown} in .omega/hub.lock.json)`}`;
  if (!options.install) {
    out(`Next: ${runHint}\n`);
    return 0;
  }
  const install = entry.install;
  if (!install) {
    out(`--install: ${entry.id} has nothing to install (kind: ${entry.kind}).\nNext: ${runHint}\n`);
    return 0;
  }
  if (install.plugin) {
    const code = await io.delegates.plugins(["add", path.join(target, install.plugin), "--disabled", ...(options.yes ? ["--yes"] : [])]);
    if (code === 0) out("Installed switched off. Next: omega plugins inspect <id>, omega plugins verify <id>, then omega plugins enable <id>.\n");
    return code;
  }
  if (install.skillpack) {
    const pack = path.join(target, install.skillpack);
    const inspected = await io.delegates.capabilityPacks(["inspect", pack]);
    if (inspected !== 0) return inspected;
    const planned = await io.delegates.capabilityPacks(["plan", pack]);
    if (planned !== 0) return planned;
    out(`Planned, not installed. Installing a skill pack is a reviewed step: read the plan, then run omega capability-packs install ${path.relative(io.cwd, pack) || "."} with the --source-version, --expected-fingerprint and review flags it lists.\n`);
    return 0;
  }
  if (install.mcp) {
    if (!checkout) {
      out(`--install: registering the MCP server ${install.mcp.name} needs an Omega checkout (its command line starts the checkout's runner), and this CLI runs without one. The files are copied; nothing was registered.\n`);
      return 2;
    }
    // The server is started later by `omega chat`, from any project: point tsx and the workspace resolver at this checkout.
    const absolute = absoluteArgs(install.mcp.command, target);
    const code = await io.delegates.mcp(["add", install.mcp.name, absolute[0] ?? "node", "--", ...runnerArgv(absolute, checkout, "live")]);
    if (code === 0) out(`Registered the MCP server ${install.mcp.name}. Check it with omega mcp get ${install.mcp.name}.\n`);
    return code;
  }
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { printableName } from "../chat/terminal-text-sanitizer.js";
