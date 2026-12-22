import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gaiaCommand } from "./gaia-command.js";
import { GaiaDatasetAccessError, fetchGaiaValidationTasks, isGaiaAccessRefusal } from "./gaia-dataset.js";

// No network: every request goes to a mocked fetch. Rows are synthetic, not GAIA content.
function mockFetch(status: number, body: unknown): typeof fetch {
  return (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as typeof fetch;
}

async function captureStreams(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write;
  const writeErr = process.stderr.write;
  process.stdout.write = ((chunk: string) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    const code = await run();
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
}

describe("omega gaia fetch", () => {
  const savedToken = process.env.HF_TOKEN;
  afterEach(() => {
    if (savedToken === undefined) delete process.env.HF_TOKEN;
    else process.env.HF_TOKEN = savedToken;
  });

  it("turns a 401 refusal into the named GaiaDatasetAccessError with the access steps", async () => {
    const refused = mockFetch(401, { error: "The dataset does not exist, or is not accessible without authentication (private or gated)." });
    await expect(fetchGaiaValidationTasks({ token: "hf_test", fetchFn: refused })).rejects.toBeInstanceOf(GaiaDatasetAccessError);
    process.env.HF_TOKEN = "hf_test";
    const { code, stderr } = await captureStreams(() => gaiaCommand(["fetch", "--out", path.join(tmpdir(), "never-written.json")], { fetchFn: refused }));
    expect(code).toBe(1);
    expect(stderr).toContain("GaiaDatasetAccessError: GAIA dataset access refused (HTTP 401)");
    expect(stderr).toContain("https://huggingface.co/datasets/gaia-benchmark/GAIA");
    expect(stderr).toContain("export it as HF_TOKEN");
    expect(stderr).not.toContain("hf_test");
  });

  it("names the missing token before any request", async () => {
    delete process.env.HF_TOKEN;
    let called = false;
    const spy = (async () => { called = true; return new Response("{}"); }) as typeof fetch;
    const { code, stderr } = await captureStreams(() => gaiaCommand(["fetch", "--out", "x.json"], { fetchFn: spy }));
    expect(code).toBe(1);
    expect(called).toBe(false);
    expect(stderr).toContain("GaiaDatasetAccessError: GAIA dataset access needs a Hugging Face token: HF_TOKEN is not set.");
  });

  it("treats 403 and the gated 404 as access refusals, other errors as plain failures", async () => {
    expect(isGaiaAccessRefusal(403, "")).toBe(true);
    expect(isGaiaAccessRefusal(404, "not accessible with the current credentials (private or gated)")).toBe(true);
    expect(isGaiaAccessRefusal(404, "no such config")).toBe(false);
    await expect(fetchGaiaValidationTasks({ token: "t", fetchFn: mockFetch(500, "boom") })).rejects.toThrow(/HTTP 500/);
  });

  it("writes runnable tasks and leaves out questions that need an attached file", async () => {
    const page = {
      num_rows_total: 3,
      rows: [
        { row: { task_id: "a", Question: "Q1?", "Final answer": "1", Level: "1", file_name: "" } },
        { row: { task_id: "b", Question: "Q2?", "Final answer": "2", Level: "2", file_name: "b.xlsx" } },
        { row: { task_id: "c", Question: "Q3?", "Final answer": "3", Level: 3, file_name: "" } }
      ]
    };
    const dir = await mkdtemp(path.join(tmpdir(), "omega-gaia-fetch-"));
    try {
      process.env.HF_TOKEN = "hf_test";
      const out = path.join(dir, "tasks.json");
      const { code, stdout } = await captureStreams(() => gaiaCommand(["fetch", "--out", out], { fetchFn: mockFetch(200, page) }));
      expect(code).toBe(0);
      expect(stdout).toContain("wrote 2 task(s)");
      expect(stdout).toContain("left out 1 that need an attached file");
      expect(JSON.parse(await readFile(out, "utf8"))).toEqual([
        { id: "a", question: "Q1?", gold: "1", level: 1 },
        { id: "c", question: "Q3?", gold: "3", level: 3 }
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
