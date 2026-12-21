import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runMain } from "./cli-main.js";
import * as subcommandHelp from "./cli-subcommand-help.js";
import { FAMILY_HELP_ALIASES } from "./help-family-filter.js";
import {
  asTyped,
  BIN,
  capture,
  changes,
  complete,
  documented,
  familyAliases,
  FOOTER,
  hostedBanner,
  listing,
  nothingRan,
  ownHelp,
  realSpawnSync,
  resolveSubcommandHelp,
  run,
  sharedInternal,
  sharedPublic,
  subcommandsOf,
  suite,
  typedPath,
  undocumentedFamilies,
  useHelpGuard
} from "./help-no-write.test-helper.js";

// Lead ruling 270 (Q2): `--help` never changes state; the setup, the guard and the checks are in
// help-no-write.test-helper.ts.

useHelpGuard();

describe("every family alias is one the help layer knows", () => {
  it("reads the family aliases out of the dispatch, and every dispatched family has a documented name", () => {
    expect(undocumentedFamilies).toEqual([]);
    expect(familyAliases.get("prompts")).toEqual({ family: "prompt", isPublic: true });
    expect(familyAliases.get("delegated")).toEqual({ family: "delegated-work", isPublic: true });
    expect(familyAliases.has("learn")).toBe(false);
    expect([...familyAliases].filter(([, entry]) => entry.isPublic)).toHaveLength(38);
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

  it("counts the forms: 472 shared (every family is listed), 47 left to their own help (release's 46, and trace ship)", () => {
    // omega export and omega eval runs|suites add three public forms (omega evaluators is not a shared form). The integrated context dispatch adds repair-policy-retire, retire-repair-policy and repair-policy-cross-user-opt-in. omega capability-packs check adds one, and omega capability-packs doctor and eval add two. omega experiment import adds one (experiments import).
    // `traces ship` left the shared forms: trace ship answers --help with its own page (trace-ship.ts TRACE_SHIP_HELP).
    expect(sharedPublic).toHaveLength(472);
    expect(sharedPublic.filter((form) => form.alias !== "providers")).toHaveLength(463);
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

// Every other form; the rest run in help-no-write-part2.test.ts, side by side with this file.
describe.each([
  ["a family's alias", sharedPublic.filter((_, index) => index % 2 === 0)]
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
