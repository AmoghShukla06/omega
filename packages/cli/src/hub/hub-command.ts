/**
 * `omega hub`: find, copy, run, scaffold and check Omega Hub entries (hub/<id>/omega.hub.json).
 * Keyless by default; `--live <vendor:model>` uses keys from your environment and prints their names
 * only. Exit codes: 0 ok, 1 a check or a run failed, 2 a usage error or missing keys, 3 no such entry.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { buildCatalog } from "@omega/hub";
import { capabilityPacksCommand } from "../capability-packs-command.js";
import { regExpTest } from "../own-fields.js";
import { mcpCommand } from "../mcp-command.js";
import { pluginCommand } from "../plugin-command.js";
import { addCommand, type HubAddDelegates } from "./hub-add.js";
import { checkCommand } from "./hub-check.js";
import { listCommand, loadCatalog, searchCommand, showCommand } from "./hub-list.js";
import { newCommand } from "./hub-new.js";
import { runCommand, runEntry } from "./hub-run.js";
import { readManifest } from "@omega/hub";
import { checkoutRequired, findBundledHubResolve, findCheckout, type HubCheckout } from "./hub-runner.js";
import { checkoutCommit, parseGithubFrom, resolveSource, type HubSource } from "./hub-source.js";
import { registryCommand, usesRegistry } from "./hub-registry-command.js";
import { checkLocalCopy } from "./registry/blocklist.js";
import { DEFAULT_REGISTRY } from "./registry/config.js";

export interface HubCommandIo {
  readonly stdout?: (text: string) => void;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly isTty?: boolean;
  readonly confirm?: (question: string) => Promise<boolean>;
  readonly fetch?: typeof fetch;
  readonly now?: () => string;
  readonly today?: string;
  readonly repoRoot?: string;
  readonly delegates?: Partial<HubAddDelegates>;
  readonly spawn?: (args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<number>;
  /** `login --token-stdin` reads the token here (default: process.stdin). */
  readonly readStdin?: () => Promise<string>;
  /** `publish` runs these local rules before uploading (default: `omega hub check` on the folder). */
  readonly publishCheck?: (dir: string, id: string) => Promise<number>;
  /** `publish --wait` polls every `pollMs` milliseconds (default 5000), sleeping with `sleep`. */
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export function hubUsage(): string {
  return [
    "omega hub — apps, agents, teams, skills, plugins, MCP servers and workflows you can copy and run",
    "",
    "Checkout and GitHub sources (work offline on a checkout or OMEGA_HUB_DIR, or with --from github:<owner>/<repo>@<ref>):",
    "  omega hub list [--kind k] [--tag t] [--keyless] [--from src] [--local] [--json]   list id, kind, title and keyless mode",
    "  omega hub search <words> [--from src] [--local] [--json]               match id, title, tagline, tags and author",
    "  omega hub show <id> [--from src] [--local] [--json]                    files, packages, requirements, key names, commands",
    "  omega hub add <id> [--dir path] [--from src] [--install] [--yes] [--force]   copy files and record them in .omega/hub.lock.json",
    "  omega hub run <id> [--from src] [--live vendor:model] [--any-model] [--env-file path] [--yes] [-- args]   run keyless or live",
    "  omega hub new <id> [--kind k] [--from id] [--author handle] [--dir path]   scaffold an entry, or remix one",
    "  omega hub check [ids...] [--all] [--record] [--jobs n] [--base ref --pr-author h --pr-labels a,b] [--live model --stamp] [--json]",
    "                                                                         the rules CI runs: R1-R15, and P1-P5 with --base",
    "  omega hub index --out file [--commit sha]                              write the catalog (omega-hub-catalog/v1)",
    "",
    "Hosted Hub registry (optional; name an approved entry as hub:<publisher>/<name>[@<version>], or use --local / --from src):",
    "  omega hub list|search ... [--registry url] [--local]                   query a Hub registry; --local or --from stays offline",
    "  show and add also accept <publisher>/<name>[@<version>]; a local id still reads the checkout.",
    "  omega hub show|add|run hub:<publisher>/<name>[@<version>]              add and run verify the bundle's SHA-256 and digest first",
    "  omega hub outdated [--fix]                                             newer, yanked, removed and moved entries in your lock; --fix rewrites moved references",
    "  omega hub new <id> --from hub:<publisher>/<name>[@<version>] [--dir path]   remix an approved version; then omega hub publish <id>",
    "  omega hub login [--registry url] [--token-stdin | --token-file f]     store a Hub token (mode 0600); never printed",
    "  omega hub logout                                                       forget the stored token",
    "  omega hub publish [folder] [--notes text] [--wait] [--token-file f]    local checks, pack, upload for review; prints the status page",
    "  omega hub status [submission-id] [--json]                              your submissions, findings, reviewer notes, decision",
    "  Versions are plain MAJOR.MINOR.PATCH with no leading zeros. add and run refuse anything on the Hub blocklist,",
    "  including copies already on disk (run checks the cached list and makes no request); --allow-removed runs a",
    "  removed entry anyway, except one removed for a security issue.",
    "  --local keeps list, search, show, add and run on the checkout. Tokens: --token-file, OMEGA_HUB_TOKEN,",
    `  OMEGA_HUB_TOKEN_FILE or omega hub login. Registry: --registry, OMEGA_HUB_REGISTRY, login, then ${DEFAULT_REGISTRY}.`,
    "  A token goes only to that registry (a login's only to its own); outdated asks one named only in the lock",
    "  without your token.",
    "",
    "Kinds: app, agent, team, skill, plugin, mcp, workflow. Sources (--from): the checkout this CLI runs",
    "from (OMEGA_HUB_DIR names another folder of entries), or github:<owner>/<repo>@<sha-or-tag>.",
    "",
    "Keys: --live readiness checks print variable names and set/missing status.",
    "A keyless run removes OMEGA_LIVE_MODEL and blocks the network past loopback.",
    "",
    "Exit codes: 0 ok, 1 a check or run failed, 2 usage or missing keys, 3 no such entry.",
    "run relays the entry's own exit code (any non-zero becomes 1): an entry whose own check fails must exit non-zero.",
    ""
  ].join("\n");
}

import { VALUE_FLAGS } from "./hub-value-flags.js"; // data only, so cli-main can read it without loading this module
export { VALUE_FLAGS };
const BOOLEAN_FLAGS = new Set(["--json", "--keyless", "--install", "--yes", "--force", "--any-model", "--all", "--record", "--stamp", "--local", "--wait", "--token-stdin", "--allow-removed", "--fix"]);

interface ParsedArgs {
  readonly positional: string[];
  readonly values: Map<string, string>;
  readonly flags: Set<string>;
  readonly passthrough: string[];
  readonly error?: string;
}

export function parseHubArgs(args: readonly string[], allowed: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const dash = args.indexOf("--");
  const own = dash < 0 ? args : args.slice(0, dash);
  const passthrough = dash < 0 ? [] : args.slice(dash + 1);
  for (let index = 0; index < own.length; index += 1) {
    const raw = own[index] ?? "";
    if (!raw.startsWith("--")) {
      positional.push(raw);
      continue;
    }
    const [name, inline] = raw.includes("=") ? [raw.slice(0, raw.indexOf("=")), raw.slice(raw.indexOf("=") + 1)] : [raw, undefined];
    if (!allowed.includes(name)) return { positional, values, flags, passthrough, error: `unknown flag ${maskEchoedSpan(name)}; this command takes ${allowed.join(", ") || "no flags"}` };
    if (VALUE_FLAGS.has(name)) {
      const value = inline ?? own[index + 1];
      if (value === undefined) return { positional, values, flags, passthrough, error: `${maskEchoedSpan(name)} needs a value` };
      values.set(name, value);
      if (inline === undefined) index += 1;
    } else if (BOOLEAN_FLAGS.has(name)) flags.add(name);
  }
  return { positional, values, flags, passthrough };
}

/** The next step after add with no checkout: running entry code needs the checkout's runner. */
const noCheckoutRun = (id: string) => `running it needs an Omega checkout (git clone https://github.com/future-agi/omega, then pnpm install and pnpm build there); its CLI runs it with node packages/cli/dist/index.js hub run ${id}`;

/** `publisher/name[@version]` written without `hub:`: never a local id (ids have no slash). */
const BARE_REF = /^[a-z][a-z0-9-]{1,38}\/[a-z][a-z0-9-]{2,39}(?:@[^\s/]+)?$/;

async function promptYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(?:es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

export async function hubCommand(args: readonly string[], io: HubCommandIo = {}): Promise<number> {
  const out = io.stdout ?? ((text: string) => void process.stdout.write(text));
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
    out(hubUsage());
    return 0;
  }
  // Inspect the positional target, never a flag value such as --dir publisher/name. Local IDs
  // retain their checkout meaning; only a qualified registry name can omit the hub: prefix.
  const targetArgs = ["show", "add", "run"].includes(sub) ? parseHubArgs(rest, [...VALUE_FLAGS, ...BOOLEAN_FLAGS]) : undefined;
  const target = targetArgs?.positional[0];
  const bare = target && BARE_REF.test(target) && !existsSync(path.resolve(cwd, target)) ? target : undefined;
  const registryAlias = bare !== undefined && (sub === "show" || sub === "add") && !targetArgs?.flags.has("--local") && !targetArgs?.values.has("--from");
  if (usesRegistry(sub, rest) || registryAlias) {
    const parseRegistry = (allowed: string[]) => {
      const parsed = parseHubArgs(rest, allowed);
      if (registryAlias) parsed.positional[0] = `hub:${bare}`;
      if (parsed.error) out(`omega hub ${sub}: ${parsed.error}\n`);
      return parsed;
    };
    return registryCommand(sub, parseRegistry, { ...io, confirm: io.confirm ?? promptYesNo });
  }
  if (bare !== undefined) {
    out(`omega hub ${maskEchoedSpan(sub)} ${maskEchoedSpan(bare)}: a Hub registry entry is written with hub: in front. Run omega hub ${maskEchoedSpan(sub)} hub:${maskEchoedSpan(bare)}.\n`);
    return 2;
  }
  const found = findCheckout(env, io.repoRoot);
  // list, search, show and add read a github: source with nothing but this CLI; the rest run or write
  // into the checkout and need one.
  // Read --from straight from the arguments, so a flag the subcommand rejects (reported by its own parse) cannot hide it.
  const own = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  const fromAt = own.findIndex((arg) => arg === "--from" || arg.startsWith("--from="));
  const fromArg = fromAt < 0 ? undefined : own[fromAt] === "--from" ? own[fromAt + 1] : own[fromAt]?.slice("--from=".length);
  const fromValue = ["list", "search", "show", "add", "run"].includes(sub) ? fromArg : undefined;
  const readsGithub = fromValue !== undefined && parseGithubFrom(fromValue) !== null;
  if ("error" in found && !readsGithub) {
    out(checkoutRequired(sub, found.error));
    return 2;
  }
  const checkout: HubCheckout | null = "error" in found ? null : found;
  const runner = (): HubCheckout => {
    if (checkout === null) throw new Error("this form requires an Omega checkout");
    return checkout;
  };
  const parse = (allowed: string[]) => {
    const parsed = parseHubArgs(rest, allowed);
    if (parsed.error) out(`omega hub ${sub}: ${parsed.error}\n`);
    return parsed;
  };
  let sourceToCleanup: HubSource | undefined;
  const source = async (parsed: ParsedArgs) => {
    const resolved = await resolveSource(parsed.values.get("--from"), checkout, io.fetch ?? fetch);
    sourceToCleanup = resolved;
    return resolved;
  };
  try {
    if (sub === "list") {
      const parsed = parse(["--kind", "--tag", "--keyless", "--from", "--json", "--local"]);
      if (parsed.error) return 2;
      const filters = { ...(parsed.values.has("--kind") ? { kind: parsed.values.get("--kind") as string } : {}), ...(parsed.values.has("--tag") ? { tag: parsed.values.get("--tag") as string } : {}), keyless: parsed.flags.has("--keyless") };
      out(listCommand(loadCatalog(await source(parsed)), filters, parsed.flags.has("--json")));
      return 0;
    }
    if (sub === "search") {
      const parsed = parse(["--from", "--json", "--local"]);
      if (parsed.error) return 2;
      if (parsed.positional.length === 0) {
        out("Usage: omega hub search <words>\n");
        return 2;
      }
      out(searchCommand(loadCatalog(await source(parsed)), parsed.positional.join(" "), parsed.flags.has("--json")));
      return 0;
    }
    if (sub === "show") {
      const parsed = parse(["--from", "--json", "--local"]);
      if (parsed.error) return 2;
      const id = parsed.positional[0];
      if (id === undefined) {
        out("Usage: omega hub show <id>\n");
        return 2;
      }
      const from = await source(parsed);
      const shown = showCommand(loadCatalog(from), from, id, parsed.flags.has("--json"), checkout !== null);
      out(shown.text);
      return shown.code;
    }
    if (sub === "add") {
      const parsed = parse(["--dir", "--from", "--install", "--yes", "--force", "--local", "--allow-removed"]);
      if (parsed.error) return 2;
      const id = parsed.positional[0];
      if (id === undefined) {
        out("Usage: omega hub add <id> [--dir path]\n");
        return 2;
      }
      const from = await source(parsed);
      const entry = loadCatalog(from).entries.find((item) => item.id === id);
      if (!entry) {
        out(`No hub entry "${maskEchoedSpan(id)}" in ${maskEchoedSpan(from.label)}. See omega hub list.\n`);
        return 3;
      }
      const blocked = checkLocalCopy({ dir: path.join(from.root, entry.path), label: `${entry.id} from ${from.label}`, manifest: null, repoRoot: from.root, digest: entry.digest }, env, { allowRemoved: parsed.flags.has("--allow-removed"), action: "Nothing was copied.", going: "copying it" });
      if (blocked.text) out(blocked.text);
      if (!blocked.proceed) return 1;
      const delegates: HubAddDelegates = {
        plugins: io.delegates?.plugins ?? ((pluginArgs) => pluginCommand(pluginArgs, { cwd, env })),
        capabilityPacks: io.delegates?.capabilityPacks ?? ((packArgs) => capabilityPacksCommand(packArgs)),
        mcp: io.delegates?.mcp ?? ((mcpArgs) => mcpCommand(mcpArgs, { cwd, env }))
      };
      const dir = parsed.values.get("--dir");
      return await addCommand(entry, from, checkout, { ...(dir !== undefined ? { dir } : {}), ...(checkout === null ? { runHint: noCheckoutRun(entry.id) } : {}), install: parsed.flags.has("--install"), yes: parsed.flags.has("--yes"), force: parsed.flags.has("--force") }, { cwd, out, now: io.now ?? (() => new Date().toISOString()), delegates });
    }
    if (sub === "run") {
      const parsed = parse(["--from", "--live", "--any-model", "--env-file", "--yes", "--local", "--allow-removed"]);
      if (parsed.error) return 2;
      const id = parsed.positional[0];
      if (id === undefined) {
        out("Usage: omega hub run <id> [--from src] [--live vendor:model]\n");
        return 2;
      }
      const live = parsed.values.get("--live");
      const envFile = parsed.values.get("--env-file");
      const runOpts = {
        ...(live !== undefined ? { live } : {}),
        ...(envFile !== undefined ? { envFile } : {}),
        anyModel: parsed.flags.has("--any-model"),
        yes: parsed.flags.has("--yes"),
        allowRemoved: parsed.flags.has("--allow-removed"),
        args: parsed.passthrough
      };
      const runIo = {
        cwd, env, out, isTty: io.isTty ?? Boolean(process.stdin.isTTY), confirm: io.confirm ?? promptYesNo, ...(io.spawn ? { spawn: io.spawn } : {})
      };
      const fromOpt = parsed.values.get("--from");
      if (fromOpt === undefined || fromOpt === "checkout" || parsed.flags.has("--local")) {
        return await runCommand(id, runner(), runOpts, runIo);
      }
      const from = await source(parsed);
      const entry = loadCatalog(from).entries.find((item) => item.id === id);
      if (!entry) {
        out(`No hub entry "${maskEchoedSpan(id)}" in ${maskEchoedSpan(from.label)}. See omega hub list.\n`);
        return 3;
      }
      const entryDir = path.join(from.root, entry.path);
      const { manifest } = readManifest(entryDir);
      const blocked = checkLocalCopy({ dir: entryDir, label: `${entry.id} from ${from.label}`, manifest, repoRoot: from.root, digest: entry.digest }, env, { allowRemoved: parsed.flags.has("--allow-removed") });
      if (blocked.text) out(blocked.text);
      if (!blocked.proceed) return 1;
      const sourcePreload = path.join(from.root, "scripts", "hub", "preload.mjs");
      const sourceLivePreload = path.join(from.root, "scripts", "hub", "live-preload.mjs");
      const preload = checkout?.preload ?? (existsSync(sourcePreload) ? sourcePreload : undefined);
      const livePreload = checkout?.livePreload ?? (existsSync(sourceLivePreload) ? sourceLivePreload : undefined);
      if (preload === undefined || livePreload === undefined) {
        out(`omega hub run: the runner preloads scripts/hub/preload.mjs and scripts/hub/live-preload.mjs were not found in ${maskEchoedSpan(from.label)}.\n`);
        return 2;
      }
      const runtimeResolve = checkout?.runtimeResolve ?? findBundledHubResolve();
      const effectiveCheckout: HubCheckout = {
        repoRoot: from.root,
        hubDir: path.join(from.root, from.hubDir),
        preload,
        livePreload,
        ...(checkout?.tsx !== undefined ? { tsx: checkout.tsx } : {}),
        ...(runtimeResolve !== undefined ? { runtimeResolve } : {})
      };
      const githubSource = parseGithubFrom(fromOpt);
      const isTrustedOfficialRef =
        githubSource !== null &&
        githubSource.owner.toLowerCase() === "future-agi" &&
        githubSource.repo.toLowerCase() === "omega" &&
        (githubSource.ref === "main" || regExpTest(/^v\d+\.\d+\.\d+$/, githubSource.ref));
      const question =
        isTrustedOfficialRef && manifest?.author?.kind === "maintainer"
          ? undefined
          : `This runs code from ${entry.id} (${from.label}, by @${manifest?.author?.github}) on your machine. Continue?`;
      return await runEntry({ dir: entryDir, label: `${entry.id} (${from.label})` }, effectiveCheckout, runOpts, runIo, question);
    }
    if (sub === "new") {
      const parsed = parse(["--kind", "--from", "--author", "--dir"]);
      if (parsed.error) return 2;
      const id = parsed.positional[0];
      if (id === undefined) {
        out("Usage: omega hub new <id> [--kind k]\n");
        return 2;
      }
      const kind = parsed.values.get("--kind");
      const remix = parsed.values.get("--from");
      const author = parsed.values.get("--author");
      return newCommand(id, { ...(kind !== undefined ? { kind } : {}), ...(remix !== undefined ? { from: remix } : {}), ...(author !== undefined ? { author } : {}), dir: path.resolve(cwd, parsed.values.get("--dir") ?? runner().hubDir), sourceHubDir: runner().hubDir, ...(io.today ? { today: io.today } : {}) }, out);
    }
    if (sub === "check") {
      const parsed = parse(["--all", "--record", "--jobs", "--base", "--pr-author", "--pr-labels", "--live", "--stamp", "--json"]);
      if (parsed.error) return 2;
      const jobs = Number(parsed.values.get("--jobs") ?? 1);
      if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) {
        out("--jobs takes a whole number from 1 to 16.\n");
        return 2;
      }
      const base = parsed.values.get("--base");
      const prAuthor = parsed.values.get("--pr-author");
      const live = parsed.values.get("--live");
      return await checkCommand(runner(), {
        ids: parsed.positional, all: parsed.flags.has("--all"), record: parsed.flags.has("--record"), jobs, json: parsed.flags.has("--json"), stamp: parsed.flags.has("--stamp"),
        prLabels: (parsed.values.get("--pr-labels") ?? "").split(",").map((label) => label.trim()).filter(Boolean),
        ...(base ? { base } : {}), ...(prAuthor ? { prAuthor } : {}), ...(live ? { live } : {}), ...(io.today ? { today: io.today } : {})
      }, { out, env });
    }
    if (sub === "index") {
      const parsed = parse(["--out", "--commit"]);
      if (parsed.error) return 2;
      const file = parsed.values.get("--out");
      if (file === undefined) {
        out("Usage: omega hub index --out <file> [--commit sha]\n");
        return 2;
      }
      const root = path.dirname(runner().hubDir);
      const catalog = buildCatalog(root, { commit: parsed.values.get("--commit") ?? checkoutCommit(root), hubDir: path.basename(runner().hubDir) });
      const target = path.resolve(cwd, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(catalog, null, 2)}\n`);
      out(`Wrote the catalog of ${catalog.entries.length} entries at ${cutShaped(catalog.commit, 12, HEX_SHAPE)} to ${file}.\n`);
      return 0;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    out(`omega hub ${maskEchoedSpan(sub)}: ${maskCaughtErrorText(error, message)}\n`);
    return message.startsWith("--from takes") ? 2 : 1;
  } finally {
    sourceToCleanup?.cleanup();
  }
  out(`Unknown subcommand '${maskEchoedValue(sub)}'.\n\n${hubUsage()}`);
  return 2;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan, maskEchoedValue } from "../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, HEX_SHAPE } from "../display-cut.js";
