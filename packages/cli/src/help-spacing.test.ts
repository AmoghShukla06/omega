import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { renderOptionList } from "./cli-option-table.js";
import { wrapHelpLine } from "./help-public.js";

/**
 * A usage line whose description runs into its last option (`omega login <vendor> --api-key [--key <v>] store a
 * model API key`) reads as if "store" were an argument. Every help line that shows a command and a description
 * puts at least two spaces between them.
 *
 * The check: drop quoted strings, then bracketed, parenthesised, angled and braced groups; skip `omega` and the
 * command words after it; then two plain words in a row, joined by single spaces, are a description that is
 * glued to the usage (an option's value is one token: `--policy release`, `--spec omega.agent.json`).
 * Prose lines are indented more than a usage line, so only lines indented up to four spaces are read.
 */
export function gluedDescription(line: string): string | undefined {
  const match = /^( {1,4})omega (.*)$/u.exec(line);
  if (match === null) {
    return undefined;
  }
  let usage = match[2]!.split(/\s{2,}/u)[0]!.replace(/"[^"]*"|'[^']*'/gu, "§");
  for (let previous = ""; previous !== usage; ) {
    previous = usage;
    usage = usage.replace(/\[[^[\]]*\]|\([^()]*\)|<[^<>]*>|\{[^{}]*\}/gu, "§");
  }
  for (const alt of usage.split(/ \| (?=omega )/u)) {
    const tokens = alt.replace(/^omega /u, "").split(" ");
    let index = 0;
    while (index < tokens.length && /^[a-z][a-z0-9-]*$/u.test(tokens[index]!)) {
      index += 1;
    }
    let run = 0;
    for (const token of tokens.slice(index)) {
      run = /^(?:[A-Za-z][a-z]*[,.;:]?|[A-Z]+)$/u.test(token) ? run + 1 : 0;
      if (run >= 2) {
        return line;
      }
    }
  }
  return undefined;
}

/**
 * An option-table row (`  --flag <v>   what it does`, two spaces in) whose description ran into its option when the
 * line was folded: `  --forge-tools Enable ...`. A folded row is a long one, so only rows over 120 columns are read;
 * prose that opens with an option is indented further, or not at all.
 */
export function collapsedOptionRow(line: string): string | undefined {
  return /^ {2}--?[A-Za-z0-9]/u.test(line) && line.length > 120 && !/\S\s{2,}\S/u.test(line.trim()) ? line : undefined;
}

/**
 * An option row of any length whose description starts one space after the option and its value:
 * `  --cost-budget-usd <n> Advisory ...`, `    --kind <semantic|procedural|episodic> Record kind.` (the option-table
 * renderer padded a label one short of its 38-column cap to a single space).
 */
export function gluedOptionRow(line: string): string | undefined {
  const value = String.raw`(?:<[^<>]*>|\[[^[\]]*\]|"[^"]*"|[a-z0-9][\w.|/:-]*)`;
  const row = new RegExp(String.raw`^ {2,4}--?[A-Za-z0-9][\w-]*(?:, --?[A-Za-z0-9][\w-]*)*(?: ${value})? [A-Z][a-z]+(?:[ ,.;:]|$)`, "u");
  return row.test(line) ? line : undefined;
}

describe("the glued-description check", () => {
  it("finds a description that runs into the usage, and passes aligned or value-taking lines", () => {
    expect(gluedDescription("  omega login <vendor> --api-key [--key <v>] store a model API key")).toBeDefined();
    expect(gluedDescription("  omega plugins add <dir> [--yes] [--json] install from a directory")).toBeDefined();
    for (const line of [
      "  omega login <vendor> --api-key         store a model API key (or pass --key <v>)",
      "  omega setup                            connect a model (guided first-run)",
      '  omega run --spec omega.agent.json --input "do the thing" [options]',
      "  omega gateway --platform telegram --allow <userId> [--allow <userId>…]",
      "  omega login [claude|anthropic|openai] [--api-key | --reuse | --oauth] [--key <value>]",
      "  omega login claude --oauth | omega login --reuse",
      "       omega simulate keep no result store, so save their --json output to a file.",
      "omega — terminal-first agent framework"
    ]) {
      expect(gluedDescription(line), line).toBeUndefined();
    }
  });

  it("finds an option row of any length whose description is one space from its option", () => {
    expect(gluedOptionRow("  --cost-budget-usd <n> Advisory chat sentinel USD budget; warnings are visible.")).toBeDefined();
    expect(gluedOptionRow("    --kind <semantic|procedural|episodic> Record kind.")).toBeDefined();
    expect(gluedOptionRow("  --json Print JSON.")).toBeDefined();
    for (const line of [
      "  --cost-budget-usd <n>  Advisory chat sentinel USD budget.",
      "    --kind <semantic|procedural|episodic>  Record kind.",
      "  --backend <b>        Model backend. Run `/models --json` for the no-secret catalog.",
      "  --policy release|enterprise [--json]",
      "  omega chat [--backend <backend>] Start"
    ]) {
      expect(gluedOptionRow(line), line).toBeUndefined();
    }
  });

  it("the option table keeps two spaces after a label one short of its column cap", () => {
    const rows = renderOptionList({
      command: "omega x",
      summary: "x",
      options: [{ flag: "--kind", value: "<semantic|procedural|episodic>", summary: "Record kind." }, { flag: "--json", summary: "JSON." }]
    });
    expect(rows[0]).toMatch(/^ {2}--kind <semantic\|procedural\|episodic> {2}Record kind\.$/u);
    expect(rows.map(gluedOptionRow).filter(Boolean)).toEqual([]);
  });

  it("folding a long option row keeps its gap and continues under its description column", () => {
    const row = `  --forge-tools        Enable test-gated runtime tool creation. ${"Opt-in words that run long ".repeat(8)}end.`;
    const pieces = wrapHelpLine(row);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces[0]).toMatch(/^ {2}--forge-tools {8}Enable test-gated/u);
    for (const piece of pieces.slice(1)) expect(piece).toMatch(/^ {23}\S/u);
    expect(pieces.map(collapsedOptionRow).filter(Boolean)).toEqual([]);
    // A long choice list in the option stays one token (memory put's --provenance-source).
    const choices = `<runtime|learning|tool|conversation|user|unified-mind|import|society|unknown>`;
    expect(wrapHelpLine(`    --provenance-source ${choices}  ${"Subsystem that minted this write. ".repeat(4)}`)[0]).toContain(choices);
    // An option name too long to leave a description column continues four spaces in.
    const [, next] = wrapHelpLine(`  --${"x".repeat(130)}  ${"word ".repeat(30)}`);
    expect(next).toMatch(/^ {6}word/u);
  });

  it("folding a long usage line keeps two spaces before its description", () => {
    const vendors = Array.from({ length: 30 }, (_, index) => `vendor-${index}`).join(", ");
    const [first] = wrapHelpLine(`  omega login <vendor> --api-key [--key <value>]  store a model API key (vendors: ${vendors})`);
    expect(first).toMatch(/^ {2}omega login <vendor> --api-key \[--key <value>\] {2}store a model API key/u);
    expect(gluedDescription(first!)).toBeUndefined();
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "dist", "index.js");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-help-spacing-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const run = (args: readonly string[]): Promise<string> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: scratch,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("close", () => resolve(stdout));
  });

describe.skipIf(!existsSync(bin))("every help page of the built CLI spaces each command and option from its description", () => {
  it("omega help, --help, help --all, help --internal and every family's --help", async () => {
    const internal = await run(["help", "--internal"]);
    const families = [...new Set(internal.split("\n").flatMap((line) => /^\s+omega ([a-z][a-z0-9-]*)/u.exec(line)?.[1] ?? []))];
    expect(families.length).toBeGreaterThan(40);
    const pages: [string, readonly string[]][] = [
      ["help", ["help"]],
      ["--help", ["--help"]],
      ["help --all", ["help", "--all"]],
      ["help --internal", ["help", "--internal"]],
      ...families.map((family): [string, readonly string[]] => [`${family} --help`, [family, "--help"]])
    ];
    const glued: string[] = [];
    for (let start = 0; start < pages.length; start += 8) {
      const batch = pages.slice(start, start + 8);
      const outputs = await Promise.all(batch.map(([, args]) => run(args)));
      outputs.forEach((output, index) => {
        expect(output.trim().length, batch[index]![0]).toBeGreaterThan(0);
        for (const line of output.split("\n")) {
          if (gluedDescription(line) !== undefined || collapsedOptionRow(line) !== undefined || gluedOptionRow(line) !== undefined) {
            glued.push(`omega ${batch[index]![0]}: ${line}`);
          }
        }
      });
    }
    expect(glued).toEqual([]);
  }, 300_000);
});
