// Real serve front/proxy/Studio/worker/store; deterministic local fixture, not a live provider. A projects read handler that
// throws names no project: each run read whose items name a tracing project answers as it does for a refused projects read
// (its run, project null, no deletedProject), and a bulk cancel answers its ordinary result, not a server error.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioRunListItem, StudioRunListPage, StudioTracingProject } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-list-projects-throws-token-00";
const NAME = "zz-hidden-throwing-project-name-5207";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Threads, runs and annotation queues allow; the projects handler allows a write (a create stamps the owner) and throws on a read.
const POLICY = `
  export const auth = {
    authenticate: () => ({ kind: 'user', id: 'alice' }),
    auth: {
      threads: request => request.operationId === 'createThread' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true },
      runs: () => ({ allow: true }),
      annotationQueues: () => ({ allow: true }),
      projects: request => {
        if (request.action === 'read') throw new Error('projects policy store is unreachable');
        return request.operationId === 'createProject' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true };
      }
    }
  };
`;

// The same, but the projects read allows with a filter that throws once inspected (a revoked proxy): the run read's own decision
// answers, naming no project.
const POLICY_FILTER_THROWS = POLICY.replace(
  "if (request.action === 'read') throw new Error('projects policy store is unreachable');",
  "if (request.action === 'read') { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return { allow: true, filter: proxy }; }"
);

type Call = (method: string, pathname: string, body?: unknown) => Promise<Response>;

async function fixture(policy = POLICY): Promise<Call> {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-list-projects-throws-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), policy);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return (method, pathname, body) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-omega-actor": "alice", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
}

/** A thread, a tracing project named NAME, and one run of the thread recorded into it. */
async function seed(call: Call) {
  const thread = await call("POST", "/studio/v1/threads", {});
  expect(thread.status, await thread.clone().text()).toBe(201);
  const threadId = (await thread.json() as { id: string }).id;
  const made = await call("POST", "/studio/v1/projects", { name: NAME });
  expect(made.status, await made.clone().text()).toBe(201);
  const project = (await made.json() as { project: StudioTracingProject }).project;
  const started = await call("POST", `/studio/v1/threads/${threadId}/runs`, { entry: "greet", input: "Ada", project: project.id });
  const run = await started.json() as { id: string; traceId: string };
  expect(started.status, JSON.stringify(run)).toBe(200);
  return { threadId, project, run };
}

function expectUnnamed(label: string, text: string, item: StudioRunListItem | undefined, project: StudioTracingProject) {
  expect(item, label).toBeDefined();
  expect.soft(item!.project, label).toBeNull();
  expect.soft(item, label).not.toHaveProperty("deletedProject");
  expect.soft(text, label).not.toContain(project.id);
  expect.soft(text, label).not.toContain(NAME);
}

async function expectListUnnamed(call: Call, route: string, runId: string, project: StudioTracingProject, phase: string) {
  const response = await call("GET", route);
  const text = await response.text();
  expect(response.status, `${phase} ${route} ${text}`).toBe(200);
  expectUnnamed(`${phase} ${route}`, text, (JSON.parse(text) as StudioRunListPage).runs.find((entry) => entry.id === runId), project);
}

async function expectClaimUnnamed(call: Call, runId: string, project: StudioTracingProject, phase: string) {
  const made = await call("POST", "/studio/v1/annotation-queues", { name: `Review ${phase}` });
  const madeText = await made.text();
  expect(made.status, madeText).toBe(201);
  const queueId = (JSON.parse(madeText) as { queue: { id: string } }).queue.id;
  const added = await call("POST", `/studio/v1/annotation-queues/${queueId}/items`, { runIds: [runId] });
  expect(added.status, await added.text()).toBe(200);
  const claimed = await call("POST", `/studio/v1/annotation-queues/${queueId}/next`);
  const text = await claimed.text();
  expect(claimed.status, `${phase} claim ${text}`).toBe(200);
  const answer = JSON.parse(text) as { item: { runId: string }; run: StudioRunListItem };
  expect(answer.item.runId).toBe(runId);
  expectUnnamed(`${phase} claim`, text, answer.run, project);
}

describe("a projects read handler that throws names no project and fails no run read", () => {
  it("the run list answers 200 with the run, naming no live or deleted project", async () => {
    const call = await fixture();
    const { project, run } = await seed(call);
    await expectListUnnamed(call, "/studio/v1/runs", run.id, project, "live");
    await expectListUnnamed(call, `/studio/v1/runs?traceId=${encodeURIComponent(run.traceId)}`, run.id, project, "live");
    const deleted = await call("DELETE", `/studio/v1/projects/${project.id}`);
    expect(deleted.status, await deleted.text()).toBe(200);
    await expectListUnnamed(call, "/studio/v1/runs", run.id, project, "deleted");
  }, 120_000);

  it("a thread's run list answers 200 with the run, naming no live or deleted project", async () => {
    const call = await fixture();
    const { threadId, project, run } = await seed(call);
    await expectListUnnamed(call, `/studio/v1/threads/${threadId}/runs`, run.id, project, "live");
    const deleted = await call("DELETE", `/studio/v1/projects/${project.id}`);
    expect(deleted.status, await deleted.text()).toBe(200);
    await expectListUnnamed(call, `/studio/v1/threads/${threadId}/runs`, run.id, project, "deleted");
  }, 120_000);

  it("a bulk cancel by thread or by run ids answers 200 with its cancelled and skipped runs", async () => {
    const call = await fixture();
    const { threadId, project, run } = await seed(call);
    // The run has ended: a thread's selection holds only queued and running runs, and a named ended run is skipped.
    for (const [body, result] of [[{ threadId, status: "all" }, { cancelled: [], skipped: [] }], [{ runIds: [run.id] }, { cancelled: [], skipped: [run.id] }]] as const) {
      const response = await call("POST", "/studio/v1/runs/cancel", body);
      const text = await response.text();
      expect(response.status, `${JSON.stringify(body)} ${text}`).toBe(200);
      expect(JSON.parse(text), JSON.stringify(body)).toMatchObject(result);
      expect.soft(text).not.toContain(project.id);
      expect.soft(text).not.toContain(NAME);
    }
  }, 120_000);

  it("an annotation queue claim answers 200 with its run, naming no live or deleted project", async () => {
    const call = await fixture();
    const { project, run } = await seed(call);
    await expectClaimUnnamed(call, run.id, project, "live");
    const deleted = await call("DELETE", `/studio/v1/projects/${project.id}`);
    expect(deleted.status, await deleted.text()).toBe(200);
    await expectClaimUnnamed(call, run.id, project, "deleted");
  }, 120_000);
});

describe("a projects read allow whose filter throws once inspected names no project and fails no run read", () => {
  it("the run list and a thread's run list answer 200 with the run, naming no live or deleted project", async () => {
    expect(POLICY_FILTER_THROWS).not.toBe(POLICY);
    const call = await fixture(POLICY_FILTER_THROWS);
    const { threadId, project, run } = await seed(call);
    for (const route of ["/studio/v1/runs", `/studio/v1/threads/${threadId}/runs`]) await expectListUnnamed(call, route, run.id, project, "live");
    const deleted = await call("DELETE", `/studio/v1/projects/${project.id}`);
    expect(deleted.status, await deleted.text()).toBe(200);
    for (const route of ["/studio/v1/runs", `/studio/v1/threads/${threadId}/runs`]) await expectListUnnamed(call, route, run.id, project, "deleted");
  }, 120_000);

  it("an annotation queue claim answers 200 with its run, naming no project", async () => {
    const call = await fixture(POLICY_FILTER_THROWS);
    const { project, run } = await seed(call);
    await expectClaimUnnamed(call, run.id, project, "live");
  }, 120_000);
});
