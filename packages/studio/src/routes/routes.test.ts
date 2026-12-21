// The /studio/v1 routes in-process: the route table and the OpenAPI document agree one to one, the shape
// suite passes against a live server, env values never leave in any body, and route groups can be turned
// off. The workflows here have no agent nodes, so no model is involved.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { checkResponse, runStudioShapeSuite, studioOpenApiDocument, STUDIO_OPERATIONS } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioProject } from "../project/types.js";
import { STUDIO_ROUTES } from "./index.js";
import { STUDIO_SERVER_VERSION, studioPackageVersion } from "./info.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

const SECRET = "manifest-secret-value-0042";
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "input-final", source: "input", target: "final" }]
};
// Runs of this entry wait at `review` until resumed with a decision (the shape suite resumes them).
const gate: AgentWorkflow = {
  id: "gate", name: "Gate", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "review", kind: "approval", config: { approvalId: "release" } }, { id: "final", kind: "output" }],
  edges: [{ id: "input-review", source: "input", target: "review" }, { id: "review-final", source: "review", target: "final" }]
};
// A store commits with one fsync per run event (WAL at synchronous FULL): on disk that is about 1.3 s of each shape suite
// run here, and more while other test files write the same disk. No test here asserts what survives a power loss, so the
// project and its stores sit in memory-backed /dev/shm where the system has it, and in the temp folder otherwise.
const SCRATCH = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
// The project folder also holds a langgraph.json (another framework's file): /info names it, and nothing reads it.
const ROOT = mkdtempSync(path.join(SCRATCH, "studio-routes-"));
writeFileSync(path.join(ROOT, "langgraph.json"), "{ not even JSON: Studio only looks for the name }");
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const project: StudioProject = {
  name: "routes-test", root: ROOT, source: "manifest", secretValues: [SECRET, "short"],
  entries: [
    { id: "echo", kind: "workflow", label: "Echo", source: { module: "./echo.ts", export: "workflow" },
      inputSchema: { type: "object" }, body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } } },
    { id: "helper", kind: "agent", label: "Helper", source: { module: "./helper.ts", export: "helper" },
      body: { agent: { id: "helper", name: "Helper", model: "echo", instructions: "Help.", tools: [] }, agents: [], tools: [] } },
    { id: "broken", kind: "workflow", label: "broken", source: { module: "./broken.ts", export: "workflow" },
      loadError: { code: "missing_dependency", message: 'Entry "broken" needs the package "x".', hint: "Install it." } },
    { id: "gate", kind: "workflow", label: "Gate", source: { module: "./gate.ts", export: "workflow" },
      body: { workflow: gate, agents: [], tools: [], fixture: { workflow: gate } } }
  ]
};

const servers: StudioServerHandle[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  try { await Promise.all(servers.splice(0).map((server) => server.close())); }
  finally { for (const store of stores.splice(0)) store.close(); }
});
async function start(options: Partial<Parameters<typeof startStudioServer>[0]> = {}): Promise<StudioServerHandle> {
  // Conformance includes whole-run deletion: an injected external store cannot be erased by Studio.
  const devStore = await StudioDevStore.open({ location: path.join(mkdtempSync(path.join(ROOT, "store-")), "runs.sqlite") });
  stores.push(devStore);
  const server = await startStudioServer({ token: TOKEN, project, devStore, ...options });
  servers.push(server);
  return server;
}

describe("Studio /studio/v1 routes", () => {
  it("serve exactly the operations the OpenAPI document declares for local Studio", () => {
    const contract = STUDIO_ROUTES.filter((route) => route.group === "api" || route.group === "meta");
    expect(contract.map((route) => `${route.method} ${route.path} ${route.operationId}`).sort())
      .toEqual(STUDIO_OPERATIONS.filter(op => !op.serveOnly).map((operation) => `${operation.method.toUpperCase()} ${operation.path} ${operation.operationId}`).sort());
    expect(STUDIO_ROUTES.filter((route) => route.group === "ui").every((route) => route.operationId === undefined)).toBe(true);
    const version = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
    expect(STUDIO_SERVER_VERSION).toBe(version);
    // `omega serve`/`omega dev` report the CLI's release, the version `omega --version` prints and the ~/.omega upgrade stamps.
    const cliVersion = JSON.parse(readFileSync(new URL("../../../cli/package.json", import.meta.url), "utf8")).version;
    expect(STUDIO_SERVER_VERSION).toBe(cliVersion);
  });

  it("read the server version from the nearest package.json, as the CLI bundle's release-stamped one", () => {
    const bundle = mkdtempSync(path.join(ROOT, "bundle-"));
    mkdirSync(path.join(bundle, "chunks"), { recursive: true });
    writeFileSync(path.join(bundle, "package.json"), JSON.stringify({ name: "@future-agi/omega", version: "9.8.7" }));
    expect(studioPackageVersion(pathToFileURL(path.join(bundle, "chunks", "chunk-abc.js")).href)).toBe("9.8.7");
    expect(studioPackageVersion(pathToFileURL(path.join(bundle, "omega.mjs")).href)).toBe("9.8.7");
    writeFileSync(path.join(bundle, "package.json"), JSON.stringify({ name: "no-version" }));
    expect(studioPackageVersion(pathToFileURL(path.join(bundle, "chunks", "chunk-abc.js")).href)).toBe("0.0.0-dev");
  });

  it("pass the shape suite: every response checked against the OpenAPI document", async () => {
    const server = await start();
    const report = await runStudioShapeSuite({ baseUrl: server.url, token: TOKEN });
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.uncovered).toEqual([]);
    for (const operationId of ["createRunStream", "createThreadRunStream"]) {
      const statuses = report.checks.filter(check => check.operationId === operationId).map(check => check.status);
      expect([...new Set(statuses)].sort((a, b) => a - b)).toEqual([200, 400, 401, 403, 404, 409, 413, 422, 503]);
    }
    const batchStatuses = report.checks.filter((check) => check.operationId === "resolveInterrupts").map((check) => check.status);
    expect([...new Set(batchStatuses)].sort()).toEqual([200, 202, 400, 401, 403, 409, 422]);
    // This project's only agent entry cannot run (no app), so the chat writes' successes cannot be produced here; and
    // this server is not omega dev, so it reads and saves no node's code (source-edit/).
    const chatWrites = ["sendChatMessage", "editChatMessage", "retryChatReply"];
    expect(report.notApplicable).toEqual([...chatWrites.flatMap((id) => [`${id} 200`, `${id} 202`, `${id} 422`]), "getNodeSource 200", "saveNodeSource 200",
      // No memory record exists in this project, so the memory writes have no sample.
      ...["deleteRunMemory", "updateRunMemory"].flatMap((id) => [`${id} 200`, `${id} 409`, `${id} 422`]),
      "createRunMemory 201", "createRunMemory 409", "createRunMemory 422",
      "listProjectMemoryRecords 200", "listProjectMemoryBlocks 200",
      // No entry here nests a workflow or map graph, so there is no namespace to read.
      "getEntrySubgraph 200",
      // No entry here declares generative UI components, so there is no component file to read.
      "getEntryUiFile 200",
      "getDeployToken 200", "getDeploy 200", "startDeploy 202", "startDeploy 400", "startDeploy 409", "startDeploy 413",
      // A fast single-row deterministic experiment can finish before /cancel arrives, and a 500 bulk write needs fault injection.
      "addDatasetRows 500", "cancelExperiment 200",
      // Reviewing an item another caller holds a live claim on needs a second caller.
      "reviewAnnotationQueueItem 409",
      // Deleting another actor's feedback needs a second caller.
      "addRunFeedback 409", "deleteRunFeedback 403",
      // The orchestration-script run event cap (409) needs 64 events on one run; the script-runs test exercises it.
      "appendScriptRunEvent 409",
      "cancelRuns 503", "listThreadSubgraphCheckpoints 200", "cancelRun 202", "cancelRun 503",
      "steerRun 409",
      // The shape suite starts no society tree run, so the society controls' 200 and 400 answers are not reached.
      "controlSociety 200", "controlSocietyMember 200", "controlSociety 400", "controlSocietyMember 400",
      "addTeamMember 200", "addTeamMember 400", "addTeamMember 404", "addTeamMember 409",
      "putRunBreakpoints 422", "getThreadState 502", "getThreadHistory 502", "getChatSessionTranscript 200",
      "seedThread 200", "seedThread 502", "copyThread 422"]);
    expect(report.ok).toBe(true);
    const info = await (await fetch(`${server.url}/studio/v1/info`)).json();
    expect(info).toMatchObject({ project: { name: "routes-test", source: "manifest", entries: 4, loadErrors: 1, found: ["langgraph.json"] }, tracing: { futureAgi: "off" } });
  }, 60_000);

  it("covers deployment acceptance and duplicate admission only with an injected pending fake", async () => {
    let finish!: (code: number) => void;
    let calls = 0;
    const pending = new Promise<number>((resolve) => { finish = resolve; });
    const server = await start({ deploy: () => { calls++; return pending; } });
    try {
      const report = await runStudioShapeSuite({ baseUrl: server.url, token: TOKEN, deploy: "injected-fake" });
      expect(report.checks.filter((check) => !check.ok)).toEqual([]);
      expect(report.uncovered).toEqual([]);
      expect(report.notApplicable.filter((pair) => /^(getDeploy|startDeploy) /.test(pair))).toEqual([]);
      const covered = report.checks.filter((check) => check.operationId === "startDeploy").map((check) => check.status);
      expect([...new Set(covered)].sort()).toEqual([202, 400, 401, 403, 409, 413]);
      expect(calls).toBe(1);
      expect(report.ok).toBe(true);
    } finally { finish(0); }
  }, 60_000);

  it("does not start an available real adapter without the explicit fake-fixture option or exempt its success", async () => {
    let calls = 0;
    const server = await start({ deploy: async () => { calls++; return 0; } });
    const report = await runStudioShapeSuite({ baseUrl: server.url, token: TOKEN });
    expect(calls).toBe(0);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.uncovered).toEqual(["startDeploy 202", "startDeploy 409", "getDeployToken 200"]);
    expect(report.notApplicable.filter((pair) => /^(getDeploy|startDeploy) /.test(pair))).toEqual([]);
    expect(report.ok).toBe(false);
    // The full HTTP suite makes serial origin and authorization probes and can take over seven seconds under load.
  }, 60_000);

  it("a keyed deployment replay still rejects empty and oversized bodies without invoking again", async () => {
    let calls = 0;
    const server = await start({ deploy: async () => { calls++; return 0; } });
    const post = (body: string) => fetch(`${server.url}/studio/v1/deploy`, { method: "POST", body,
      headers: { "content-type": "application/json", "idempotency-key": "unit-deploy-replay" } });
    const first = await post("{}");
    expect(first.status).toBe(202);
    const accepted = await first.json();
    expect((await post("")).status).toBe(400);
    expect((await post(" ".repeat(1025) + "{}")).status).toBe(413);
    const replay = await post("{}");
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(accepted);
    expect(replay.headers.get("studio-receipt-id")).toBe(first.headers.get("studio-receipt-id"));
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(calls).toBe(1);
  });

  it("unavailable deployment responses use an existing protocol error code and omit the capability; under serve the status reads idle and a start is 409 deploy_unavailable", async () => {
    let calls = 0;
    for (const server of [await start(), await start({ identity: { mode: "serve" }, deploy: async () => { calls++; return 0; } })]) {
      const served = (await (await fetch(`${server.url}/studio/v1/info`)).json()).server.name === "omega serve";
      const info = await (await fetch(`${server.url}/studio/v1/info`)).json();
      expect(info.capabilities).not.toContain("deploy");
      for (const method of ["GET", "POST"] as const) {
        const response = await fetch(`${server.url}/studio/v1/deploy`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
        const body = await response.text();
        if (served && method === "GET") expect(response.status).toBe(200);
        else if (served) {
          expect(response.status).toBe(409);
          expect(JSON.parse(body).error.code).toBe("deploy_unavailable");
        } else {
          expect(response.status).toBe(403);
          expect(JSON.parse(body)).toEqual({ error: { code: "invalid_request", message: "Deployment is unavailable here." } });
        }
        expect(checkResponse(studioOpenApiDocument(), method === "GET" ? "get" : "post", "/studio/v1/deploy", response.status,
          response.headers.get("content-type")!, body).ok).toBe(true);
      }
    }
    expect(calls).toBe(0);
  });

  it("replace manifest env values in JSON and event-stream bodies, raw or JSON-escaped, but leave short values", async () => {
    const server = await start();
    const input = { text: `value ${SECRET} and "${SECRET}" and short` };
    const headers = { "content-type": "application/json" };
    const run = await fetch(`${server.url}/studio/v1/runs`, { method: "POST", headers, body: JSON.stringify({ entry: "echo", input }) });
    const runText = await run.text();
    expect(run.status).toBe(200);
    expect(runText).not.toContain(SECRET);
    expect(runText).toContain("[redacted]");
    expect(runText).toContain("short");
    const id = JSON.parse(runText).id as string;
    const events = await (await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(id)}/stream`)).text();
    expect(events).toContain("id: 1");
    expect(events).not.toContain(SECRET);
    expect(await (await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(id)}`)).text()).not.toContain(SECRET);
  });

  it.each(["v7Q2m9Z", "false", '"'])("ROW28-S07 exact inline value %j is masked in real JSON and SSE without replacing JSON syntax", async (secret) => {
    const server = await start({ project: { ...project, secretValues: [secret], exactSecretValues: [secret] } });
    const response = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ entry: "echo", input: { echo: secret, flag: false } })
    });
    expect(response.status).toBe(200);
    const run = await response.json() as { id: string; output: unknown };
    const masked = secret.length >= 4; // the documented 4-character floor for exact inline values
    expect(run.output).toEqual({ echo: masked ? "[redacted]" : secret, flag: false });
    const stream = await (await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(run.id)}/stream`)).text();
    const data = stream.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
    expect(data.some((event) => event.kind === "workflow.finished")).toBe(true);
    if (masked) expect(JSON.stringify(data)).toContain("[redacted]");
    if (secret === "v7Q2m9Z") expect(stream).not.toContain(secret);
  });

  it("route a run to the named entry, and refuse one that cannot run here", async () => {
    const server = await start();
    const headers = { "content-type": "application/json" };
    const post = (entry?: string) => fetch(`${server.url}/studio/v1/runs`, {
      method: "POST", headers, body: JSON.stringify({ input: 1, ...(entry === undefined ? {} : { entry }) })
    });
    expect((await post("nope")).status).toBe(404);
    expect(await (await post("helper")).json()).toMatchObject({ error: { code: "entry_unavailable" } });
    expect(await (await post("broken")).json()).toMatchObject({ error: { code: "entry_unavailable" } });
    const ran = await post();
    expect(ran.status).toBe(200);
    expect(await ran.json()).toMatchObject({ entryId: "echo", workflowId: "echo", status: "succeeded" });
  });

  it("leave a disabled route group off, while info stays", async () => {
    const server = await start({ disabledRouteGroups: ["meta", "ui"] });
    for (const path of ["/docs", "/studio/v1/openapi.json", "/", "/index.html", "/assets/main.js"]) {
      expect((await fetch(server.url + path)).status, path).toBe(404);
    }
    const info = await (await fetch(`${server.url}/studio/v1/info`)).json();
    expect(info.docs).toEqual({ openapi: null, html: null });
    // Runs, threads, streams, resume and Continue are all /studio/v1 (group `api`); there are no /api/* routes.
    expect(info.capabilities).toEqual([
      "entries", "graph", "handoffs", "xray", "schemas", "runs", "events", "resume", "continue", "breakpoints", "threads", "cancel", "steer", "stream-resume",
      "idempotency", "token-auth", "drift", "presets", "datasets", "experiments", "dev-stream", "stream-modes", "run-policies", "interrupts",
      "approvals", "receipts", "live-breakpoints", "fork", "prices", "run-totals", "run-analytics", "thread-totals", "trace", "call-try", "model-keys", "model-key-status", "samples"
    ]);
    // In-process code has no worker: info says so.
    expect(info.worker).toBeNull();
    for (const path of ["/api/manifest", "/api/graph", "/api/runs"]) {
      expect((await fetch(server.url + path)).status, path).toBe(404);
    }
    await expect(startStudioServer({ token: TOKEN, project, store: new InMemoryWorkflowRunStore(), disabledRouteGroups: ["api"] })).rejects.toThrow("cannot be disabled");
  });

  it("capabilities under serve include the status capability and model-keys (the front keeps giving a key to the operator), and never deploy", async () => {
    const capabilitiesOf = async (server: StudioServerHandle) => (await (await fetch(`${server.url}/studio/v1/info`)).json()).capabilities as string[];
    const served = await capabilitiesOf(await start({ identity: { mode: "serve" } }));
    expect(served).toContain("model-key-status");
    expect(served).toContain("model-keys");
    expect(served).toContain("samples");
    expect(served).not.toContain("deploy");
    // omega dev reads the status and takes session keys.
    expect(await capabilitiesOf(await start())).toEqual(expect.arrayContaining(["model-keys", "model-key-status"]));
  });

  it("serve /docs as one page that may load nothing from anywhere", async () => {
    const server = await start();
    const response = await fetch(`${server.url}/docs`);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    const page = await response.text();
    for (const operation of STUDIO_OPERATIONS) expect(page).toContain(`id="op-${operation.operationId}"`);
    expect(page).not.toMatch(/<script|<link|@import|url\(|src=/i);
  });

  it("serve /docs links the LangGraph-compatible /openapi.json beside the Studio document; omega dev's page does not", async () => {
    const dev = await (await fetch(`${(await start()).url}/docs`)).text();
    expect(dev).not.toContain('href="/openapi.json"');
    expect(dev).not.toContain("LangGraph-compatible API:");
    const serve = await (await fetch(`${(await start({ identity: { mode: "serve" } })).url}/docs`)).text();
    expect(serve).toContain('href="/studio/v1/openapi.json"');
    expect(serve).toContain('LangGraph-compatible API: <a href="/openapi.json">/openapi.json</a>');
  });
});

// Supplemental conformance coverage after the initial behavioral RED seal.
it("covers explicit fake-token success without retaining token bytes in conformance diagnostics", async () => {
  const token = "row51-synthetic-conformance-token";
  let finish!: (code: number) => void;
  const pending = new Promise<number>((resolve) => { finish = resolve; });
  const server = await start({ deploy: async (emit) => { emit({ accessToken: token }); return pending; } });
  const report = await runStudioShapeSuite({ baseUrl: server.url, token: TOKEN, deploy: "injected-fake", finishDeploy: async () => {
    finish(0);
    for (let i = 0; i < 20; i++) {
      const snapshot = await (await fetch(`${server.url}/studio/v1/deploy`)).json();
      if (snapshot.state === "succeeded") return;
    }
    throw new Error("Synthetic deployment did not settle");
  } });
  expect(report.checks.filter((check) => !check.ok)).toEqual([]);
  expect(report.uncovered).toEqual([]);
  expect(report.checks.some((check) => check.operationId === "getDeployToken" && check.status === 200)).toBe(true);
  expect(JSON.stringify(report)).not.toContain(token);
  expect(report.ok).toBe(true);
}, 60_000);
