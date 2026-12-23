import cp from "node:child_process";
import { createHash } from "node:crypto";
import dns from "node:dns";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { main, runMain } from "./cli-main.js";
import { commandReferenceSection } from "./cli-command-help.js";
import * as subcommandHelp from "./cli-subcommand-help.js";
import { readDispatch } from "./dispatch-inventory.js";
import { FAMILY_HELP_ALIASES } from "./help-family-filter.js";
import { PUBLIC_HELP_GROUPS } from "./help-public.js";

// Lead ruling 270 (Q2): `--help` never changes state. For a family alias the shared help layer did not know the alias, so
// `omega prompts version --name greet --template hi --help` reached prompt's handler and stored a prompt version in
// .omega/prompts.json, while `omega prompt version ... --help` printed help. Every family alias, with every subcommand
// the dispatch reads under it, is now answered by the help layer: the page its canonical family prints, nothing run,
// nothing written. Each form runs through runMain (the bin's entry) in a fresh scratch folder, behind a guard that
// refuses and records TCP and Unix-domain connects, DNS, fetch, child-process calls, listen and process.exit.
// Child-process functions a CommonJS module captured before beforeAll are outside this guard.

const { resolveSubcommandHelp, usagePaths } = subcommandHelp;
const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, "..", "dist", "index.js");
const realSpawnSync = cp.spawnSync;

/** stdout and stderr while `run` runs (runMain binds the stdout writer it finds, so it writes through this spy). The event loop turns once first: an in-process run settles on promises alone, so a row of them would keep the test worker from reading Vitest's task-update replies, which it gives up on after 60 s. */
async function capture(run: () => Promise<unknown>): Promise<{ out: string; err: string; threw: string }> {
  await new Promise<void>((resolve) => setImmediate(resolve)); let out = "";
  let err = "";
  let threw = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((out += chunk.toString()), true));
  const ewrite = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((err += chunk.toString()), true));
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([run(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("still running after 10 s")), 10_000)))]);
  } catch (error) {
    threw = error instanceof Error ? error.message.split("\n")[0]! : String(error);
  } finally {
    clearTimeout(timer);
    write.mockRestore();
    ewrite.mockRestore();
  }
  return { out, err, threw };
}

const complete = (await capture(() => main(["help", "--internal"]))).out;
const documented = usagePaths(complete);
const publicFamilies = new Set(PUBLIC_HELP_GROUPS.flatMap((group) => group.families).map((entry) => entry.family));

// Every family alias main()'s dispatch answers to, read out of the dispatch (dispatch-inventory.ts): in a top-level
// branch, a name with no usage line of its own beside the documented one. Each is paired with every subcommand the
// dispatch reads under that branch.
const reading = readDispatch();
const undocumentedFamilies: string[] = [];
const familyAliases = new Map<string, { readonly family: string; readonly isPublic: boolean }>();
for (const command of reading.commands) {
  if (command.parents.length !== 0) continue;
  const named = command.names.filter((name) => documented.has(name));
  if (named.length === 0) {
    undocumentedFamilies.push(command.names.join("|"));
    continue;
  }
  const family = command.names.find((name) => publicFamilies.has(name)) ?? named[0]!;
  for (const name of command.names) if (name !== family && !documented.has(name)) familyAliases.set(name, { family, isPublic: publicFamilies.has(family) });
}
function subcommandsOf(family: string): string[] {
  const names = reading.commands.filter((command) => command.parents.length === 1 && command.parents[0]!.includes(family)).flatMap((command) => command.names);
  return [...new Set(names)];
}

/** The words of a usage line after its command path: [optional] groups dropped, <placeholders> filled, an a|b run takes a. */
function requiredWords(rest: string): string[] {
  const words: string[] = [];
  let depth = 0;
  for (const raw of rest.split(/\s{2,}/u)[0]!.match(/"[^"]*"|\S+/gu) ?? []) {
    const opens = (raw.match(/\[/gu) ?? []).length;
    const was = depth;
    depth += opens - (raw.match(/\]/gu) ?? []).length;
    if (was > 0 || opens > 0) continue;
    if (raw === "|" || raw === "..." || raw.startsWith("(")) break;
    const word = raw.startsWith('"') ? raw.slice(1, -1) : raw.replace(/[<>]/gu, "").split("|")[0]!.replace(/\.\.\.$/u, "");
    if (word !== "") words.push(word);
  }
  return words;
}
/** The words the canonical subcommand's usage line requires, so `--help` ends a plausible invocation. */
function usageArgs(family: string, subcommand: string): string[] {
  const entry = reading.commands.find((command) => command.parents.length === 1 && command.parents[0]!.includes(family) && command.names.includes(subcommand));
  const canonical = entry?.names.find((name) => documented.has(`${family} ${name}`)) ?? subcommand;
  const line = commandReferenceSection(complete, `${family} ${canonical}`)?.split("\n")[0] ?? "";
  const rest = new RegExp(`^\\s*omega ${family} \\S*${canonical}\\S*(.*)$`, "u").exec(line)?.[1] ?? "";
  return requiredWords(rest);
}

interface Form {
  readonly alias: string;
  readonly family: string;
  readonly subcommand: string;
  readonly isPublic: boolean;
  /** The family's own handler answers `--help` on its subcommands (release): the help layer leaves them to it. */
  readonly ownHelp: boolean;
  readonly words: readonly string[];
}
const forms: Form[] = [...familyAliases]
  .sort(([a], [b]) => a.localeCompare(b))
  .flatMap(([alias, { family, isPublic }]) =>
    subcommandsOf(family).map((subcommand) => ({
      alias,
      family,
      subcommand,
      isPublic,
      ownHelp: resolveSubcommandHelp([family, subcommand, "--help"], complete) === undefined,
      words: usageArgs(family, subcommand)
    }))
  );
const sharedPublic = forms.filter((form) => form.isPublic && !form.ownHelp);
const sharedInternal = forms.filter((form) => !form.isPublic && !form.ownHelp);
const ownHelp = forms.filter((form) => form.ownHelp);

// The guard. Nothing a help request does may leave this process or end it; were a handler to run, it is refused here.
const attempts: string[] = [];
const refuse = (what: string): never => {
  attempts.push(what);
  throw new Error(`refused while answering --help: ${what}`);
};
const CHILD_PROCESS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;
const restore: Array<() => void> = [];
beforeAll(() => {
  for (const name of CHILD_PROCESS) {
    const spy = vi.spyOn(cp, name).mockImplementation(((file: unknown) => refuse(`${name} ${String(file)}`)) as never);
    restore.push(() => spy.mockRestore());
  }
  syncBuiltinESMExports();
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    if (typeof first === "object" && first !== null && "path" in first) return refuse(`connect unix ${String((first as { path: unknown }).path)}`);
    if (typeof first === "string" && !/^\d+$/u.test(first)) return refuse(`connect unix ${first}`);
    const target = typeof first === "object" && first !== null ? `${String((first as net.TcpNetConnectOpts).host)}:${String((first as net.TcpNetConnectOpts).port)}` : String(first);
    return refuse(`connect ${target}`);
  } as unknown as typeof connect;
  restore.push(() => (net.Socket.prototype.connect = connect));
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function guarded(...args: unknown[]) {
    return refuse(`listen ${JSON.stringify(args[0]) ?? ""}`);
  } as unknown as typeof listen;
  restore.push(() => (net.Server.prototype.listen = listen));
  const lookup = vi.spyOn(dns, "lookup").mockImplementation(((host: string) => refuse(`dns ${host}`)) as never);
  const promisesLookup = vi.spyOn(dns.promises, "lookup").mockImplementation(((host: string) => refuse(`dns ${host}`)) as never);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(((input: unknown) => refuse(`fetch ${String(input)}`)) as never);
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: unknown) => refuse(`process.exit ${String(code)}`)) as never);
  restore.push(() => [lookup, promisesLookup, fetchSpy, exit].forEach((spy) => spy.mockRestore()));
});
afterAll(() => {
  for (const undo of restore.reverse()) undo();
  syncBuiltinESMExports();
  rmSync(suite, { recursive: true, force: true });
});

// Each run gets its own working folder, HOME, OMEGA_HOME, OMEGA_BRAIN_DIR and TMPDIR under one suite folder, and that
// whole folder is listed (path, size, mtime) before and after, so a write anywhere under it is seen.
const suite = mkdtempSync(path.join(os.tmpdir(), "omega-help-no-write-"));
const ENV = ["HOME", "USERPROFILE", "OMEGA_HOME", "OMEGA_BRAIN_DIR", "TMPDIR"] as const;
function listing(root: string): Map<string, string> {
  const seen = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = lstatSync(full, { bigint: true });
      const hash = entry.isFile() ? createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 16) : "dir";
      seen.set(path.relative(root, full), `${stat.size} ${stat.mtimeNs} ${hash}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return seen;
}
function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const found: string[] = [];
  for (const [file, state] of after) if (before.get(file) !== state) found.push(`${before.has(file) ? "changed" : "created"} ${file}`);
  for (const file of before.keys()) if (!after.has(file)) found.push(`removed ${file}`);
  return found;
}
interface Run {
  readonly out: string;
  readonly threw: string;
  readonly exitCode: number;
  readonly attempts: readonly string[];
  readonly changes: readonly string[];
}
/** One `runMain(args)` in a fresh project folder; `prepare` may lay files in it first (they are listed as "before"). */
async function run(args: readonly string[], prepare?: (cwd: string) => Promise<void>): Promise<Run> {
  const dir = mkdtempSync(path.join(suite, "run-"));
  const homes = { cwd: path.join(dir, "cwd"), HOME: path.join(dir, "home"), OMEGA_HOME: path.join(dir, "omega-home"), OMEGA_BRAIN_DIR: path.join(dir, "brain"), TMPDIR: path.join(dir, "tmp") };
  for (const folder of Object.values(homes)) mkdirSync(folder, { recursive: true });
  const saved = ENV.map((name) => [name, process.env[name]] as const);
  const cwd = process.cwd();
  Object.assign(process.env, { HOME: homes.HOME, USERPROFILE: homes.HOME, OMEGA_HOME: homes.OMEGA_HOME, OMEGA_BRAIN_DIR: homes.OMEGA_BRAIN_DIR, TMPDIR: homes.TMPDIR });
  process.chdir(homes.cwd);
  try {
    if (prepare !== undefined) await prepare(homes.cwd);
    const before = listing(suite);
    const from = attempts.length;
    process.exitCode = undefined;
    const { out, threw } = await capture(() => runMain([...args]));
    const exitCode = Number(process.exitCode ?? 0);
    process.exitCode = undefined;
    return { out, threw, exitCode, attempts: attempts.slice(from), changes: changes(before, listing(suite)) };
  } finally {
    process.chdir(cwd);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
/** The command words at the front of argv, up to the first flag: what the help page's first line names. */
const typedPath = (args: readonly string[]): string[] => args.slice(0, args.findIndex((arg) => arg.startsWith("-")) >>> 0);
/** The canonical family's page as the alias prints it: the first line, and the fallback note, name the words typed. */
function asTyped(page: string, canonical: readonly string[], typed: readonly string[]): string {
  const banner = hostedBanner(page);
  const body = page.slice(banner.length);
  const head = `omega ${canonical.join(" ")}\n`;
  if (!body.startsWith(head)) return page;
  return banner + `omega ${typed.join(" ")}\n${body.slice(head.length)}`.replace(`documents "${canonical.join(" ")}"`, `documents "${typed.join(" ")}"`);
}
/** The "(hosted)" lines a hosted family's help page begins with (hosted-help.ts): they name the canonical family. */
const hostedBanner = (page: string): string => /^\(hosted\) [^\n]*\n[^\n]*\n\n/u.exec(page)?.[0] ?? "";
const FOOTER = "Every public command: omega help --all";

/** The checks every help request must pass: answered without error, nothing run, no file created or changed. */
function nothingRan(result: Run, label: string): void {
  expect.soft(result.threw, `${label}: did not throw`).toBe("");
  expect.soft(result.exitCode, `${label}: exit 0`).toBe(0);
  expect.soft(result.attempts, `${label}: ran nothing (connection, DNS, fetch, child process, listen, exit)`).toEqual([]);
  expect.soft(result.changes, `${label}: created or changed no file`).toEqual([]);
}

describe("every family alias is one the help layer knows", () => {
  it("reads the family aliases out of the dispatch, and every dispatched family has a documented name", () => {
    expect(undocumentedFamilies).toEqual([]);
    expect(familyAliases.get("prompts")).toEqual({ family: "prompt", isPublic: true });
    expect(familyAliases.get("delegated")).toEqual({ family: "delegated-work", isPublic: true });
    expect(familyAliases.has("learn")).toBe(false);
    expect([...familyAliases].filter(([, entry]) => entry.isPublic)).toHaveLength(39);
    expect([...familyAliases].filter(([, entry]) => !entry.isPublic)).toHaveLength(0);
  });

  it("REFERENCE_NAME holds every family alias of the dispatch and nothing else, each mapped to a documented family", () => {
    const derived = Object.fromEntries([...familyAliases].map(([alias, { family }]) => [alias, family]).sort());
    expect(Object.fromEntries(Object.entries(subcommandHelp.REFERENCE_NAME ?? {}).sort())).toEqual(derived);
    // The public half is the help filter's own map, so the page and its filter resolve an alias the same way.
    expect(Object.fromEntries(Object.entries(FAMILY_HELP_ALIASES).sort())).toEqual(
      Object.fromEntries([...familyAliases].filter(([, entry]) => entry.isPublic).map(([alias, { family }]) => [alias, family]).sort())
    );
    for (const family of Object.values(subcommandHelp.REFERENCE_NAME ?? {})) expect(documented.has(family), family).toBe(true);
  });

  it("counts the forms: 482 shared (every family is listed), 47 left to their own help (release's 46, and trace ship)", () => {
    // omega export and omega eval runs|suites add three public forms (omega evaluators is not a shared form). The integrated context dispatch adds repair-policy-retire, retire-repair-policy and repair-policy-cross-user-opt-in. omega capability-packs check adds one, and omega capability-packs doctor and eval add two. omega experiment import adds one (experiments import), and omega personal service uninstall one.
    // `traces ship` left the shared forms: trace ship answers --help with its own page (trace-ship.ts TRACE_SHIP_HELP).
    // omega receipts, and the new plugin and skill subcommands under their aliases, bring the shared forms to 480; omega provider edit and rotate under their alias make 482.
    expect(sharedPublic).toHaveLength(482);
    expect(sharedPublic.filter((form) => form.alias !== "providers")).toHaveLength(471);
    expect(sharedInternal).toHaveLength(0);
    expect(ownHelp).toHaveLength(47);
    expect(new Set(ownHelp.map((form) => form.family))).toEqual(new Set(["release", "trace"]));
    expect(ownHelp.filter((form) => form.family === "trace").map((form) => `${form.alias} ${form.subcommand}`)).toEqual(["traces ship"]);
  });

  it("statically, the help layer answers every form, --help at the end of a plausible invocation included", () => {
    const unanswered = [...sharedPublic, ...sharedInternal].flatMap((form) =>
      [[form.alias, form.subcommand, "--help"], [form.alias, form.subcommand, ...form.words, "--help"]]
        .filter((args) => resolveSubcommandHelp(args, complete) === undefined)
        .map((args) => args.join(" "))
    );
    expect(unanswered).toEqual([]);
  });
});

describe("the help guard refuses Unix-domain connects (ruling 308 port fold)", () => {
  it.each(["net.connect path", "net.connect options", "Socket.connect options"])("%s from a help form is refused and recorded", async (form) => {
    const socketPath = path.join(suite, "help-must-not-dial.sock");
    const original = subcommandHelp.resolveSubcommandHelp;
    const probe = vi.spyOn(subcommandHelp, "resolveSubcommandHelp").mockImplementation((args, help) => {
      if (args.includes("--help")) {
        // The error listener also bounds the red control if the guard's Unix refusal is removed.
        const socket = form === "net.connect path" ? net.connect(socketPath)
          : form === "net.connect options" ? net.connect({ path: socketPath })
            : new net.Socket().connect({ path: socketPath });
        socket.on("error", () => undefined);
        socket.destroy();
      }
      return original(args, help);
    });
    try {
      const result = await run(["prompts", "version", "--help"]);
      expect(result.attempts).toEqual([`connect unix ${socketPath}`]);
      expect(result.changes).toEqual([]);
    } finally {
      probe.mockRestore();
    }
  });
});

describe("omega prompts version --name greet --template hi --help (the ruling's case)", () => {
  const args = ["prompts", "version", "--name", "greet", "--template", "hi", "--help"];
  const isHelp = (out: string): void => {
    expect.soft(out.split("\n")[0], "printed help").toBe("omega prompts version");
    expect.soft(out, "printed help").toContain("omega prompt version --name");
    expect.soft(out, "printed help").toContain(FOOTER);
    expect.soft(out, "stored nothing").not.toMatch(/stored \(prompt_greet\)/u);
  };

  it("in an empty project prints help, exits 0 and creates nothing under the project's .omega/, OMEGA_HOME or OMEGA_BRAIN_DIR", async () => {
    const result = await run(args);
    nothingRan(result, "prompts version --help");
    isHelp(result.out);
  }, 120_000);

  it("in a project that holds a prompt store, leaves the store as it was (size, mtime, content)", async () => {
    let stored = "";
    const result = await run(args, async () => {
      stored = (await capture(() => runMain(["prompts", "version", "--name", "greet", "--template", "hi"]))).out;
    });
    expect(stored).toMatch(/v1 stored \(prompt_greet\)/u);
    nothingRan(result, "prompts version --help over a store");
    isHelp(result.out);
  }, 120_000);

  it("prints the page omega prompt version --help prints, under its own first line", async () => {
    const canonical = await run(["prompt", "version", "--help"]);
    expect((await run(args)).out).toBe(asTyped(canonical.out, ["prompt", "version"], ["prompts", "version"]));
    expect((await run(["prompts", "version", "--help"])).out).toBe(asTyped(canonical.out, ["prompt", "version"], ["prompts", "version"]));
  }, 120_000);

  it("controls: the canonical name prints help and writes nothing; without --help the alias still runs its handler", async () => {
    const canonical = await run(["prompt", "version", "--name", "greet", "--template", "hi", "--help"]);
    nothingRan(canonical, "prompt version --help");
    expect(canonical.out.split("\n")[0]).toBe("omega prompt version");
    expect(canonical.out).toContain(FOOTER);
    const real = await run(["prompts", "version", "--name", "greet", "--template", "hi"]);
    expect(real.out).toMatch(/^prompt promptv_\S+ v1 stored \(prompt_greet\)/u);
    expect(real.changes).toEqual(expect.arrayContaining([expect.stringMatching(/^created run-[^/]+\/cwd\/\.omega\/prompts\.json$/u)]));
  }, 120_000);
});

describe.each([
  ["a family's alias", sharedPublic]
] as const)("%s, with every subcommand: --help prints the canonical page, runs nothing and writes nothing", (_kind, list) => {
  it.each(list.map((form) => [`${form.alias} ${form.subcommand}`, form] as const))("%s", async (_name, form) => {
    const bare = [form.alias, form.subcommand, "--help"];
    const plausible = [form.alias, form.subcommand, ...form.words, "--help"];
    const alias = await run(bare);
    const short = await run([form.alias, form.subcommand, "-h"]);
    const after = await run(plausible);
    const canonical = await run([form.family, form.subcommand, "--help"]);
    const canonicalAfter = await run([form.family, form.subcommand, ...form.words, "--help"]);
    for (const [result, label] of [[alias, "--help"], [short, "-h"], [after, "--help after the usage words"], [canonical, "canonical --help (control)"], [canonicalAfter, "canonical, after the usage words (control)"]] as const) {
      nothingRan(result, label);
    }
    expect.soft(canonical.out.slice(hostedBanner(canonical.out).length).split("\n")[0], "canonical: the shared help page (control)").toBe(`omega ${form.family} ${form.subcommand}`);
    expect.soft(canonical.out, "canonical: the shared help page (control)").toContain(FOOTER);
    expect.soft(alias.out, "--help: printed the canonical family's page").toBe(asTyped(canonical.out, [form.family, form.subcommand], [form.alias, form.subcommand]));
    expect.soft(short.out, "-h: printed the same page as --help").toBe(alias.out);
    expect.soft(after.out, "--help after the usage words: printed the canonical family's page").toBe(
      asTyped(canonicalAfter.out, typedPath([form.family, form.subcommand, ...form.words]), typedPath(plausible))
    );
  }, 120_000);
});

describe("release's alias: release answers --help on its subcommands itself (control: no change here)", () => {
  it.each(ownHelp.filter((form) => form.family === "release").map((form) => [`${form.alias} ${form.subcommand}`, form] as const))("%s", async (_name, form) => {
    const alias = await run([form.alias, form.subcommand, ...form.words, "--help"]);
    const short = await run([form.alias, form.subcommand, "-h"]);
    const canonical = await run([form.family, form.subcommand, ...form.words, "--help"]);
    const canonicalShort = await run([form.family, form.subcommand, "-h"]);
    for (const [result, label] of [[alias, "alias"], [short, "alias -h"], [canonical, "canonical"], [canonicalShort, "canonical -h"]] as const) nothingRan(result, label);
    expect.soft(alias.out, "release's own page").toBe(canonical.out);
    expect.soft(alias.out, "release's own page").toContain("omega release ");
    expect.soft(short.out, "-h: release's own page").toBe(canonicalShort.out);
    expect.soft(short.out, "-h: release's own page").toContain("omega release ");
  }, 120_000);
});

describe("trace ship answers --help with its own page, through the bin's entry", () => {
  it("omega trace ship --help, -h and omega traces ship --help print ship's page, run nothing and write nothing", async () => {
    const canonical = await run(["trace", "ship", "--help"]);
    const short = await run(["trace", "ship", "-h"]);
    const alias = await run(["traces", "ship", "--help"]);
    for (const [result, label] of [[canonical, "--help"], [short, "-h"], [alias, "alias --help"]] as const) nothingRan(result, label);
    expect(canonical.out.split("\n")[0]).toBe("omega trace ship — send Studio runs as OpenTelemetry traces to an OTLP/HTTP collector");
    expect(canonical.out).toContain("--since          default 1h");
    expect(canonical.out).toContain(FOOTER);
    expect(short.out).toBe(canonical.out);
    expect(alias.out).toBe(canonical.out);
  }, 120_000);
});

describe("--help before the subcommand goes to the family's own help, as before (control)", () => {
  const firsts = [...familyAliases].flatMap(([alias, { family }]) => {
    const first = subcommandsOf(family)[0];
    return first === undefined ? [] : [[alias, family, first] as const];
  });
  it.each(firsts)("%s --help %s", async (alias, family, first) => {
    const typed = await run([alias, "--help", first]);
    const canonical = await run([family, "--help", first]);
    nothingRan(typed, "alias");
    nothingRan(canonical, "canonical");
    expect(typed.out).toBe(canonical.out);
    expect(typed.out.length).toBeGreaterThan(0);
  }, 120_000);
});

describe("the one family main() dispatches before the help layer, agents, answers --help itself (control)", () => {
  it.each([
    [["agents", "run", "a task", "--model", "echo", "--workspace", ".", "--help"]],
    [["agents", "purge", "--workspace", ".", "--session", "s1", "-h"]]
  ])("case A%#", async (args) => {
    const helpSections = ["Purge:", "Exit codes:"];
    const result = await run(args);
    nothingRan(result, args.join(" "));
    expect(helpSections.every((heading) => result.out.split("\n").some((line) => line.startsWith(heading))), "case A agents help sections present").toBe(true);
    expect(result.out.includes('omega agents run "<task>"'), "case A agents run usage present").toBe(true);
  }, 120_000);
});

describe.skipIf(!existsSync(BIN))("the built bin (dist/index.js)", () => {
  it("omega prompts version --name greet --template hi --help prints help, exits 0 and writes nothing", () => {
    const dir = mkdtempSync(path.join(suite, "bin-"));
    const homes = ["cwd", "home", "omega-home", "brain", "tmp"].map((name) => path.join(dir, name));
    for (const folder of homes) mkdirSync(folder, { recursive: true });
    const [cwd, home, omegaHome, brain, tmp] = homes as [string, string, string, string, string];
    const before = listing(dir);
    const result = realSpawnSync(process.execPath, [BIN, "prompts", "version", "--name", "greet", "--template", "hi", "--help"], {
      cwd,
      env: { PATH: process.env["PATH"] ?? "", HOME: home, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: brain, TMPDIR: tmp, CI: "1", NO_COLOR: "1" },
      encoding: "utf8",
      timeout: 60_000
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe("omega prompts version");
    expect(result.stdout).toContain(FOOTER);
    expect(changes(before, listing(dir))).toEqual([]);
  }, 90_000);
});
