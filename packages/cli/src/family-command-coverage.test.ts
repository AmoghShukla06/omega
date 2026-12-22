import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { FAMILY_COMMAND_INVENTORIES } from "./family-command-lines.js";
import { main } from "./index.js";
import { completeReference } from "./complete-reference.test-helper.js";

/**
 * The complete reference is `omega help --internal` (it was `help --all` until help-public.ts split the
 * public commands out). It
 * CALLS ITSELF "the complete command reference". This test keeps the THIRTEEN
 * families below in step with it (OMEGA-QA-021 / QA-0143).
 *
 * It does not make the reference complete, and an earlier version of this comment said it did. The
 * check runs in one direction — every INVENTORY line reaches both surfaces — so a command in no
 * inventory is invisible here and missing from `help --all` at the same time; that is how `omega
 * memory put` and `omega workflow communication-policy evolve-protocol` survived it (GATE-RW-206).
 * `family-help-coverage.test.ts` is the guard that runs the other direction, with no inventory in
 * the loop.
 *
 * The defect was structural, not a typo: `help --all` carried its own hand-maintained copy of every
 * family's commands, so it drifted from the family's own `--help` and lost the race. It listed 3 of
 * the 15 `context` subcommands; `permissions reject` appeared in the family help and nowhere in the
 * "complete" reference; `schema` had 8 lines against the family help's 10, and the two had already
 * diverged on a flag (`--result python:passed:3:ref` against
 * `--result python:passed:3:python-unittest`).
 *
 * Rather than re-synchronise two lists by hand, every family's commands live in ONE inventory
 * (`family-inventories/<family>.ts`) that both surfaces render. This test is the guard: for every
 * registered family it runs the real `omega <family> --help` and the real `omega help --all`, and
 * asserts each inventory line appears in both. A family whose inventory drifts from either surface
 * fails here, and a family added to the aggregator without wiring both surfaces fails here too.
 *
 * In-process against `main()` for the same reason a6's `--help` sweep is: shelling out to
 * `dist/index.js` goes red whenever a build rewrites that directory underneath the run.
 */
describe("help --internal lists every command the family's own help lists (OMEGA-QA-021)", () => {
  let cwd: string;
  let previousCwd: string;
  let home: string;

  beforeAll(() => {
    previousCwd = process.cwd();
    home = mkdtempSync(path.join(tmpdir(), "omega-family-home-"));
    cwd = mkdtempSync(path.join(tmpdir(), "omega-family-cwd-"));
    process.chdir(cwd);
    process.env.HOME = home;
    process.env.OMEGA_HOME = home;
  });

  afterAll(() => {
    process.chdir(previousCwd);
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Run `omega <argv>` in-process and return everything it printed. */
  async function runCli(argv: readonly string[]): Promise<string> {
    let output = "";
    const capture = (chunk: string | Uint8Array): boolean => {
      output += chunk.toString();
      return true;
    };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture);
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await main([...argv]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = previousExitCode;
    }
    return output;
  }

  let fullHelp = "";
  beforeAll(async () => {
    fullHelp = completeReference();
  });

  it("has inventories registered, and each one is non-empty", () => {
    expect(FAMILY_COMMAND_INVENTORIES.length).toBeGreaterThanOrEqual(13);
    for (const inventory of FAMILY_COMMAND_INVENTORIES) {
      expect(inventory.lines.length, `${inventory.family} has no commands`).toBeGreaterThan(0);
    }
  });

  it("registers no family twice", () => {
    const families = FAMILY_COMMAND_INVENTORIES.map((inventory) => inventory.family);
    expect(new Set(families).size).toBe(families.length);
  });

  it.each(FAMILY_COMMAND_INVENTORIES.map((inventory) => [inventory.family, inventory] as const))(
    "`omega help --internal` carries every %s command",
    (family, inventory) => {
      const missing = inventory.lines.filter((line) => !fullHelp.includes(line.usage)).map((line) => line.usage);
      expect(missing, `help --internal omits ${missing.length} ${family} command(s)`).toEqual([]);
    }
  );

  it.each(FAMILY_COMMAND_INVENTORIES.map((inventory) => [inventory.family, inventory] as const))(
    "`omega %s --help` carries every command in its own inventory",
    async (family, inventory) => {
      const familyHelp = await runCli([family, "--help"]);
      const missing = inventory.lines.filter((line) => !familyHelp.includes(line.usage)).map((line) => line.usage);
      expect(missing, `omega ${family} --help omits ${missing.length} of its own command(s)`).toEqual([]);
    },
    30_000
  );

  it("every usage line starts with its own family, so no inventory can borrow another's commands", () => {
    for (const inventory of FAMILY_COMMAND_INVENTORIES) {
      for (const line of inventory.lines) {
        expect(line.usage, `${inventory.family} inventory carries a foreign line`).toMatch(
          new RegExp(`^omega ${inventory.family}(\\s|$)`, "u")
        );
      }
    }
  });
});
