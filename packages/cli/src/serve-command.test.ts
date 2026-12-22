import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mintServeToken, serveTokenDigest } from "@omega/agent-server";
import {
  FileContextRepairPolicyStore, FileContextVersionRegistry, FileMemoryStore, agent, applyContextVersionRepairPolicy, buildContextPack,
  compareContextVersionRepair, createContextVersionRepairOptimizationPlan, planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan, retireContextRepairPolicy
} from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SERVE_STORE_PATH, parseServeArgs, SERVE_FLAGS, serveCommand, serveHelp, serveStartLines } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

describe("omega serve arguments", () => {
  it("parses --public-origin into the server options", () => {
    expect(parseServeArgs(["--project", FIXTURE, "--public-origin", "https://agent.example"]).publicOrigin).toBe("https://agent.example");
    expect(parseServeArgs(["--project", FIXTURE, "--public-origin=https://agent.example"]).publicOrigin).toBe("https://agent.example");
    expect(parseServeArgs(["--project", FIXTURE]).publicOrigin).toBeUndefined();
  });

  it("defaults to loopback, port 8080 and a store inside the project, and documents every flag", () => {
    const parsed = parseServeArgs(["--project", FIXTURE]);
    expect(parsed).toMatchObject({ host: "127.0.0.1", port: 8080, createTokenFile: false, graceMs: 10_000, allowOrigins: [] });
    expect(parsed).not.toHaveProperty("studio");
    expect(parsed.storePath).toBe(path.join(FIXTURE, DEFAULT_SERVE_STORE_PATH));
    for (const flag of SERVE_FLAGS) expect(serveHelp()).toContain(flag.names[0]);
  });

  it("names who may use the operator-only operations, in the help text (site gate AL4, re-cut; pending site approval)", () => {
    // Exact bytes of site claims gate AL activation-001, unit AL4-help.
    const approved = [
      "Serve a Studio project over /studio/v1 (threads, runs, streams, state and history).",
      "No hot reload or --inspect option; the Studio page is served on a loopback address, or with an auth handler, unless --no-studio is given.",
      "After origin and bearer-token checks, node-source, session model-key set and forget,",
      "Try this call, deploy and sample operations, and stopping, resuming and erasing the deployment, are for the deployment's operator only;",
      "an app user is refused with 403 forbidden at the front server.",
      "The project's code runs in a worker",
    ].join("\n");
    const help = serveHelp();
    expect(help).toContain(approved);
    expect(help).not.toContain("Serve a Studio project in production");
  });

  it("distinguishes an interrupted run from a stuck workflow approval in help", () => {
    const help = serveHelp().replace(/\s+/g, " ");
    expect(help).toContain('If retrying the approval returns HTTP 409 invalid_run with ' +
      '"Workflow run <runId> is already being resumed by another caller.", see "A worker exit can strand a workflow approval claim": ' +
      "https://docs.futureagi.com/docs/omega/help/known-issues#a-worker-exit-can-strand-a-workflow-approval-claim");
    expect(help).toContain("For a run marked interrupted, use Continue after restarting with the same store and a saved checkpoint.");
  });

  it("parses every flag and refuses bad values", () => {
    const parsed = parseServeArgs(["-p", FIXTURE, "--host", "0.0.0.0", "--port=0", "--store", "s.sqlite", "--token-file", "t", "--create-token-file",
      "--studio", "--allow-origin", "HTTPS://Tools.Example", "--grace-ms", "500"]);
    expect(parsed).toMatchObject({ host: "0.0.0.0", port: 0, studio: true, createTokenFile: true, graceMs: 500, allowOrigins: ["https://tools.example"] });
    expect(parsed.tokenFile).toBe(path.resolve("t"));
    expect(() => parseServeArgs(["--port", "70000"])).toThrow("0 to 65535");
    expect(() => parseServeArgs(["--studio=yes"])).toThrow("takes no value");
    expect(() => parseServeArgs(["--allow-origin", "*"])).toThrow("--allow-origin");
    expect(() => parseServeArgs(["--project", "no-such-project"])).toThrow("Project was not found");
    expect(() => parseServeArgs(["--watch"])).toThrow("Unknown omega serve option");
    // `--spec` is the hosted product's: the error says where it lives instead of calling it unknown.
    expect(() => parseServeArgs(["--spec", "agent.json"])).toThrow("is part of the hosted Future AGI product");
    expect(() => parseServeArgs(["--spec=agent.json"])).toThrow("is part of the hosted Future AGI product");
  });

  it("every flag an `omega serve` usage line in cli-main.ts lists is one serve's parser accepts", () => {
    const source = readFileSync(fileURLToPath(new URL("./cli-main.ts", import.meta.url)), "utf8");
    // The server's usage lines; `omega serve token` (serve-token-command.ts) has its own parser and flags. A usage line may
    // also follow a "\\n" escape on the same source line.
    const usage = source.split(/\n|\\n/u).filter((line) => /^\s*omega serve\s(?!token\b)/u.test(line));
    const accepted = new Set(SERVE_FLAGS.flatMap((flag) => flag.names));
    const listed = [...new Set(usage.flatMap((line) => line.match(/--[a-z][a-z0-9-]*/gu) ?? []))];
    expect(usage.length).toBeGreaterThan(0);
    expect(listed.filter((flag) => !accepted.has(flag))).toEqual([]);
    // And the parser takes them all at once, each with a value when its row takes one.
    const sample: Readonly<Record<string, string>> = { "--project": FIXTURE, "--host": "127.0.0.1", "--port": "0", "--store": "s.sqlite", "--token-file": "t", "--allow-origin": "https://tools.example", "--grace-ms": "500" };
    const argv = listed.flatMap((flag) => (SERVE_FLAGS.find((row) => row.names.includes(flag))?.value === undefined ? [flag] : [flag, sample[flag] ?? "x"]));
    expect(() => parseServeArgs(argv)).not.toThrow();
  });
});

describe("omega serve --context-repair-policy-record-store", () => {
  it("parses the policy and context stores, resolves them, and refuses missing files or a context store alone", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-policies-"));
    await writeFile(path.join(dir, "policies.json"), "{}");
    await writeFile(path.join(dir, "contexts.json"), "{}");
    const parsed = parseServeArgs(["--project", FIXTURE, "--context-repair-policy-record-store", "policies.json", "--context-store", "contexts.json"], dir);
    expect(parsed).toMatchObject({ contextRepairPolicyRecordStore: path.join(dir, "policies.json"), contextStore: path.join(dir, "contexts.json") });
    expect(() => parseServeArgs(["--project", FIXTURE, "--context-repair-policy-record-store", "nope.json"], dir)).toThrow(/Context repair policy record store not found/);
    // Without --context-store the project's .omega/contexts.json is read; the fixture has none.
    expect(() => parseServeArgs(["--project", FIXTURE, "--context-repair-policy-record-store", "policies.json"], dir)).toThrow(/Context store not found: .*contexts\.json/);
    expect(() => parseServeArgs(["--project", FIXTURE, "--context-store", "contexts.json"], dir)).toThrow(/--context-store is read only with --context-repair-policy-record-store/);
    expect(parseServeArgs(["--project", FIXTURE])).not.toHaveProperty("contextRepairPolicyRecordStore");
  });
});

describe("omega serve", () => {
  it("serves the project with the token from the environment, never prints it, and drains when stopped", { timeout: 60_000 }, async () => {
    const token = mintServeToken();
    const port = await freePort();
    const lines: string[] = [];
    const previous = process.env.OMEGA_SERVE_TOKEN;
    process.env.OMEGA_SERVE_TOKEN = token;
    const store = path.join(process.cwd(), ".omega", `serve-cli-${port}.sqlite`);
    const stop = new AbortController();
    const running = serveCommand(["--project", FIXTURE, "--port", String(port), "--store", store],
      { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 200 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status).toBe(200);
      // The token was taken out of the environment once read.
      expect(process.env.OMEGA_SERVE_TOKEN).toBeUndefined();
      const run = await fetch(`${base}/studio/v1/runs`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ entry: "greet", input: "Lin" })
      });
      expect(run.status).toBe(200);
      expect(JSON.stringify(await run.json())).toContain("Hello, Lin");
      expect(lines.join("\n")).toContain(`URL     ${base}`);
      expect(lines.join("\n")).toContain("Authorization: Bearer <the token in OMEGA_SERVE_TOKEN>");
      expect(lines.join("\n")).not.toContain(token);
    } finally {
      stop.abort();
      expect(await running).toBe(0);
      if (previous === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous;
    }
    expect(lines.join("\n")).toContain("draining");
    expect(lines.join("\n")).toContain("stopped; every run had finished");
  });

  it("serves with only the token's digest in OMEGA_SERVE_TOKEN: the token works, and the start lines say it is a digest", { timeout: 60_000 }, async () => {
    const token = mintServeToken();
    const port = await freePort();
    const lines: string[] = [];
    const previous = process.env.OMEGA_SERVE_TOKEN;
    process.env.OMEGA_SERVE_TOKEN = serveTokenDigest(token);
    const store = path.join(process.cwd(), ".omega", `serve-cli-digest-${port}.sqlite`);
    const stop = new AbortController();
    const running = serveCommand(["--project", FIXTURE, "--port", String(port), "--store", store],
      { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 200 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status).toBe(200);
      expect(process.env.OMEGA_SERVE_TOKEN).toBeUndefined();
      expect((await fetch(`${base}/studio/v1/runs`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      expect((await fetch(`${base}/studio/v1/runs`, { headers: { authorization: `Bearer ${serveTokenDigest(token)}` } })).status).toBe(401);
      expect(lines.join("\n")).toContain("Authorization: Bearer <the token whose digest is in OMEGA_SERVE_TOKEN>");
    } finally {
      stop.abort();
      expect(await running).toBe(0);
      if (previous === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous;
    }
  });
});

describe("omega serve shutdown reporting", () => {
  it.each([
    { state: "queued", input: { entry: "greet", input: "Queued", afterSeconds: 3600 } },
    { state: "in flight", input: { entry: "wait", input: "In flight" } }
  ])("reports $state work with guidance that depends on the run status", { timeout: 60_000 }, async ({ state, input }) => {
    const token = mintServeToken();
    const port = await freePort();
    const lines: string[] = [];
    const previous = process.env.OMEGA_SERVE_TOKEN;
    process.env.OMEGA_SERVE_TOKEN = token;
    const store = path.join(process.cwd(), ".omega", `serve-cli-shutdown-${port}.sqlite`);
    const stop = new AbortController();
    const running = serveCommand(["--project", FIXTURE, "--port", String(port), "--store", store, "--grace-ms", "0"],
      { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 200 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status, lines.join("\n")).toBe(200);
      const response = await fetch(`${base}/studio/v1/runs`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", prefer: "respond-async" },
        body: JSON.stringify(input)
      });
      expect(response.status).toBe(202);
      expect((await response.json()).status).toBe(state === "queued" ? "queued" : "running");
    } finally {
      stop.abort();
      try { expect(await running).toBe(0); }
      finally {
        if (previous === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous;
      }
    }
    const shutdown = lines.filter((line) => line.startsWith("omega serve: stopped;")).join("\n");
    if (state === "queued") {
      expect(shutdown).toMatch(/1 run\(s\).*queued/i);
      expect(shutdown).not.toMatch(/executing|in-flight|interrupted|Continue|every run had finished/i);
    } else {
      expect(shutdown).toContain("1 in-flight run(s) did not finish during the grace period.");
      expect(shutdown).toContain("Use Continue for runs marked interrupted with a saved checkpoint.");
      expect(shutdown.replace(/\s+/g, " ")).toContain('If a waiting approval retry returns HTTP 409 invalid_run with ' +
        '"Workflow run <runId> is already being resumed by another caller.", see "A worker exit can strand a workflow approval claim": ' +
        "https://docs.futureagi.com/docs/omega/help/known-issues#a-worker-exit-can-strand-a-workflow-approval-claim");
      expect(shutdown).not.toContain("Continue finishes them");
    }
  });
});

// The CLI half of `omega serve --context-repair-policy-record-store` (R1-core-runtime-b verify MEDIUM-1 and HIGH-1):
// serveCommand hands the parsed stores to the agent server, a served run is shaped by the promoted policy, and a
// retire that another process saves reaches the running server's next run.
describe("omega serve --context-repair-policy-record-store, end to end", () => {
  it("applies the promoted policy to the project's runs, and a retire saved elsewhere to the next run", { timeout: 120_000 }, async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-cli-policies-"));
    const question = "How long do refunds take?";
    const memoryFile = path.join(dir, "memory.json");
    const memory = new FileMemoryStore(memoryFile);
    const put = (content: string, importance: number) => memory.put({ scope: "agent", agentId: "advisor", kind: "semantic", content, tags: [], importance });
    const m1 = await put("Refunds take 5 days to arrive.", 0.9);
    const m2 = await put("Refunds above 500 USD take a manager approval.", 0.8);
    const spec = agent({ id: "advisor", name: "Advisor", instructions: "Answer from memory.", model: "serve-repair-policy-advisor", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } }).spec;
    const contexts = new FileContextVersionRegistry(path.join(dir, "contexts.json"));
    const before = await contexts.capture({ pack: buildContextPack([{ record: m1, score: 1 }], { query: question }), agent: spec, source: "manual" });
    const after = await contexts.capture({ pack: buildContextPack([{ record: m1, score: 1 }, { record: m2, score: 1 }], { query: question }), agent: spec, source: "manual" });
    const generatedAt = "2030-07-01T00:00:00.000Z";
    const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt });
    const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt });
    const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
      generatedAt,
      reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
      completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
      rehearsalEvidenceRefs: ["rehearsal-1"]
    });
    const application = applyContextVersionRepairPolicy(rehearsal, { generatedAt, actorId: "ops", applicationEvidenceRefs: ["review-1"] });
    const promotion = planContextRepairPolicyPromotion({ application, capture: after, status: "promoted", reviewerId: "ops" });
    const policy = await new FileContextRepairPolicyStore(path.join(dir, "policies.json")).save(promotion.createInput!);

    const token = mintServeToken();
    const port = await freePort();
    const lines: string[] = [];
    const previous = { token: process.env.OMEGA_SERVE_TOKEN, memory: process.env.SERVE_FIXTURE_MEMORY };
    process.env.OMEGA_SERVE_TOKEN = token;
    process.env.SERVE_FIXTURE_MEMORY = memoryFile;
    const stop = new AbortController();
    const fixture = fileURLToPath(new URL("../../agent-server/fixtures/serve-repair-policy-fixture", import.meta.url));
    const running = serveCommand(["--project", fixture, "--port", String(port), "--store", path.join(dir, "serve.sqlite"),
      "--context-repair-policy-record-store", path.join(dir, "policies.json"), "--context-store", path.join(dir, "contexts.json")],
    { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 200 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status, lines.join("\n")).toBe(200);
      const ask = async (): Promise<string> => {
        const run = await fetch(`${base}/studio/v1/runs`, {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ entry: "advise", input: question })
        });
        expect(run.status).toBe(200);
        return JSON.stringify(await run.json());
      };
      // Past a file store's 2 s window for a just-changed file: the first read keeps the file's signature, so only
      // the retire's change makes the server's worker read the file again.
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      expect(await ask()).toContain("manager approval");
      await retireContextRepairPolicy(new FileContextRepairPolicyStore(path.join(dir, "policies.json")), { policyRecordId: policy.id, actorId: "ops" });
      const afterRetire = await ask();
      expect(afterRetire).toContain("Refunds take 5 days to arrive.");
      expect(afterRetire).not.toContain("manager approval");
    } finally {
      stop.abort();
      expect(await running).toBe(0);
      if (previous.token === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous.token;
      if (previous.memory === undefined) delete process.env.SERVE_FIXTURE_MEMORY; else process.env.SERVE_FIXTURE_MEMORY = previous.memory;
    }
  });
});

// Exercise the built CLI: the supplied preload really runs in the parent, never in its B2 worker.
// Keep the runner's NODE_OPTIONS (including the sign-in guard); these are product-path tests, not guard removal.
const SERVE_STARTUP_CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SERVE_STARTUP_TIMEOUT = 60_000;

function serveStartupFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-serve-startup-"));
  const marker = path.join(root, "preload-pids.jsonl");
  const report = path.join(root, "worker-startup.json");
  const preload = path.join(root, "private apm preload.mjs");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";
    globalThis.__omegaServeStartupPreload = true;
    appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid }) + "\\n");\n`);
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({
    name: "Serve startup", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
  }));
  writeFileSync(path.join(root, "entry.mjs"), `import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid,
      preloaded: globalThis.__omegaServeStartupPreload === true,
      execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null }));
    export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };\n`);
  return { root, marker, report, preloadUrl: pathToFileURL(preload).href };
}

interface ServeStartupWorkerReport {
  readonly pid: number;
  readonly preloaded: boolean;
  readonly execArgv: readonly string[];
  readonly nodeOptions: string | null;
}

async function runServeStartup(withPreload: boolean) {
  const fixture = serveStartupFixture();
  const originalNodeOptions = process.env.NODE_OPTIONS;
  const allowed = "--max-http-header-size=23456";
  const rawNodeOptions = [originalNodeOptions, withPreload ? `--import="${fixture.preloadUrl}"` : allowed].filter(Boolean).join(" ");
  const token = mintServeToken();
  const port = await freePort();
  const child = spawn(process.execPath, [SERVE_STARTUP_CLI, "serve", "--project", fixture.root,
    "--port", String(port), "--store", path.join(fixture.root, "serve.sqlite")], {
    cwd: fixture.root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: fixture.root, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_SERVE_TOKEN: token, NODE_OPTIONS: rawNodeOptions }
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  child.stdout.resume();
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", reject);
  });
  void exited.catch(() => undefined);
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { return await exited; } finally { clearTimeout(timer); }
  };
  try {
    let health: Response | undefined;
    for (let attempt = 0; attempt < 400 && health?.status !== 200; attempt += 1) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      health = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
      if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(health?.status, stderr).toBe(200);
    const worker = JSON.parse(readFileSync(fixture.report, "utf8")) as ServeStartupWorkerReport;
    const markerPids = existsSync(fixture.marker) ? readFileSync(fixture.marker, "utf8").trim().split("\n")
      .map((line) => (JSON.parse(line) as { pid: number }).pid) : [];
    expect(await stop(), stderr).toBe(0);
    expect(process.env.NODE_OPTIONS).toBe(originalNodeOptions);
    return { worker, markerPids, parentPid: child.pid, stderr, rawNodeOptions, preloadUrl: fixture.preloadUrl, allowed };
  } finally {
    try { await stop(); } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  }
}

describe("omega serve: parent preloads do not cross the worker boundary", () => {
  it("starts with a disallowed preload, keeps it in the parent, and reports only its flag name once", async () => {
    const run = await runServeStartup(true);
    expect(run.markerPids).toEqual([run.parentPid]);
    expect(run.worker.pid).not.toBe(run.parentPid);
    expect(run.worker.preloaded).toBe(false);
    expect(run.worker.execArgv).toEqual([]);
    expect(run.worker.nodeOptions ?? "").not.toContain("--import");
    expect(run.worker.nodeOptions ?? "").not.toContain(run.preloadUrl);
    const lines = run.stderr.split("\n").filter((line) => line.startsWith("omega serve: worker NODE_OPTIONS omitted flags: "));
    expect(lines).toHaveLength(1);
    const names = lines[0]!.slice("omega serve: worker NODE_OPTIONS omitted flags: ".length).split(", ");
    expect(names.filter((name) => name === "--import")).toHaveLength(1);
    expect(names.every((name) => /^--?[A-Za-z][A-Za-z0-9_-]*$/.test(name))).toBe(true);
    expect(lines[0]).not.toContain(run.preloadUrl);
    expect(lines[0]).not.toContain("private");
    expect(run.rawNodeOptions).toContain(run.preloadUrl);
  }, SERVE_STARTUP_TIMEOUT);

  it("passes an allowed flag through to the real worker while still leaving all parent preloads out", async () => {
    const run = await runServeStartup(false);
    expect(run.worker.nodeOptions?.split(" ")).toContain(run.allowed);
    expect(run.worker.execArgv).toEqual([]);
    expect(run.worker.preloaded).toBe(false);
    expect(run.worker.nodeOptions ?? "").not.toMatch(/--(?:import|require|loader)(?:=| |$)/);
    expect(run.markerPids).toEqual([]);
    const lines = run.stderr.split("\n").filter((line) => line.startsWith("omega serve: worker NODE_OPTIONS omitted flags: "));
    expect(lines.length).toBeLessThanOrEqual(1);
    expect(lines.join("\n")).not.toContain("--max-http-header-size");
    expect(lines.join("\n")).not.toContain("23456");
  }, SERVE_STARTUP_TIMEOUT);

  it("omega dev still refuses that preload before any project module or worker runs", () => {
    const fixture = serveStartupFixture();
    try {
      const rawNodeOptions = [process.env.NODE_OPTIONS, `--import="${fixture.preloadUrl}"`].filter(Boolean).join(" ");
      const run = spawnSync(process.execPath, [SERVE_STARTUP_CLI, "dev", "--project", fixture.root], {
        cwd: fixture.root, encoding: "utf8", timeout: 30_000,
        env: { ...process.env, HOME: fixture.root, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_OPTIONS: rawNodeOptions }
      });
      expect(run.error).toBeUndefined();
      expect(run.status).not.toBeNull();
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("STARTUP_PRELOAD_FORBIDDEN");
      expect(run.stderr).toContain("--import");
      expect(run.stderr).not.toContain("omega serve: worker NODE_OPTIONS omitted flags:");
      expect(existsSync(fixture.report)).toBe(false);
      const markers = readFileSync(fixture.marker, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number });
      expect(markers).toHaveLength(1);
      expect(markers[0]!.pid).toBe(run.pid);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  }, SERVE_STARTUP_TIMEOUT);

});

describe("omega serve relative A2A warning deduplication", () => {
  it("emits the relative A2A origin warning only once (in banner, not duplicated on stderr) when omega serve binds 0.0.0.0", { timeout: 60_000 }, async () => {
    const port = await freePort();
    const lines: string[] = [];
    const errors: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });
    const controller = new AbortController();
    const token = mintServeToken();
    const prevToken = process.env.OMEGA_SERVE_TOKEN;
    process.env.OMEGA_SERVE_TOKEN = token;
    let storeDir: string | undefined;
    try {
      storeDir = mkdtempSync(path.join(tmpdir(), "omega-serve-a2a-"));
      const exitPromise = serveCommand(["--project", FIXTURE, "--host", "0.0.0.0", "--port", String(port), "--store", path.join(storeDir, "runs.sqlite"), "--no-studio"], {
        print: (line) => {
          lines.push(line);
          if (line.startsWith("Check it:")) controller.abort();
        },
        printError: (line) => errors.push(line),
        stop: controller.signal
      });
      await expect(exitPromise).resolves.toBe(0);
      const sdkWarnLines = lines.filter((line) => line.includes("Request URL is missing an 'http://' or 'https://' protocol"));
      expect(sdkWarnLines).toHaveLength(1);
      expect(errors.join("")).not.toContain("A2A Agent Cards list relative interface URLs");
    } finally {
      controller.abort();
      if (storeDir !== undefined) rmSync(storeDir, { recursive: true, force: true });
      stderrSpy.mockRestore();
      if (prevToken === undefined) delete process.env.OMEGA_SERVE_TOKEN;
      else process.env.OMEGA_SERVE_TOKEN = prevToken;
    }
  });
});



describe("omega serve banner A2A card lines", () => {
  const handle = (a2aCardOrigin: unknown, ids = ["greet"]) => ({
    project: { name: "fixture", entries: ids.map((id) => ({ id })) }, url: "http://127.0.0.1:8080", storePath: "s.sqlite", studioPage: false, allowedOrigins: [], a2aCardOrigin
  }) as unknown as Parameters<typeof serveStartLines>[0];
  const token = { source: "created", file: "t", token: "x" } as unknown as Parameters<typeof serveStartLines>[1];
  const a2a = (a2aCardOrigin: unknown, ids?: string[]) => serveStartLines(handle(a2aCardOrigin, ids), token).filter((line) => line.startsWith("  A2A"));

  it("prints each card URL with where its origin came from", () => {
    expect(a2a({ origin: "https://agent.example", source: "option" })).toEqual(["  A2A     https://agent.example/a2a/greet  (origin: --public-origin)"]);
    expect(a2a({ origin: "https://agent.example", source: "env" })[0]).toContain("(origin: OMEGA_SERVE_PUBLIC_ORIGIN)");
    expect(a2a({ origin: "https://agent.example", source: "deploy" })[0]).toContain("(origin: OMEGA_DEPLOY_PUBLIC_ORIGIN, set by the deployment)");
    // RC walk 10 R6: the bound loopback origin needs no label.
    expect(a2a({ origin: "http://127.0.0.1:8080", source: "loopback-bound" })[0]).toBe("  A2A     http://127.0.0.1:8080/a2a/greet");
    expect(a2a({ origin: undefined, source: "relative" })[0]).toBe("  A2A     /a2a/greet  (relative: no public origin)");
  });

  it("prints the relative path, never a wildcard-address URL, and names the client error a relative card causes", () => {
    for (const origin of [undefined, "http://0.0.0.0:8080", "http://[::]:8080"]) {
      const lines = a2a({ origin, source: origin === undefined ? "relative" : "loopback-bound" });
      expect(lines[0]).toBe("  A2A     /a2a/greet  (relative: no public origin)");
      expect(lines.join("\n")).not.toMatch(/0\.0\.0\.0|\[::\]/);
      expect(lines.join("\n")).toContain("A2A SDK clients will report: Request URL is missing an 'http://' or 'https://' protocol");
    }
    expect(a2a({ origin: "https://agent.example", source: "option" }).join("\n")).not.toContain("Request URL is missing");
  });

  it("prints a card URL shared by several bindings once; the bindings are in the A2A docs, not the banner", () => {
    const lines = a2a({ origin: "https://agent.example", source: "option" });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.split("https://agent.example/a2a/greet").length).toBe(2);
    expect(lines[0]).not.toContain("JSON-RPC");
    expect(lines[0]).not.toContain("HTTP+JSON");
  });

  it("never prints a wildcard bind address as a URL on any banner line, and names a reachable one", () => {
    for (const host of ["0.0.0.0", "::"]) {
      const bracketed = host.includes(":") ? `[${host}]` : host;
      const wildcard = { ...(handle({ origin: undefined, source: "relative" }) as object), host, port: 8080, url: `http://${bracketed}:8080`, studioPage: true };
      const lines = serveStartLines(wildcard as unknown as Parameters<typeof serveStartLines>[0], token);
      expect(lines.join("\n")).not.toMatch(/0\.0\.0\.0|\[::\]/);
      const loopback = host === "::" ? "http://[::1]:8080" : "http://127.0.0.1:8080";
      expect(lines.join("\n")).not.toContain("localhost");
      expect(lines.find((line) => line.startsWith("  URL")))
        .toBe(`  URL     ${loopback}  (listening on all interfaces; health: /health, API: /studio/v1)`);
      expect(lines.find((line) => line.startsWith("  Studio"))).toBe(`  Studio  ${loopback}/  (paste it when the page asks for the server token)`);
      expect(lines.find((line) => line.startsWith("  A2A"))).toBe("  A2A     /a2a/greet  (relative: no public origin)");
      expect(lines.at(-1)).toBe(`Check it: omega doctor --server ${loopback} --token-file t`);
    }
  });

  it("keeps the bound URL on a specific address", () => {
    expect(serveStartLines(handle(undefined), token).find((line) => line.startsWith("  URL")))
      .toBe("  URL     http://127.0.0.1:8080  (health: /health, API: /studio/v1)");
  });

  it("caps the list at three entries and says how many more, on one line", () => {
    const lines = a2a({ origin: "https://agent.example", source: "option" }, ["a", "b", "c", "d", "e"]);
    expect(lines).toEqual(["  A2A     https://agent.example/a2a/a  (also /a2a/b, /a2a/c, +2 more; origin: --public-origin)"]);
  });
});
