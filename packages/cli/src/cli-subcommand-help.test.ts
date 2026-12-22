import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalInvocation, readDispatch } from "./dispatch-inventory.js";
import { renderSubcommandHelp, resolveSubcommandHelp, usagePaths } from "./cli-subcommand-help.js";
import { main } from "./index.js";
import { TRUST_DIRECTORY_HELP } from "./chat/directory-trust-command.js";
import { renderSupplementalFamilyReferences } from "./family-reference-supplement.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, "..", "dist", "index.js");

const REFERENCE = [
  "Commands:",
  "  omega workflow list [--json]",
  "  omega workflow approve <id> --by <who>",
  "    approves a pending workflow",
  "  omega memory snapshot create --out <dir>",
  "  omega doctor [--fix]"
].join("\n");

function tree(root: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        out.push(`${path.relative(root, full)}:${statSync(full).size}:${readFileSync(full).toString("base64").slice(0, 64)}`);
      }
    }
  };
  walk(root);
  return out.sort().join("\n");
}

describe("resolveSubcommandHelp", () => {
  it("answers a documented sub-command and leaves family roots to their own help", () => {
    expect(resolveSubcommandHelp(["workflow", "approve", "--help"], REFERENCE)).toEqual({
      invoked: ["workflow", "approve"],
      documented: ["workflow", "approve"]
    });
    expect(resolveSubcommandHelp(["workflow", "--help"], REFERENCE)).toBeUndefined();
    expect(resolveSubcommandHelp(["doctor", "-h"], REFERENCE)).toBeUndefined();
    expect(resolveSubcommandHelp(["providers", "--help"], "  omega provider <list|add>")).toBeUndefined();
    expect(resolveSubcommandHelp(["blueprint", "validate", "--help"], "  omega blueprint validate <file>")).toBeUndefined();
  });

  it("leaves `learn loop` and its sub-commands to their own help, only when --help comes right after the path", () => {
    const learn = [
      "  omega learn loop --dataset <store.json> [--json]",
      "      see omega learn loop --help for all flags.",
      "  omega learn loop retention --receipts <receipts.json> [--json]",
      "  omega learn loop imitate --peer-trace <trace.json> --task <task.json> [--json]"
    ].join("\n");
    expect(resolveSubcommandHelp(["learn", "loop", "--help"], learn)).toBeUndefined();
    expect(resolveSubcommandHelp(["learn", "loop", "retention", "-h"], learn)).toBeUndefined();
    expect(resolveSubcommandHelp(["learn", "loop", "imitate", "--help"], learn)).toBeUndefined();
    // A flag before --help would reach the handler as a run: the dispatcher answers it instead.
    expect(resolveSubcommandHelp(["learn", "loop", "--dataset", "store.json", "--help"], learn)).toEqual({
      invoked: ["learn", "loop"],
      documented: ["learn", "loop"]
    });
  });

  it("leaves `society run` to its own help, only when --help comes right after the path", () => {
    const society = "  omega society run --goal <text> [--route <route>] [--max-seconds <n>] [--json]";
    expect(resolveSubcommandHelp(["society", "run", "--help"], society)).toBeUndefined();
    expect(resolveSubcommandHelp(["society", "run", "-h"], society)).toBeUndefined();
    expect(resolveSubcommandHelp(["society", "run", "--goal", "x", "--help"], society)).toEqual({
      invoked: ["society", "run"],
      documented: ["society", "run"]
    });
  });

  it("leaves `society form` and `society optimize` to their own help, only when --help comes right after the path", () => {
    const society = [
      "  omega society optimize --fitness <fitness.json> [--current <allocation.json>] [--json]",
      "  omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] [--json]"
    ].join("\n");
    expect(resolveSubcommandHelp(["society", "form", "--help"], society)).toBeUndefined();
    expect(resolveSubcommandHelp(["society", "form", "-h"], society)).toBeUndefined();
    expect(resolveSubcommandHelp(["society", "optimize", "--help"], society)).toBeUndefined();
    expect(resolveSubcommandHelp(["society", "optimize", "-h"], society)).toBeUndefined();
    expect(resolveSubcommandHelp(["society", "form", "--goal", "x", "--help"], society)).toEqual({
      invoked: ["society", "form"],
      documented: ["society", "form"]
    });
    expect(resolveSubcommandHelp(["society", "optimize", "--fitness", "f.json", "--help"], society)).toEqual({
      invoked: ["society", "optimize"],
      documented: ["society", "optimize"]
    });
  });

  it("leaves `permissions trust-directory` to its own help, only when --help comes right after the path", () => {
    const reference = "  omega permissions trust-directory <trusted|reduced> [--json]";
    for (const flag of ["--help", "-h"]) {
      expect(resolveSubcommandHelp(["permissions", "trust-directory", flag], reference), flag).toBeUndefined();
    }
    expect(resolveSubcommandHelp(["permissions", "trust-directory", "trusted", "--help"], reference)).toEqual({
      invoked: ["permissions", "trust-directory", "trusted"],
      documented: ["permissions", "trust-directory"]
    });
    expect(resolveSubcommandHelp(["permissions", "trust-directory", "--json", "--help"], reference)).toEqual({
      invoked: ["permissions", "trust-directory"],
      documented: ["permissions", "trust-directory"]
    });
  });

  it("does not steal the flag from the program after --, or from an unknown command", () => {
    expect(resolveSubcommandHelp(["workflow", "approve", "--", "ls", "--help"], REFERENCE)).toBeUndefined();
    expect(resolveSubcommandHelp(["nonesuch", "--help"], REFERENCE)).toBeUndefined();
    expect(resolveSubcommandHelp(["workflow", "approve", "w1", "--by", "me"], REFERENCE)).toBeUndefined();
  });

  it("falls back to the nearest documented parent but still names the typed path", () => {
    const target = resolveSubcommandHelp(["workflow", "list", "extra", "--help"], REFERENCE);
    const page = renderSubcommandHelp(REFERENCE, target!);
    expect(page).toContain("omega workflow list extra");
    expect(page).toContain("omega workflow list [--json]");
    expect(page).not.toContain("omega workflow approve");
  });

  it("reads every word-prefix of a usage line", () => {
    expect([...usagePaths(REFERENCE)].sort()).toEqual(
      ["doctor", "memory", "memory snapshot", "memory snapshot create", "workflow", "workflow approve", "workflow list"].sort()
    );
  });

  it("answers each subcommand of a pipe run with its own line, not the family page", () => {
    // `omega runtime-adapter promote --help` printed "No separate usage line documents ..." and every runtime-adapter line.
    const reference = [
      "  omega runtime-adapter save <manifest.json> [--json]",
      "  omega runtime-adapter promote|accept|reject|retire <adapterId> [--reason text] [--json]",
      "  omega runtime-adapter invoke <adapterId> [--json]",
      "  omega auth <login|status|logout> [--json]"
    ].join("\n");
    expect([...usagePaths(reference)]).toEqual(expect.arrayContaining(["runtime-adapter promote", "runtime-adapter retire"]));
    expect(usagePaths(reference).has("auth login")).toBe(false);
    for (const word of ["promote", "retire"]) {
      const target = resolveSubcommandHelp(["runtime-adapter", word, "--help"], reference)!;
      expect(target.documented).toEqual(["runtime-adapter", word]);
      const page = renderSubcommandHelp(reference, target);
      expect(page).toContain("omega runtime-adapter promote|accept|reject|retire <adapterId>");
      expect(page).not.toMatch(/No separate usage line|runtime-adapter save|runtime-adapter invoke/u);
    }
  });
});

describe("gateway management subcommands document their own usage line", () => {
  const reference = renderSupplementalFamilyReferences();
  const expected: Record<string, string> = {
    connect: "omega gateway connect <platform> --bot-token <token>",
    disconnect: "omega gateway disconnect <platform>",
    approve: "omega gateway approve <CODE> [--account <id>]",
    status: "omega gateway status",
    list: "omega gateway list",
    unpair: "omega gateway unpair <platform> <user-id>"
  };
  for (const [word, line] of Object.entries(expected)) {
    it(`omega gateway ${word} --help prints its own line, not the family fallback`, () => {
      const target = resolveSubcommandHelp(["gateway", word, "--help"], reference)!;
      expect(target.documented).toEqual(["gateway", word]);
      const page = renderSubcommandHelp(reference, target);
      expect(page).toContain(line);
      expect(page).not.toMatch(/No separate usage line/u);
    });
  }
});

describe("SURF-01: --help never runs a command", () => {
  let home: string;
  let project: string;
  let cwd: string;
  const savedHome = process.env["HOME"];
  beforeAll(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-help-home-"));
    project = mkdtempSync(path.join(tmpdir(), "omega-help-proj-"));
    cwd = process.cwd();
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    process.chdir(project);
  });
  afterAll(() => {
    process.chdir(cwd);
    if (savedHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = savedHome;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  it("prints usage naming the command, exits clean, writes no file and opens no connection, for every dispatched path", async () => {
    const reading = readDispatch(here);
    const paths = [...new Set(reading.commands.filter((c) => !c.withheld).map((c) => canonicalInvocation(c).split(" ").slice(1)))];
    expect(paths.length).toBeGreaterThan(400);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("network used while rendering --help");
    });
    const before = tree(home) + tree(project);
    const failures: string[] = [];
    for (const parts of paths) {
      let out = "";
      const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
        out += String(chunk);
        return true;
      });
      process.exitCode = undefined;
      try {
        await main([...parts, "--help"]);
      } catch (error) {
        failures.push(`${parts.join(" ")}: threw ${String(error)}`);
      } finally {
        write.mockRestore();
      }
      if (process.exitCode !== undefined && process.exitCode !== 0) {
        failures.push(`${parts.join(" ")}: exit ${String(process.exitCode)}`);
      }
      process.exitCode = undefined;
      if (!out.includes(parts[parts.length - 1] ?? "")) {
        failures.push(`${parts.join(" ")}: usage text does not name the command`);
      }
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(tree(home) + tree(project)).toBe(before);
    expect(failures).toEqual([]);
  }, 240_000);

  /** The run's own help: each route's time limit, the --max-seconds row with its defaults, and the exit codes. */
  const SOCIETY_RUN_OWN_HELP = [
    "fixed (default): a team with roles from the goal, one synthesized answer, 60 s in all.",
    "elastic: members scale to the independent parts of the goal, 120 s in all.",
    "tree: the society tree with omega chat's execution verifier, 180 s in all;",
    "--max-seconds <n>         The whole run's time limit in seconds, 1 to 3600, on every route (default: 60 fixed, 120 elastic, 180 tree).",
    "Exit codes:"
  ];

  /** What `main` (the dispatcher the bin runs) prints to stdout for argv; it must exit 0. */
  const help = async (argv: string[]): Promise<string> => {
    let out = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    });
    process.exitCode = undefined;
    try {
      await main(argv);
    } finally {
      write.mockRestore();
    }
    expect(process.exitCode ?? 0, argv.join(" ")).toBe(0);
    process.exitCode = undefined;
    return out;
  };

  it.each([
    ["datasets", "list"], ["datasets", "get"], ["datasets", "export"], ["datasets", "delete"],
    ["evaluators", "push"], ["evaluators", "pull"],
    ["experiment", "list"], ["experiment", "get"], ["experiment", "compare"], ["experiment", ""],
  ])("explains the Studio connection tiers on %s %s help", async (family, verb) => {
    const page = await help([family, ...(verb ? [verb] : []), "--help"]);
    const prefix = family === "experiment" ? "EXPERIMENTS" : family.toUpperCase();
    const rule = page.split("\n").find(line => line.includes(`OMEGA_${prefix}_SERVER`) && line.includes(`OMEGA_${prefix}_TOKEN_FILE`));
    expect(rule).toContain("--server"); expect(rule).toContain("--token-file");
    expect(rule).toMatch(/together|both/i); expect(rule).toContain("unset"); expect(rule).toContain("profile");
  });

  it.each([
    ["add", "omega datasets rows add <name> --input <json|@file>"],
    ["update", "omega datasets rows update <name> <rowId>"],
    ["rm", "omega datasets rows rm <name> <rowId> --yes"],
    ["add-run", "omega datasets rows add-run <name> <runId> --node <nodeId>"]
  ])("`omega datasets rows %s --help` prints its own usage line and the Studio connection tiers", async (verb, line) => {
    const page = await help(["datasets", "rows", verb, "--help"]);
    expect(page.startsWith(`omega datasets rows ${verb}\n`)).toBe(true);
    expect(page).toContain(line);
    if (verb === "add") expect(page).not.toContain("omega datasets rows add-run");
    const rule = page.split("\n").find(text => text.includes("OMEGA_DATASETS_SERVER") && text.includes("OMEGA_DATASETS_TOKEN_FILE"));
    expect(rule).toContain("--server"); expect(rule).toContain("unset"); expect(rule).toContain("profile");
  });

  it("`omega datasets import --help` says what it does, what --format langsmith reads, and gives an example (UX walk 2)", async () => {
    const page = await help(["datasets", "import", "--help"]);
    expect(page.startsWith("omega datasets import\n")).toBe(true);
    expect(page).toContain("omega datasets import <name> --from <file.jsonl|file.json|file.csv>");
    expect(page).toContain("Load a file of examples into a Studio dataset, one row per example.");
    expect(page).toContain("With --format langsmith it reads a LangSmith dataset export: JSONL with inputs, outputs and metadata.");
    expect(page).toContain("Example: omega datasets import qa-set --from ls-export.jsonl --format langsmith --dry-run");
    const rule = page.split("\n").find(text => text.includes("OMEGA_DATASETS_SERVER") && text.includes("OMEGA_DATASETS_TOKEN_FILE"));
    expect(rule).toContain("--server");
  });

  it("`omega society run --help` prints the run's own help, and a flag before --help still gets the reference line", async () => {
    // It printed the reference slice: the synopsis, with no route's time limit and no flag's default (SOC-S6-b).
    const before = tree(home) + tree(project);
    for (const flag of ["--help", "-h"]) {
      const own = await help(["society", "run", flag]);
      for (const line of SOCIETY_RUN_OWN_HELP) expect(own, flag).toContain(line);
      expect(own).not.toContain("Every public command: omega help --all");
    }
    const flagFirst = await help(["society", "run", "--goal", "x", "--help"]);
    expect(flagFirst).toContain("omega society run --goal <text> [--route <route>]");
    expect(flagFirst).toContain("Every public command: omega help --all");
    expect(flagFirst).not.toContain("180 s in all");
    expect(tree(home) + tree(project)).toBe(before);
  });

  it.skipIf(!existsSync(BIN))("the real bin prints `omega society run`'s own help, with each route's time limit", () => {
    const result = spawnSync(process.execPath, [BIN, "society", "run", "--help"], {
      cwd: project,
      env: { PATH: process.env["PATH"] ?? "", HOME: home, CI: "1" },
      encoding: "utf8",
      timeout: 30_000
    });
    expect(result.status, result.stderr).toBe(0);
    for (const line of SOCIETY_RUN_OWN_HELP) expect(result.stdout).toContain(line);
    expect(result.stdout).not.toContain("Every public command: omega help --all");
    expect(tree(home) + tree(project)).toBe("");
  }, 60_000);

  /** `omega society form --help` prints the form's help; `omega society optimize --help` the family's, with optimize's flags. */
  const SOCIETY_OWN_HELP: Readonly<Record<"form" | "optimize", readonly string[]>> = {
    form: [
      "--roster <path>     Required. JSON file: SocietyCandidate[] (id, name, capabilities).",
      "--roles <path>      Optional. JSON file: SocietyRole[] (name, description, required?).",
      "Exit codes:"
    ],
    optimize: [
      "--fitness <path>    Required. JSON file: AgentTaskFitness[] (array).",
      "--current <path>    Optional. JSON file: SocietyAllocation with an 'assignments' array.",
      "Exit codes:"
    ]
  };

  it("`omega society form --help` and `omega society optimize --help` print their own help; a flag before --help gets the reference line", async () => {
    // Both printed the reference slice: the synopsis and the pointer to omega help --all, with no flag's description.
    const before = tree(home) + tree(project);
    for (const sub of ["form", "optimize"] as const) {
      for (const flag of ["--help", "-h"]) {
        const own = await help(["society", sub, flag]);
        for (const line of SOCIETY_OWN_HELP[sub]) expect(own, `${sub} ${flag}`).toContain(line);
        expect(own, `${sub} ${flag}`).not.toContain("Every public command: omega help --all");
      }
    }
    const flagFirst = await help(["society", "form", "--goal", "x", "--help"]);
    expect(flagFirst).toContain("omega society form --goal <text> --roster <roster.json>");
    expect(flagFirst).toContain("Every public command: omega help --all");
    expect(flagFirst).not.toContain(SOCIETY_OWN_HELP.form[0]);
    expect(tree(home) + tree(project)).toBe(before);
  });

  it.skipIf(!existsSync(BIN))("the real bin prints `omega society form`'s and `omega society optimize`'s own help", () => {
    for (const sub of ["form", "optimize"] as const) {
      const result = spawnSync(process.execPath, [BIN, "society", sub, "--help"], {
        cwd: project,
        env: { PATH: process.env["PATH"] ?? "", HOME: home, CI: "1" },
        encoding: "utf8",
        timeout: 30_000
      });
      expect(result.status, `${sub}: ${result.stderr}`).toBe(0);
      for (const line of SOCIETY_OWN_HELP[sub]) expect(result.stdout, sub).toContain(line);
      expect(result.stdout, sub).not.toContain("Every public command: omega help --all");
    }
    expect(tree(home) + tree(project)).toBe("");
  }, 60_000);

  /** `omega permissions trust-directory --help`: the command's own page, with the text docs/public-docs/chat/sandbox-and-safety.md describes. */
  const TRUST_DIRECTORY_OWN_HELP = [
    "usage: omega permissions trust-directory <trusted|reduced> [--json]",
    "It is not a security boundary",
    "the log is tamper-evident, not tamper-proof",
    "Arguments:",
    "Trust store",
    "<omega home>/directory-trust/decisions.json",
    "<omega home>/directory-trust.key",
    "Exit codes:",
    "Examples:",
    "  omega permissions trust-directory trusted"
  ];

  it("`omega permissions trust-directory --help` prints the command's own help and records nothing; a word before --help gets the reference line", async () => {
    // It printed the reference slice: the synopsis and the pointer to omega help --all (site docs walk, sandbox-and-safety.md).
    const before = tree(home) + tree(project);
    for (const flag of ["--help", "-h"]) {
      const own = await help(["permissions", "trust-directory", flag]);
      expect(own, flag).toBe(TRUST_DIRECTORY_HELP);
      for (const line of TRUST_DIRECTORY_OWN_HELP) expect(own, `${flag}: ${line}`).toContain(line);
      expect(own, flag).not.toContain("Every public command: omega help --all");
    }
    const wordFirst = await help(["permissions", "trust-directory", "trusted", "--help"]);
    expect(wordFirst).toContain("omega permissions trust-directory <trusted|reduced> [--json]");
    expect(wordFirst).toContain("Every public command: omega help --all");
    expect(tree(home) + tree(project)).toBe(before);
  });

  it.skipIf(!existsSync(BIN))("the real bin prints `omega permissions trust-directory`'s own help and writes no file", () => {
    for (const flag of ["--help", "-h"]) {
      const result = spawnSync(process.execPath, [BIN, "permissions", "trust-directory", flag], {
        cwd: project,
        env: { PATH: process.env["PATH"] ?? "", HOME: home, CI: "1" },
        encoding: "utf8",
        timeout: 30_000
      });
      expect(result.status, `${flag}: ${result.stderr}`).toBe(0);
      expect(result.stdout, flag).toBe(TRUST_DIRECTORY_HELP);
      expect(result.stderr, flag).toBe("");
    }
    expect(tree(home) + tree(project)).toBe("");
  }, 60_000);

  it.skipIf(!existsSync(BIN))("the real bin prints `omega learn loop`'s own help, and runs nothing for a flag before --help", () => {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [BIN, "learn", "loop", ...args], {
        cwd: project,
        env: { PATH: process.env["PATH"] ?? "", HOME: home, CI: "1" },
        encoding: "utf8",
        timeout: 30_000
      });
    const own = run("--help");
    expect(own.status, own.stderr).toBe(0);
    // The loop scores a supplied candidate against the base model, calling both unless --outputs is given, so its
    // help no longer says it never calls a real model; this sentence is on the loop's own page and not in the reference.
    expect(own.stdout).toContain("This command does not train the candidate.");
    expect(own.stdout).not.toContain("see omega learn loop --help for all flags");
    const retention = run("retention", "--help");
    expect(retention.status, retention.stderr).toBe(0);
    expect(retention.stdout).toContain("omega learn loop retention --receipts <receipts.json>");
    const flagFirst = run("--dataset", path.join(project, "no-such-store.json"), "--help");
    expect(flagFirst.status, flagFirst.stderr).toBe(0);
    expect(flagFirst.stdout).not.toContain("error:");
    expect(tree(home) + tree(project)).toBe("");
  }, 120_000);

  const destructive: ReadonlyArray<readonly string[]> = [
    ["workflow", "approve"],
    ["memory", "delete"],
    ["memory", "link", "delete"],
    ["agent-mailbox", "close"],
    ["account", "logout"]
  ];
  it.skipIf(!existsSync(BIN))("the real bin prints help instead of acting for %s", () => {
    for (const parts of destructive) {
      const result = spawnSync(process.execPath, [BIN, ...parts, "--help"], {
        cwd: project,
        env: { PATH: process.env["PATH"] ?? "", HOME: home, CI: "1" },
        encoding: "utf8",
        timeout: 30_000
      });
      expect(result.status, `${parts.join(" ")}: ${result.stderr}`).toBe(0);
      expect(result.stdout).toContain(parts[parts.length - 1]);
      expect(tree(home) + tree(project)).toBe("");
    }
  }, 120_000);

  it("`omega init newdir --help` prints init's own help, as `omega init -h` does, and writes nothing", async () => {
    // It printed the reference slice, with no example and the pointer to omega help --all.
    const before = tree(home) + tree(project);
    for (const argv of [["init", "-h"], ["init", "newdir", "--help"], ["init", "newdir", "-h"], ["init", "my-agent", "--help"]]) {
      const page = await help(argv);
      expect(page, argv.join(" ")).toContain("omega init [dir]");
      expect(page, argv.join(" ")).toContain("Example: omega init demo --model echo");
      expect(page, argv.join(" ")).not.toContain("Every public command: omega help --all");
    }
    expect(existsSync(path.join(project, "newdir"))).toBe(false);
    expect(existsSync(path.join(project, "my-agent"))).toBe(false);
    expect(tree(home) + tree(project)).toBe(before);
  });
});

describe("resolveSubcommandHelp: a top-level command with a positional", () => {
  const reference = [
    "  omega init [dir] [--model echo] [--force] [--json]",
    "  omega init my-agent [--name \"My Agent\"] [--model echo] [--json]",
    "  omega runs get <id> [--json]",
    "  omega serve [--project <dir>] [--port 8080]",
    "  omega serve token [--file <path>] [--json]"
  ].join("\n");

  it("leaves `omega init <dir> --help` to init's own help, which answers --help anywhere", () => {
    expect(resolveSubcommandHelp(["init", "newdir", "--help"], reference)).toBeUndefined();
    expect(resolveSubcommandHelp(["init", "newdir", "-h"], reference)).toBeUndefined();
    expect(resolveSubcommandHelp(["init", "newdir", "--model", "echo", "--help"], reference)).toBeUndefined();
    expect(resolveSubcommandHelp(["init", "--help"], reference)).toBeUndefined();
    // The reference documents `omega init my-agent ...` as an example line, so "init my-agent" reads as a depth-2 path.
    expect(resolveSubcommandHelp(["init", "my-agent", "--help"], reference)).toBeUndefined();
    expect(resolveSubcommandHelp(["init", "my-agent", "-h"], reference)).toBeUndefined();
  });

  it("answers a depth-2 path with a positional with its own sub-command slice", () => {
    expect(resolveSubcommandHelp(["runs", "get", "r1", "--help"], reference)).toEqual({
      invoked: ["runs", "get", "r1"],
      documented: ["runs", "get"]
    });
  });

  it("answers any other top-level command with a positional with its reference slice", () => {
    expect(resolveSubcommandHelp(["serve", "start", "--help"], reference)).toEqual({
      invoked: ["serve", "start"],
      documented: ["serve"]
    });
  });
});

describe("unified single usage definitions and missing flags across families", () => {
  it("keeps framework, workflow, prompt, personal, memory put, and society run usage lines unified with all flags", async () => {
    const { FRAMEWORK_COMMANDS, PERSONAL_COMMANDS, PROMPT_COMMANDS, WORKFLOW_COMMANDS } = await import("./family-command-lines.js");
    const { renderUsageLine } = await import("./cli-option-table.js");
    const { MEMORY_PUT_USAGE } = await import("./memory-put-usage.js");
    const { SOCIETY_RUN_USAGE } = await import("./society-command.js");
    const { completeReference } = await import("./complete-reference.test-helper.js");
    const full = completeReference();

    // Framework: single inventory includes --require-integrity and all bundle flags.
    const fwBundle = FRAMEWORK_COMMANDS.lines.find((l) => l.usage.startsWith("omega framework bundle "))!.usage;
    for (const flag of ["--id", "--name", "--description", "--version", "--case-id", "--case-input", "--expected-output-contains", "--team-protocol"]) {
      expect(fwBundle).toContain(flag);
    }
    const fwStatus = FRAMEWORK_COMMANDS.lines.find((l) => l.usage.startsWith("omega framework status "))!.usage;
    expect(fwStatus).toContain("--require-integrity");
    for (const line of FRAMEWORK_COMMANDS.lines) expect(full).toContain(line.usage);

    // Workflow: run & eval carry model/provider/spec/supersteps/tag flags in both workflow --help and reference.
    const wfEval = WORKFLOW_COMMANDS.lines.find((l) => l.usage.startsWith("omega workflow eval "))!.usage;
    for (const flag of ["--spec", "--provider", "--backend", "--model", "--max-turns", "--max-supersteps", "--tag", "--author", "--label", "--force-new-version"]) {
      expect(wfEval).toContain(flag);
    }
    for (const line of WORKFLOW_COMMANDS.lines) expect(full).toContain(line.usage);

    // Prompt: single inventory covers all 8 subcommands & flags.
    const promptVersion = PROMPT_COMMANDS.lines.find((l) => l.usage.startsWith("omega prompt version "))!.usage;
    for (const flag of ["--template-file", "--role", "--model", "--label", "--author-id", "--previous-version-id", "--variable", "--metadata"]) {
      expect(promptVersion).toContain(flag);
    }
    for (const line of PROMPT_COMMANDS.lines) expect(full).toContain(line.usage);

    // Personal: single inventory covers health/recover/status/stop and service cleanup with --id, --stale-ms, --no-probe, --require-service, --reason, and service path flags.
    const personalHealth = PERSONAL_COMMANDS.lines.find((l) => l.usage.startsWith("omega personal health "))!.usage;
    for (const flag of ["--id", "--stale-ms", "--no-probe", "--require-service"]) expect(personalHealth).toContain(flag);
    const personalStop = PERSONAL_COMMANDS.lines.find((l) => l.usage.startsWith("omega personal stop "))!.usage;
    expect(personalStop).toContain("--reason");
    for (const line of PERSONAL_COMMANDS.lines) expect(full).toContain(line.usage);

    // Memory put & society run supplements derive from single definitions.
    const memPutUsage = renderUsageLine(MEMORY_PUT_USAGE);
    for (const flag of ["--org-id", "--provenance-source", "--provenance-note", "--no-write-gate", "--no-redact-pii"]) {
      expect(memPutUsage).toContain(flag);
    }
    expect(full).toContain(memPutUsage);
    expect(SOCIETY_RUN_USAGE).toContain("--sandbox <auto|local|docker>");
    expect(SOCIETY_RUN_USAGE).toContain("--docker-image <image>");
    expect(full).toContain(SOCIETY_RUN_USAGE);
  });
});
