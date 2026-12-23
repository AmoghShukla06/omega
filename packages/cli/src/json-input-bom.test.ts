import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isExpectedCliUserError } from "./telemetry/schema.js";

// Keep the real echo provider and runtime, but never export traces from a CLI fixture.
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return { ...actual, teeWithDefaultTraceEgress: <T>(sink: T): T => sink };
});

// Notepad and PowerShell 5 can save JSON with a UTF-8 byte order mark, which JSON.parse refuses.
const withBom = (value: unknown): string =>
  `\uFEFF${JSON.stringify(value, null, 4).replace(/\n/g, "\r\n")}\r\n`;

const agent = { id: "bom-agent", name: "BOM agent", instructions: "Answer.", model: "echo" };
const suite = {
  id: "bom-suite",
  cases: [
    {
      id: "hello",
      input: "hello",
      judges: [{ kind: "output.contains", params: { text: "hello" } }],
    },
  ],
};

describe("JSON files named on the command line", { timeout: 60_000 }, () => {
  let dir: string;
  let previousCwd: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-json-bom-"));
    previousCwd = process.cwd();
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it("omega eval runs a spec and a suite that start with a byte order mark", async () => {
    writeFileSync("omega.agent.json", withBom(agent));
    writeFileSync("omega.eval.json", withBom(suite));
    const result = await runCli(["eval", "--suite", "omega.eval.json", "--json"]);
    expect([result.error, result.code]).toEqual([undefined, 0]);
    expect(result.stdout).toContain("bom-suite");
  });

  it("omega simulate and omega workflow validate read files that start with a byte order mark", async () => {
    const example = (name: string): unknown =>
      JSON.parse(readFileSync(new URL(`../../../examples/${name}`, import.meta.url), "utf8"));
    writeFileSync("omega.agent.json", withBom(agent));
    writeFileSync("scenario.json", withBom(example("omega.simulation.json")));
    writeFileSync("workflow.json", withBom(example("omega.workflow.json")));
    const simulated = await runCli(["simulate", "--scenario", "scenario.json"]);
    expect([simulated.error, simulated.code]).toEqual([undefined, 0]);
    const validated = await runCli(["workflow", "validate", "workflow.json"]);
    expect([validated.error, validated.code]).toEqual([undefined, 0]);
  });

  it("omega optimize --generate reads a plan and its suites that start with a byte order mark", async () => {
    writeFileSync("omega.agent.json", withBom(agent));
    writeFileSync("omega.eval.json", withBom(suite));
    writeFileSync("omega.heldout.json", withBom({ ...suite, id: "bom-held-out" }));
    const plan = {
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["omega.eval.json"],
      heldOutEvalSuites: ["omega.heldout.json"],
    };
    writeFileSync("omega.optimize.json", withBom(plan));
    const bounds = ["--rounds", "1", "--candidates-per-round", "1"];
    const result = await runCli([
      "optimize",
      "--plan",
      "omega.optimize.json",
      "--generate",
      ...bounds,
      "--json",
    ]);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain("bom-held-out");
  });

  it("says where the JSON breaks when Node reports a position", async () => {
    writeFileSync("omega.agent.json", withBom(agent));
    writeFileSync("broken.json", '{"id": "a",}');
    const { error } = await runCli(["eval", "--suite", "broken.json"]);
    expect(error?.message).toMatch(/invalid JSON syntax at position 11\b/);
  });

  it.each([
    ["omega eval", ["eval", "--suite", "broken.json"]],
    ["omega eval", ["eval", "--spec", "broken.json", "--suite", "omega.eval.json"]],
    ["omega simulate", ["simulate", "--scenario", "broken.json"]],
    ["omega simulate", ["simulate", "--spec", "broken.json", "--scenario", "broken.json"]],
    ["omega workflow", ["workflow", "validate", "broken.json"]],
    ["omega contract", ["contract", "--spec", "omega.agent.json", "--diff-from", "broken.json"]],
    [
      "omega contract-policy",
      ["contract", "--spec", "omega.agent.json", "--policy-file", "broken.json"],
    ],
    ["omega delegated-work", ["delegated-work", "dispatch-plan", "broken.json"]],
  ])(
    "%s names an invalid file without quoting it, and does not count it as a crash: %j",
    async (command, args) => {
      writeFileSync("omega.agent.json", withBom(agent));
      writeFileSync("omega.eval.json", withBom(suite));
      writeFileSync("broken.json", "\uFEFFprivate-note: do not echo me");
      const { error } = await runCli(args);
      expect(error?.message).toMatch(
        new RegExp(`^${command}: invalid JSON in broken\\.json: invalid JSON syntax`),
      );
      expect(error?.message).not.toContain("private");
      expect(isExpectedCliUserError(error)).toBe(true);
    },
  );
});

async function runCli(
  args: string[],
): Promise<{ stdout: string; code: number; error: Error | undefined }> {
  let stdout = "";
  let error: Error | undefined;
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(args);
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }
    return { stdout, code: Number(process.exitCode ?? 0), error };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
