import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { mcpCommand } from "./mcp-command.js";
import { WORKER_EXIT_RUN_FAILED } from "./worker-exit-code.js";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";

/**
 * `omega run --durable --no-mcp` saves the mode with the run, so the local `omega worker` that claims it
 * starts no MCP server for it and fails it when its spec names a tool only such a server provides. The harness is the
 * one of run-mcp.test.ts: a one-tool stdio server recorded with `omega mcp add orders ... --trusted`.
 */

/** The metadata key the run record carries for `--no-mcp` (run-mcp.ts `RUN_MCP_MODE_METADATA_KEY`), read as a literal. */
const MODE_KEY = "omegaRunMcpMode";

/** A one-tool stdio MCP server: `lookup` answers "order <id>: shipped". */
const FIXTURE_SERVER = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") {
    respond({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "orders", version: "1" } });
  } else if (message.method === "tools/list") {
    respond({ tools: [{ name: "lookup", description: "Looks up an order.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } }] });
  } else if (message.method === "tools/call") {
    respond({ content: [{ type: "text", text: "order " + message.params.arguments.id + ": shipped" }] });
  } else {
    respond({});
  }
});
`;

type StoredRun = { id: string; status: string; createdAt: string; startedAt?: string; error?: string; metadata?: Record<string, unknown> };

let dir: string;
let env: NodeJS.ProcessEnv;
let spec: string;
let runStore: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-run-durable-no-mcp-"));
  env = { ...process.env, OMEGA_HOME: path.join(dir, "home"), HOME: dir };
  delete env.OMEGA_PROFILE;
  const server = path.join(dir, "server.mjs");
  await writeFile(server, FIXTURE_SERVER, "utf8");
  const added = await mcpCommand(["add", "orders", process.execPath, server, "--trusted"], { env, cwd: dir, stdout: () => {} });
  expect(added).toBe(0);
  spec = path.join(dir, "agent.json");
  runStore = path.join(dir, "runs.json");
  await writeFile(spec, JSON.stringify({ id: "support", name: "Support", instructions: "Answer.", model: "echo", tools: ["orders_lookup"] }), "utf8");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Runs `body` with OMEGA_HOME pointed at the test home and stdout/stderr captured; restores everything after. */
async function runMain(body: (out: string[]) => Promise<void>): Promise<void> {
  const saved = { home: process.env.OMEGA_HOME, profile: process.env.OMEGA_PROFILE, exitCode: process.exitCode };
  process.env.OMEGA_HOME = env.OMEGA_HOME;
  delete process.env.OMEGA_PROFILE;
  const out: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
  try {
    process.exitCode = undefined;
    await body(out);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    if (saved.home === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = saved.home;
    if (saved.profile !== undefined) process.env.OMEGA_PROFILE = saved.profile;
    process.exitCode = saved.exitCode;
  }
}

/** Submits one durable run and returns its id from the `Durable run:` line. */
async function submit(out: string[], extra: string[]): Promise<string> {
  out.length = 0;
  await main(["run", "--spec", spec, "--input", "Where is A-1?", "--durable", ...extra, "--run-store", runStore]);
  const id = /Durable run: (\S+)/.exec(out.join(""))?.[1];
  expect(id).toBeDefined();
  out.length = 0;
  process.exitCode = undefined;
  return id!;
}

async function storedRuns(): Promise<StoredRun[]> {
  return JSON.parse(await readStoreFile(runStore)) as StoredRun[];
}

async function storedRun(id: string): Promise<StoredRun> {
  const run = (await storedRuns()).find((record) => record.id === id);
  expect(run).toBeDefined();
  return run!;
}

describe("omega run --durable --no-mcp saves the mode with the run", { timeout: 60_000 }, () => {
  it("(a) a --queued --no-mcp run claimed by a plain omega worker starts no server and fails on orders_lookup", async () => {
    await runMain(async (out) => {
      const id = await submit(out, ["--queued", "--no-mcp"]);
      await main(["worker", "--run-store", runStore, "--max-runs", "1"]);
      expect(out.join("")).not.toContain("mcp: orders connected");
      expect(process.exitCode).toBe(WORKER_EXIT_RUN_FAILED);
      const run = await storedRun(id);
      expect(run.status).toBe("failed");
      expect(run.error ?? "").toContain("orders_lookup");
    });
  });

  it("(b) a --paused --no-mcp run, resumed with omega runs resume, starts no server in the worker and fails on orders_lookup", async () => {
    await runMain(async (out) => {
      const id = await submit(out, ["--paused", "--no-mcp"]);
      await main(["runs", "resume", id, "--run-store", runStore]);
      expect((await storedRun(id)).status).toBe("queued");
      out.length = 0;
      process.exitCode = undefined;
      await main(["worker", "--run-store", runStore, "--max-runs", "1"]);
      expect(out.join("")).not.toContain("mcp: orders connected");
      expect(process.exitCode).toBe(WORKER_EXIT_RUN_FAILED);
      const run = await storedRun(id);
      expect(run.status).toBe("failed");
      expect(run.error ?? "").toContain("orders_lookup");
    });
  });

  it("(c) one worker drains an auto run that bridges orders, then a --no-mcp run naming orders_lookup: the second run fails on the tool", async () => {
    await runMain(async (out) => {
      const first = await submit(out, ["--queued"]);
      // claimNext (core runs.ts) walks store.list("queued"), which the JSON store sorts by createdAt: keep the two apart.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const second = await submit(out, ["--queued", "--no-mcp"]);
      const queued = await storedRuns();
      expect(queued.map((record) => record.id)).toEqual([first, second]);
      expect(queued[0]!.createdAt < queued[1]!.createdAt).toBe(true);
      await main(["worker", "--run-store", runStore, "--max-runs", "2"]);
      const text = out.join("");
      expect(text.split("mcp: orders connected").length - 1).toBe(1);
      const a = await storedRun(first);
      const b = await storedRun(second);
      expect(a.status).toBe("succeeded");
      expect(a.startedAt !== undefined && b.startedAt !== undefined && a.startedAt <= b.startedAt).toBe(true);
      expect(b.status).toBe("failed");
      expect(b.error ?? "").toContain("orders_lookup");
      expect(process.exitCode).toBe(WORKER_EXIT_RUN_FAILED);
    });
  });

  it("(d) the record of a --no-mcp run holds the mode key as an own string \"off\"; a run without --no-mcp holds no such key", async () => {
    await runMain(async (out) => {
      const off = await submit(out, ["--queued", "--no-mcp"]);
      const plain = await submit(out, ["--queued"]);
      const offRun = await storedRun(off);
      const plainRun = await storedRun(plain);
      expect(offRun.metadata !== undefined && Object.hasOwn(offRun.metadata, MODE_KEY)).toBe(true);
      expect(offRun.metadata![MODE_KEY]).toBe("off");
      expect(plainRun.metadata !== undefined && Object.hasOwn(plainRun.metadata, MODE_KEY)).toBe(false);
      // Apart from the mode key, both records carry the same metadata keys.
      const offKeys = Object.keys(offRun.metadata ?? {}).filter((key) => key !== MODE_KEY).sort();
      expect(offKeys).toEqual(Object.keys(plainRun.metadata ?? {}).sort());
    });
  });
});
