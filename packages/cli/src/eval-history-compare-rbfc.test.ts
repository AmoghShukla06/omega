import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileEvalRegistry, type AgentSpec, type EvalSuite, type EvalSuiteResult } from "@omega/core";
import { evalHistoryCommand } from "./eval-history-command.js";
import { parseJunitXml } from "./junit-xml.test-helper.js";

type CaseResult = EvalSuiteResult["caseResults"][number];

const agent: AgentSpec = { id: "compare-rbfc-agent", name: "Compare review", instructions: "Answer.", model: "echo" };
const gate = "--fail-on-regression";
const artifacts = fileURLToPath(new URL("../../../.omega/", import.meta.url));
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  await mkdir(artifacts, { recursive: true });
  const dir = await mkdtemp(path.join(artifacts, "eval-compare-rbfc-"));
  dirs.push(dir);
  return dir;
}

/** One judged result: passed or failed on the `status-check` judge, with an optional run error. */
function judged(side: string, index: number, id: string, passed: boolean, error?: string): CaseResult {
  const runId = `run-${side}-${index}`;
  const traceId = `trace-${side}-${index}`;
  const judge = { id: "status-check", kind: "output.contains", weight: 1, required: true } as const;
  return {
    id, input: id, passed, score: passed ? 1 : 0, runId, traceId,
    ...(error !== undefined ? { error } : {}),
    output: { id: runId, traceId, agentId: agent.id, sessionId: side, content: "answer", messages: [], toolResults: [], learningItems: [], memoriesWritten: [] },
    judgeSpecs: [{ ...judge, params: { text: "status" } }],
    judgeResults: [{ ...judge, passed, score: passed ? 1 : 0, reason: passed ? "found status" : "expected a status" }],
    traceEvents: []
  };
}

/** A stored conversation case: its turns as given, and no top-level `error` (as a store can hold it). */
function conversation(side: string, index: number, turns: ReadonlyArray<{ readonly passed: boolean; readonly error?: string }>): CaseResult {
  const turnResults = turns.map((turn, position) => ({ ...judged(side, index * 10 + position, "talk", turn.passed, turn.error), turn: position + 1 }));
  return { ...judged(side, index, "talk", turns.every((turn) => turn.passed)), turnResults };
}

async function fixture(left: CaseResult[], right: CaseResult[]) {
  const dir = await workspace();
  const file = path.join(dir, "evals.json");
  const registry = new FileEvalRegistry(file);
  async function record(rows: CaseResult[]) {
    const suite: EvalSuite = { id: "compare-rbfc-suite", cases: [...new Set(rows.map((row) => row.id))].map((id) => ({ id, input: id })) };
    const passedCases = rows.filter((row) => row.passed).length;
    const result: EvalSuiteResult = {
      id: suite.id, passed: passedCases === rows.length, passedCases, failedCases: rows.length - passedCases,
      score: rows.reduce((total, row) => total + row.score, 0) / rows.length, caseResults: rows
    };
    const suiteRecord = await registry.saveSuite({ suite });
    return registry.recordRun({ suite, suiteRecord, agent, result });
  }
  const a = await record(left);
  const b = await record(right);
  return { dir, file, a, b };
}

async function history(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  try {
    const io = { stdout: (chunk: string) => { stdout += chunk; }, stderr: (chunk: string) => { stderr += chunk; } };
    const code = await evalHistoryCommand(args, io);
    return { code, stdout, stderr };
  } finally {
    write.mockRestore();
  }
}

describe("omega eval runs compare review findings", () => {
  it("pairs duplicate case ids by position, so a regression in the first of two cases named alike reads regressed", async () => {
    const { file, a, b } = await fixture(
      [judged("a", 0, "dup", true), judged("a", 1, "dup", true)],
      [judged("b", 0, "dup", false), judged("b", 1, "dup", true)]
    );
    const gated = await history("runs", "compare", a.id, b.id, "--eval-store", file, gate, "--json");
    expect(gated.code).toBe(1);
    const result = JSON.parse(gated.stdout) as { counts: Record<string, number>; cases: Array<{ id: string; change: string }> };
    expect(result.counts).toMatchObject({ regressed: 1 });
    const pairs = result.cases.filter((entry) => entry.id === "dup");
    expect(pairs).toHaveLength(2);
    expect(pairs[0]!.change).toBe("regressed");
    const text = await history("runs", "compare", a.id, b.id, "--eval-store", file);
    expect(text.stdout).toContain("dup  A PASS score 1  B FAIL score 0  regressed\n");
    expect(text.stdout).toContain("regressed: 1, score changed: 0");
  });

  it("reads a stored conversation whose turn errored, with no top-level error, as errored and not regressed", async () => {
    const { file, a, b } = await fixture(
      [conversation("a", 0, [{ passed: true }, { passed: true }])],
      [conversation("b", 0, [{ passed: true }, { passed: false, error: "Model provider stand-in failed: 500" }])]
    );
    const gated = await history("runs", "compare", a.id, b.id, "--eval-store", file, gate, "--json");
    expect(gated.code).toBe(3);
    const result = JSON.parse(gated.stdout) as { counts: Record<string, number>; cases: Array<{ id: string; change: string }> };
    expect(result.counts).toMatchObject({ regressed: 0, errored: 1 });
    expect(result.cases.map((entry) => [entry.id, entry.change])).toEqual([["talk", "errored"]]);
  });

  it("accepts --junit=<path> and a bare -- before the run ids", async () => {
    const { dir, file, a, b } = await fixture([judged("a", 0, "status", true)], [judged("b", 0, "status", true)]);
    const destination = path.join(dir, "equals.xml");
    const equals = await history("runs", "compare", a.id, b.id, `--eval-store=${file}`, `--junit=${destination}`);
    expect(equals.code).toBe(0);
    expect(equals.stdout).not.toContain("error:");
    expect(parseJunitXml(await readFile(destination, "utf8"))).toMatchObject({ tests: 1, failures: 0, errors: 0 });
    const separated = await history("runs", "compare", "--eval-store", file, "--", a.id, b.id);
    expect(separated.code).toBe(0);
    expect(separated.stdout).toContain(`A ${a.id}`);
    expect(separated.stdout).toContain(`B ${b.id}`);
  });

  it("with --json, writes a JUnit write error to stderr as { code, cause, next } and keeps stdout to the compare JSON", async () => {
    const { dir, file, a, b } = await fixture([judged("a", 0, "status", true)], [judged("b", 0, "status", true)]);
    const { code, stdout, stderr } = await history("runs", "compare", a.id, b.id, "--eval-store", file, gate, "--json", "--junit", dir);
    expect(code).toBe(2);
    expect(stdout).not.toContain("error:");
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(stdout)).toMatchObject({ counts: { regressed: 0 } });
    const refusal = JSON.parse(stderr) as Record<string, unknown>;
    expect(Object.keys(refusal)).toEqual(["code", "cause", "next"]);
    expect(refusal.code).toBe("EVAL_JUNIT_WRITE_FAILED");
    expect(refusal.cause).toContain("--junit could not write");
    expect(typeof refusal.next).toBe("string");
  });
});
