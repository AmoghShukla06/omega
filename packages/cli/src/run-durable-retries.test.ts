import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, Retryable } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { RUN_FLAG_TABLE } from "./strict-flag-tables.js";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";

/**
 * `omega run --durable --retries N --retry-backoff-ms N` stores a run-level retry policy
 * (`DurableRunRetryOptions`) on the record. A queued run's worker applies it; a run started at once waits in this
 * process and dispatches the run again. Every case goes through `main`, so this file loads at any revision.
 */
installNetworkGuard();

/** The record metadata key core stores the retry state under (runs.ts `RETRY_KEY`), read as a literal. */
const RETRY_KEY = "durableRunRetry";

type StoredRun = { id: string; status: string; metadata?: Record<string, unknown> };

describe("omega run --durable --retries and --retry-backoff-ms", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-run-durable-retries-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
    prevExit = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    await writeFile("ok.json", JSON.stringify({ id: "b", name: "B", instructions: "x", model: "echo" }));
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = prevExit;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    const out = vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => ((stdout += c.toString()), true));
    const err = vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => ((stderr += c.toString()), true));
    const { main } = await import("./index.js");
    try {
      await main(args);
    } catch (error) {
      // The binary's entry point prints a thrown error and exits 1; in-process that is the throw.
      stderr += String(error);
      process.exitCode = 1;
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    const code = process.exitCode === undefined ? 0 : Number(process.exitCode);
    process.exitCode = undefined;
    return { code, stdout, stderr };
  }

  async function onlyRun(): Promise<StoredRun> {
    const runs = JSON.parse(await readStoreFile("runs.json")) as StoredRun[];
    expect(runs).toHaveLength(1);
    return runs[0]!;
  }

  it("(a) --queued --retries 2 --retry-backoff-ms 250 stores maxAttempts 3, backoffMs 250, attempt 1 on a queued record", async () => {
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--queued", "--retries", "2", "--retry-backoff-ms", "250", "--run-store", "runs.json"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/Durable run: durable_run_/);
    const record = await onlyRun();
    expect(record.status).toBe("queued");
    expect(record.metadata !== undefined && Object.hasOwn(record.metadata, RETRY_KEY)).toBe(true);
    expect(record.metadata![RETRY_KEY]).toMatchObject({ maxAttempts: 3, backoffMs: 250, attempt: 1 });
  });

  it("(b) a run started at once with --retries 1 waits in this process after a retryable failure and succeeds at attempt 2", async () => {
    const spy = vi.spyOn(OmegaRuntime.prototype, "run").mockRejectedValueOnce(new Retryable("transient"));
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--retries", "1", "--retry-backoff-ms", "0", "--run-store", "runs.json"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Echo: hi");
    expect(run.stdout).toMatch(/Durable run: durable_run_/);
    expect(spy).toHaveBeenCalledTimes(2);
    const record = await onlyRun();
    expect(record.status).toBe("succeeded");
    expect(record.metadata?.[RETRY_KEY]).toMatchObject({ attempt: 2, maxAttempts: 2 });
  });

  /**
   * Adversary case 9: each refusal exits 2, prints one `omega run:` line (the exact text run-durable-options.ts writes,
   * or the strict parser's for an empty value), runs nothing and writes no run store file.
   */
  const refusals: ReadonlyArray<{ readonly name: string; readonly args: readonly string[]; readonly line: string }> = [
    { name: "--retries -1", args: ["--durable", "--retries", "-1"], line: "omega run: --retries takes a whole number of further attempts, 0 or more (got -1)." },
    { name: "--retries 1.5", args: ["--durable", "--retries", "1.5"], line: "omega run: --retries takes a whole number of further attempts, 0 or more (got 1.5)." },
    { name: "--retries 3abc", args: ["--durable", "--retries", "3abc"], line: "omega run: --retries takes a whole number of further attempts, 0 or more (got 3abc)." },
    { name: "--retries with an empty value", args: ["--durable", "--retries", ""], line: "omega run: --retries needs a value." },
    { name: "--retries 1e3", args: ["--durable", "--retries", "1e3"], line: "omega run: --retries takes a whole number of further attempts, 0 or more (got 1e3)." },
    { name: "--retries 9007199254740993", args: ["--durable", "--retries", "9007199254740993"], line: "omega run: --retries takes a whole number of further attempts, 0 or more (got 9007199254740993)." },
    { name: "--retries +1", args: ["--durable", "--retries", "+1"], line: "omega run: --retries takes a whole number of further attempts, 0 or more (got +1)." },
    { name: "--retries without --durable", args: ["--retries", "1"], line: "omega run: --retries needs --durable." },
    { name: "--retry-backoff-ms without --retries", args: ["--durable", "--retry-backoff-ms", "10"], line: "omega run: --retry-backoff-ms needs --retries 1 or more." },
    { name: "--retry-backoff-ms with --retries 0", args: ["--durable", "--retries", "0", "--retry-backoff-ms", "10"], line: "omega run: --retry-backoff-ms needs --retries 1 or more." }
  ];

  for (const refusal of refusals) {
    it(`(c) refuses ${refusal.name}: exit 2, one omega run: line naming the flag, nothing run, no run store file`, async () => {
      const runtimeRun = vi.spyOn(OmegaRuntime.prototype, "run");
      const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", ...refusal.args, "--run-store", "runs.json"]);
      expect(run.code).toBe(2);
      const lines = run.stderr.split("\n").filter((line) => line.startsWith("omega run:"));
      expect(lines).toEqual([refusal.line]);
      expect(lines[0]).toMatch(refusal.name.startsWith("--retry-backoff-ms") ? /^omega run: .*--retry-backoff-ms/ : /^omega run: .*--retries/);
      expect(run.stdout).not.toContain("Durable run:");
      expect(run.stdout).not.toContain("Echo: hi");
      expect(runtimeRun).not.toHaveBeenCalled();
      expect(existsSync("runs.json")).toBe(false);
      expect(existsSync(path.join(".omega", "runs.json"))).toBe(false);
    });
  }

  it("(d) --retries 0 --queued stores no retry policy on the record", async () => {
    const run = await runCli(["run", "--spec", "ok.json", "--input", "hi", "--durable", "--queued", "--retries", "0", "--run-store", "runs.json"]);
    expect(run.code).toBe(0);
    const record = await onlyRun();
    expect(record.status).toBe("queued");
    expect(record.metadata !== undefined && Object.hasOwn(record.metadata, RETRY_KEY)).toBe(false);
  });

  it("(e) RUN_FLAG_TABLE lists --retries and --retry-backoff-ms as value flags", () => {
    expect(RUN_FLAG_TABLE.valueFlags).toContain("--retries");
    expect(RUN_FLAG_TABLE.valueFlags).toContain("--retry-backoff-ms");
    expect(RUN_FLAG_TABLE.booleanFlags).not.toContain("--retries");
    expect(RUN_FLAG_TABLE.booleanFlags).not.toContain("--retry-backoff-ms");
  });
});
