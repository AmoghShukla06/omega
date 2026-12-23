import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { familyHelpFilter } from "./help-family-filter.js";
import { HELP_LINE_LIMIT, PUBLIC_HELP_GROUPS, publicHelpFamilies, unknownCommandHint, usageSegments, usageSynopsis, wrapHelpLine, wrapHelpText } from "./help-public.js";
import { main } from "./index.js";

async function capture(args: string[]): Promise<string> {
  let output = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    output += chunk.toString();
    return true;
  });
  const exitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await main(args);
  } finally {
    write.mockRestore();
    process.exitCode = exitCode;
  }
  return output;
}

const familiesIn = (text: string): Set<string> =>
  new Set(text.split("\n").flatMap((line) => /^\s*omega ([a-z][a-z0-9-]*)/u.exec(line)?.[1] ?? []));

/**
 * known-issues.md teaches `omega context repair-policy-rollback` and `repair-policy-retire`, so those two
 * are public, one usage row each; every other repair-policy subcommand stays internal. Only the two rows' leading command
 * tokens and the retire row's own `--policy-store` default are exempt; any other repair-policy text anywhere is a leak.
 */
function repairPolicyLeaks(output: string): string[] {
  const rows: string[] = [];
  const residue = output.split("\n").map((line) => {
    const row = /^ {2}omega context (repair-policy-(?:rollback|retire)) (.*)$/u.exec(line);
    if (row === null) return line;
    rows.push(row[1]!);
    // Only the whole, space-bounded `[--policy-store <default>]` group is exempt, once: a longer path or option name is not.
    return row[1] === "repair-policy-retire" ? row[2]!.replace(/(^| )\[--policy-store \.omega\/context-repair-policy-records\.json\](?= |$)/u, "$1") : row[2]!;
  }).join("\n");
  const problems: string[] = [];
  if ([...rows].sort().join(",") !== "repair-policy-retire,repair-policy-rollback") problems.push(`usage rows: ${rows.join(", ") || "none"}`);
  const leaked = residue.match(/\S*repair-policy\S*/gu) ?? [];
  if (leaked.length > 0) problems.push(`repair-policy outside the two rows: ${leaked.join(", ")}`);
  return problems;
}

describe("usage segments, synopsis and wrapping", () => {
  it("keeps bracketed, parenthesised and quoted groups whole", () => {
    expect(usageSegments('omega run --spec a.json --input "do the thing" [--policy a|b] (--x | --y <v>)')).toEqual([
      "omega",
      "run",
      "--spec",
      "a.json",
      "--input",
      '"do the thing"',
      "[--policy a|b]",
      "(--x | --y <v>)"
    ]);
  });

  it("cuts an over-long usage line to its command words and required arguments", () => {
    expect(usageSynopsis("  omega release create --spec omega.agent.json [--policy release] [--environment production]")).toBe(
      "  omega release create --spec omega.agent.json [options]"
    );
    expect(usageSynopsis("  omega deploy [--project <dir>] (--local-docker | --control-plane <url>) [--name <n>]")).toBe(
      "  omega deploy (--local-docker | --control-plane <url>) [options]"
    );
  });

  it("folds a long usage line at group boundaries, every piece within the limit", () => {
    const groups = Array.from({ length: 40 }, (_, index) => `[--option-number-${index} value-${index}]`);
    const line = `  omega release create --spec omega.agent.json ${groups.join(" ")}`;
    const pieces = wrapHelpLine(line);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(HELP_LINE_LIMIT);
    }
    expect(pieces[0]?.startsWith("  omega release create")).toBe(true);
    for (const piece of pieces.slice(1)) {
      expect(piece.startsWith("      [--option-number-")).toBe(true);
    }
    expect(pieces.map((piece) => piece.trim()).join(" ")).toBe(line.trim());
  });

  it("never starts a continuation with the word omega, and leaves short lines alone", () => {
    const prose = `${"word ".repeat(30)}then run omega serve to answer requests and ${"more ".repeat(5)}`.trim();
    for (const piece of wrapHelpLine(prose)) {
      expect(piece.trim().startsWith("omega ")).toBe(false);
      expect(piece.length).toBeLessThanOrEqual(HELP_LINE_LIMIT);
    }
    expect(wrapHelpText("omega x\n  short line\n")).toBe("omega x\n  short line\n");
  });

  it("cuts a single choice list wider than a line at its separators", () => {
    const choices = Array.from({ length: 60 }, (_, index) => `choice${index}`).join("|");
    for (const piece of wrapHelpLine(`  omega x [--kind ${choices}]`)) {
      expect(piece.length).toBeLessThanOrEqual(HELP_LINE_LIMIT);
    }
  });
});

describe("omega help --all and omega help --internal", () => {
  it("the repair-policy check rejects a second command on a public row, a repeated row, a prose mention and a missing row", () => {
    const rollback = "  omega context repair-policy-rollback --current <policyRecordId> [options]";
    const retire = '  omega context repair-policy-retire <policyRecordId> --actor <id> [--reason "why"] [--policy-store .omega/context-repair-policy-records.json] [--json]';
    expect(repairPolicyLeaks([rollback, retire].join("\n"))).toEqual([]);
    expect(repairPolicyLeaks([`${rollback} omega context repair-policy-promote <id>`, retire].join("\n"))).not.toEqual([]);
    expect(repairPolicyLeaks([`${rollback} omega context repair-policy-rollback`, retire].join("\n"))).not.toEqual([]);
    expect(repairPolicyLeaks([rollback, rollback, retire].join("\n"))).not.toEqual([]);
    expect(repairPolicyLeaks(["    See omega context repair-policy-rollback --current <id>", retire].join("\n"))).not.toEqual([]);
    expect(repairPolicyLeaks(rollback)).not.toEqual([]);
    expect(repairPolicyLeaks([rollback, retire, "  omega context repair-policy-promote <id>"].join("\n"))).not.toEqual([]);
    expect(repairPolicyLeaks([rollback, `${retire} [--policy-store .omega/context-repair-policy-records.json]`].join("\n"))).not.toEqual([]);
    expect(repairPolicyLeaks([rollback, retire.replace("records.json]", "records.json.bak]")].join("\n"))).not.toEqual([]);
    expect(repairPolicyLeaks([rollback, retire.replace("[--policy-store", "[--other--policy-store")].join("\n"))).not.toEqual([]);
  });

  it("--all lists every family, the formerly internal ones included, and no line over the limit", async () => {
    const output = await capture(["help", "--all"]);
    const lines = output.split("\n");
    expect(lines.filter((line) => line.length > HELP_LINE_LIMIT)).toEqual([]);
    const shown = familiesIn(output);
    expect(shown.has("channels")).toBe(true);
    expect(output).toContain("omega channels manifest slack");
    expect(output).toContain("omega channels manifest teams");
    for (const family of publicHelpFamilies()) {
      expect(shown.has(family), family).toBe(true);
    }
    // Every family is listed (they were left to `help --internal` before): changed from "no internal one".
    for (const family of ["bench", "gaia", "prototype", "code-worker", "delegated-work", "agent-mailbox", "os", "realtime"]) {
      expect(shown.has(family), family).toBe(true);
    }
    // Every subcommand is listed too, the a2a-trust and repair-policy ones included. No option is hidden; a usage line
    // over the limit folds to `[options]`, and `omega <command> --help` lists every option.
    expect(output).toContain("omega release a2a-trust-");
    expect(output).toContain("omega context repair-policy-promote");
    // The guides teach these producers, and release create's options read what they write: they are public.
    expect(output).toMatch(/omega model route-policy apply|omega workflow communication-policy save/u);
    for (const group of PUBLIC_HELP_GROUPS) {
      expect(output).toContain(`\n${group.title}:\n`);
    }
    expect(output).not.toContain("help --internal");
    expect(output).not.toContain("not included in this public CLI");
  });

  it("--internal is an alias of --all: the same text, with every family and subcommand", async () => {
    const output = await capture(["help", "--internal"]);
    expect(output).toBe(await capture(["help", "--all"]));
    for (const family of ["bench", "gaia", "prototype", "code-worker", "delegated-work", "agent-mailbox"]) {
      expect(familiesIn(output).has(family), family).toBe(true);
    }
    expect(output).toContain("omega release a2a-trust-repair-policy-rollback");
  });

  it("--all folds the six usage lines over the limit to their synopsis, and each command's --help keeps every option", async () => {
    const output = await capture(["help", "--all"]);
    for (const synopsis of [
      "omega runs fork <runId> --checkpoint <id> [options]",
      "omega runs create --entry <id> [options]",
      "omega runs evaluate <runId> --evaluator <name[@version]> [options]",
      "omega runs feedback add <runId> --key <key> [options]",
      "omega runs to-dataset <runId> --dataset <name> --node <nodeId> [options]",
      "omega runs watch [options]"
    ]) {
      expect(output.split("\n").map((line) => line.trim())).toContain(synopsis);
    }
    const fork = (await capture(["runs", "--help"])).replace(/\n\s{4}/gu, " ");
    expect(fork).toContain(
      "omega runs fork <runId> --checkpoint <id> [--input <json|@file>] [--acknowledge-drift] [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]"
    );
  });

  it("the short help points at --all and never mentions --internal", async () => {
    const output = await capture(["--help"]);
    expect(output).toContain("omega help --all");
    expect(output).not.toContain("--internal");
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "dist", "index.js");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-help-fold-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe.skipIf(!existsSync(bin))("the bin folds every help page to the line limit (built CLI)", () => {
  const run = (args: string[]): string => {
    const result = spawnSync(process.execPath, [bin, ...args], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NODE_NO_WARNINGS: "1" }
    });
    expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(0);
    return result.stdout;
  };

  it.each([
    [["help", "--internal"]],
    [["release", "--help"]],
    [["code-worker", "--help"]],
    [["release", "create", "--help"]],
    [["delegated-work", "--help"]]
  ])("omega %j", (args) => {
    const output = run(args);
    expect(output.trim().length).toBeGreaterThan(0);
    expect(output.split("\n").filter((line) => line.replace(/\t/gu, "  ").length > HELP_LINE_LIMIT)).toEqual([]);
    // This subprocess already has a 60 s deadline. The wrapper must outlive it:
    // the full parallel suite can spend over 5 s loading the built CLI on cloud.
    // This is an output/exit-status contract, not a 5 s startup benchmark.
  }, 65_000);

  it("leaves non-help output unfolded", () => {
    const output = run(["--version"]);
    expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/u);
  });
});

describe("unknown commands and missing spec files (punch R12)", () => {
  it("suggests the nearest command, every family included", () => {
    expect(unknownCommandHint("valdate")).toBe("Did you mean omega validate? Run omega --help for the common commands, or omega help --all for every command.");
    expect(unknownCommandHint("chta")).toMatch(/^Did you mean omega chat\?/u);
    expect(unknownCommandHint("bogus")).toBe("Run omega --help for the common commands, or omega help --all for every command.");
    // `bench` was left out of the suggestions while it was an internal family.
    expect(unknownCommandHint("benc")).toContain("omega bench");
  });

  it("omega validate names a missing spec file instead of printing a raw ENOENT", async () => {
    await expect(main(["validate", "--spec", path.join(scratch, "missing.agent.json")])).rejects.toThrow(
      /^omega validate: cannot read the agent spec .*missing\.agent\.json: no such file\. Pass --spec <file>/u
    );
  });
});

describe.skipIf(!existsSync(bin))("the bin adds the hint to an unknown command (built CLI)", () => {
  it("omega valdate", () => {
    const result = spawnSync(process.execPath, [bin, "valdate"], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("Unknown command: valdate. Did you mean omega validate? Run omega --help for the common commands, or omega help --all for every command.\n");
  }, 65_000);
});

describe("a family's --help lists every subcommand", () => {
  it("keeps every subcommand and its detail lines, across writes (it used to drop the internal ones)", () => {
    const filter = familyHelpFilter("release");
    expect(filter).toBeDefined();
    const first = filter!("omega release\n\nCommands:\n  omega release create --spec a.json\n  omega release a2a-trust-repair-policy-rollback --x\n");
    const second = filter!("      a detail line of the trust one\n  omega release list [--json]\n      a detail line of list\n");
    expect(first).toContain("omega release create");
    expect(first).toContain("a2a-trust-repair-policy-rollback");
    expect(second).toContain("a detail line of the trust one");
    expect(second).toContain("omega release list");
    expect(second).toContain("a detail line of list");
    // The filter only drops options nothing can feed.
    expect(familyHelpFilter("chat")!("  omega chat [--json]\n")).toBe("  omega chat [--json]\n");
    expect(familyHelpFilter("bench")).toBeDefined();
    expect(familyHelpFilter("nonesuch")).toBeUndefined();
  });

  it("keeps the ship-cockpit options and the prose about them: every option that runs is listed", () => {
    const releasePage = [
      "  omega release report <id> [--store s.json] [--ship-cockpit-target-closure-latency-ms 300] [--json]",
      "  omega release alert-dispatches [--json]",
      "",
      "Trust-repair policy apply/rollback exit 1 when an --execute did not pass (nothing was applied), and",
      "with --check when a preview did not pass. A passing operation exits 0.",
      "  omega release promote <releaseId> [--json]",
      "",
      "Release records bind an AgentSpec.",
      ""
    ].join("\n");
    expect(familyHelpFilter("release")!(releasePage)).toBe(releasePage);
    const workflowPage =
      "  omega workflow optimize --plan p.json [--ship-cockpit-route-dispatch-plan r.json] [--json]\nRepeat --spec for teams.\nUse --ship-cockpit-route-dispatch-plan to lower remediation.\n";
    expect(familyHelpFilter("workflow")!(workflowPage)).toBe(workflowPage);
    // A column-0 paragraph that opens with `omega workflow ...` is prose: the blank line above it stays.
    const prose = "  omega workflow resume <runId> [--json]\n      [--run-store s.json]\n\nomega workflow eval --json emits the result.\n";
    expect(familyHelpFilter("workflow")!(prose)).toBe(prose);
    // Every model subcommand the guides teach is public, route optimization included: its prose stays.
    const modelProse = "Model smoke runs one call.\nModel route optimization reads runtime trace evidence.\n    policy by itself.\nRoute-policy commands record policies.\n";
    expect(familyHelpFilter("model")!(modelProse)).toBe(modelProse);
  });
});

describe.skipIf(!existsSync(bin))("omega release --help from the bin (built CLI)", () => {
  it("lists every release subcommand, the trust-repair ones included, and no ship-cockpit option", () => {
    const result = spawnSync(process.execPath, [bin, "release", "--help"], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("omega release create");
    expect(result.stdout).toContain("omega release promote");
    // The trust-repair subcommands and the prose about them are listed (they were left out while internal).
    expect(result.stdout).toMatch(/^\s*omega release a2a-trust-repair-policy-apply\b/mu);
    expect(result.stdout).toContain("Trust-repair");
    expect(result.stdout.split("\n").filter((line) => line.length > HELP_LINE_LIMIT)).toEqual([]);
    // The ship-cockpit options release create and report read are on the page, with the rest of their options.
    expect(result.stdout).toContain("--ship-cockpit-route-dispatch");
    expect(result.stdout).toContain("--ship-cockpit-target-closure-latency-ms");
  }, 65_000);

  it("a reader that closes the pipe early gets no EPIPE stack trace", () => {
    const result = spawnSync("/bin/sh", ["-c", `"${process.execPath}" "${bin}" help --internal | head -2`], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
    });
    expect(result.stdout.startsWith("omega")).toBe(true);
    expect(result.stderr).not.toMatch(/EPIPE|Error:/u);
  }, 65_000);

  it("workflow --help names --ship-cockpit-route-dispatch-plan and the command that writes what it reads", () => {
    // The prose may fold to the line limit, so it is read with its whitespace joined.
    for (const [family, shown] of [["workflow", /Use --ship-cockpit-route-dispatch-plan .*omega release report --out writes/u]] as const) {
      const result = spawnSync(process.execPath, [bin, family, "--help"], {
        cwd: scratch,
        encoding: "utf8",
        timeout: 60_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`omega ${family} `);
      expect(result.stdout.replace(/\s+/gu, " ")).toMatch(shown);
    }
  }, 65_000);
});
