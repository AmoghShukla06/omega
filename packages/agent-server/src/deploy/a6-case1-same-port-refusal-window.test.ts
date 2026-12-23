// CASE 1: what the deployment URL does while a managed redeploy replaces the old revision. A managed local Docker
// deployment has no front, so tests 1-2 pin the truthful frontless contract instead of a never-refuses promise.
// Evidence class: scripted Docker simulation with REAL loopback HTTP listeners, in-process. NOT live Docker proof.
//  - Tests 1-2 run the real deployLocalDocker managed path (real record files, real lifecycle lock, real
//    waitForHealth/fetch). Only Docker is scripted: `docker run --publish 127.0.0.1:P:...` binds a real HTTP
//    server on 127.0.0.1:P for that container, `docker stop`/`rm` closes it, `docker start` rebinds it. The managed
//    control protocol is the shared scripted controlExecFake. A poller hits the deployment URL continuously AND a
//    checkpoint connection is attempted at every Docker call the redeploy makes, so a refusal window is observed
//    deterministically rather than by timing luck.
//  - Test 3 pins the front-proxy component (front-proxy.ts) the managed path would need: FRONT_FORWARDER_SCRIPT and
//    FRONT_CONTROL_SCRIPT run as real child node processes on loopback (path/port substituted), retargeted through
//    the real retargetFront. Real loopback TCP/HTTP; no Docker.
// Contract (packages/cli/src/deploy-command.ts help and docs/public-docs/reference/cli/deploy.md): "A same-port
// managed redeploy has no front: the URL refuses connections for a short window while the old revision stops and the
// new one starts." Nothing creates a front (LocalDockerDeployOptions has no `front` field; frontRunArgs/retargetFront
// have no product callers), so the help no longer offers one. Test 1 pins that the refusal window exists and, in this
// simulation, is bounded by Docker calls: it opens at `docker stop` of the old revision and closes when the new
// revision's `docker run` returns (the scripted run binds its listener at once; with real Docker the window lasts
// until the new serve process listens). Test 2 requests a different port, so the URL moves to the candidate by design; the old URL
// keeps serving until the old revision stops after the cutover.
import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, get, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, readLocalRecord } from "./local-record.js";
import { FRONT_CONTROL_SCRIPT, FRONT_FORWARDER_SCRIPT, FRONT_TARGET_PATH, retargetFront } from "./front-proxy.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;
const cleanups: Array<() => unknown> = [];

function labelsFrom(args: readonly string[]): Labels {
  const labels: Labels = {};
  args.forEach((arg, index) => {
    if (arg !== "--label") return;
    const text = args[index + 1]!;
    const at = text.indexOf("=");
    labels[text.slice(0, at)] = text.slice(at + 1);
  });
  return labels;
}
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

type Probe = { ok: true; revision: number | null; status: number } | { ok: false; code: string };
/** One fresh TCP connection (agent: false) to GET url/health. */
function probe(url: string): Promise<Probe> {
  return new Promise((resolve) => {
    const request = get(`${url}/health`, { agent: false, timeout: 2_000 }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("error", (error: NodeJS.ErrnoException) => resolve({ ok: false, code: error.code ?? error.message }));
      response.once("end", () => {
        let revision: number | null = null;
        try { revision = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { deployment?: { revision?: number } }).deployment?.revision ?? null; } catch { /* non-JSON */ }
        resolve({ ok: true, revision, status: response.statusCode ?? 0 });
      });
    });
    request.once("timeout", () => request.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    request.once("error", (error: NodeJS.ErrnoException) => resolve({ ok: false, code: error.code ?? error.message }));
  });
}
/** Continuous poller over the stable URL; every outcome is kept in order. */
function startPoller(url: string) {
  const outcomes: Probe[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      outcomes.push(await probe(url));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  })();
  return { outcomes, stop: async () => { running = false; await loop; return outcomes; } };
}

// Adapted from stateful-revision-deploy.test.ts (immutable ids, controlExecFake), with each container's published
// port backed by a REAL loopback HTTP server for as long as the scripted container is running.
function scriptedDocker() {
  const calls: string[][] = [];
  const control = controlExecFake();
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id: string; server: Server }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const images = new Map<string, string>();
  let identity = 0;
  const nextId = () => (++identity).toString(16).padStart(64, "0");
  const hooks = { beforeCall: async (_args: readonly string[]) => {} };
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (filter.startsWith("publish=")) return [...containers.values()].some((item) => item.labels === labels && item.running && item.port === Number(filter.slice(8)));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const backend = (id: string, labels: Labels) => createServer((req, res) => {
    const revision = Number(labels[LABELS.revision]);
    if (req.url === "/health") {
      if (!control.active(id)) { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ status: "unhealthy" })); return; }
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: "ok", worker: "ready", deployment: { name: NAME, revision } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
  });
  const bind = (server: Server, port: number) => new Promise<boolean>((resolve) => {
    const onError = () => { server.off("listening", onListening); resolve(false); };
    const onListening = () => { server.off("error", onError); resolve(true); };
    server.once("error", onError).once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
  const find = (ref: string) => containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref);
  const docker: DockerRunner = async (args, options) => {
    calls.push([...args]);
    await hooks.beforeCall(args);
    if (args[0] === "exec") return control.exec(args, options);
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) return result(JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Config: { Labels: {
        [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT
      }, Env: ["NODE_VERSION=22.23.3"] } }]));
      const image = [...images].find(([tag, id]) => tag === args.at(-1) || id === args.at(-1));
      if (!image) return { code: 1, stdout: "", stderr: "No such image" };
      return result(JSON.stringify({ id: image[1], labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME }, tags: [image[0]] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map(([tag, id]) => format === "{{.Tag}}" ? tag.split(":")[1]! : format === "{{.ID}}" ? id : tag).join("\n"));
    }
    if (args[0] === "build") { images.set(args[args.indexOf("--tag") + 1]!, `sha256:${nextId()}`); return OK; }
    if (args[0] === "container" && args[1] === "ls") {
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const ref = args.at(-1)!;
      const item = args[0] === "container" ? find(ref) : volumes.get(ref);
      if (!item) return { code: 1, stdout: "", stderr: `No such ${args[0]}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id") && "id" in item) return result(JSON.stringify({ id: item.id, labels: item.labels }));
      if (format.includes(".CreatedAt") && "createdAt" in item) return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = "running" in item && item.running;
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${nextId()}` });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    if (args[0] === "run" && args.includes("--detach")) {
      const id = nextId();
      const labels = labelsFrom(args);
      const port = Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
      const server = backend(id, labels);
      // Docker refuses to create a container whose host port is taken.
      if (!await bind(server, port)) return { code: 125, stdout: "", stderr: `Bind for 127.0.0.1:${port} failed: port is already allocated` };
      containers.set(args[args.indexOf("--name") + 1]!, { labels, running: true, port, id, server });
      control.started(args, id, options);
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = find(args.at(-1)!);
      if (item && args[0] === "stop" && item.running) { item.running = false; await closeServer(item.server); }
      if (item && args[0] === "start" && !item.running) {
        if (!await bind(item.server, item.port)) return { code: 125, stdout: "", stderr: "port is already allocated" };
        item.running = true;
      }
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) for (const [name, item] of containers) {
        if (name === ref || item.id === ref) { containers.delete(name); await closeServer(item.server); }
      }
      return OK;
    }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) for (const [tag, id] of images) if (tag === ref || id === ref) images.delete(tag);
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected scripted Docker operation: ${args[0]} ${args[1]}`);
  };
  return { docker: loopbackGateFake(docker), calls, containers, control, hooks,
    dispose: async () => { for (const item of containers.values()) await closeServer(item.server); } };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof scriptedDocker>;
beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "a6-case1-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await fake.dispose();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port: number) => deployLocalDocker({ projectPath: root, docker: fake.docker, port, healthTimeoutMs: 10_000,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });

/** Observe the stable URL continuously and at every Docker call the redeploy makes. */
async function observeRedeploy(url: string, redeploy: () => Promise<{ url: string; revision: number }>) {
  const checkpoints: Array<{ call: string; outcome: Probe }> = [];
  fake.hooks.beforeCall = async (args) => { checkpoints.push({ call: args.slice(0, 2).join(" "), outcome: await probe(url) }); };
  const poller = startPoller(url);
  let deployed: { url: string; revision: number } | undefined;
  try { deployed = await redeploy(); }
  finally {
    fake.hooks.beforeCall = async () => {};
    await poller.stop();
  }
  const after = await probe(url);
  const all = [...poller.outcomes, ...checkpoints.map((item) => item.outcome), after];
  const refused = [...poller.outcomes.filter((item) => !item.ok).map((item) => `poll:${(item as { code: string }).code}`),
    ...checkpoints.filter((item) => !item.outcome.ok).map((item) => `at docker ${item.call}:${(item.outcome as { code: string }).code}`),
    ...(after.ok ? [] : [`after:${after.code}`])];
  const revisions = all.flatMap((item) => item.ok && item.status === 200 && item.revision !== null ? [item.revision] : []);
  return { deployed: deployed!, refused, revisions, after, checkpoints, polls: poller.outcomes };
}

describe("CASE 1: a managed local Docker redeploy is frontless (deployLocalDocker, scripted Docker + real loopback)", () => {
  it("same-port managed redeploy (the default: port = record.port): the URL refuses only between the old revision's stop and the new one's run", async () => {
    const port = await freePort();
    const first = await deploy(port);
    expect(first.revision).toBe(1);
    expect(readLocalRecord(root, NAME)?.managed).toBeDefined();
    const stable = first.url;
    expect((await probe(stable))).toMatchObject({ ok: true, status: 200, revision: 1 });

    const seen = await observeRedeploy(stable, () => deploy(port));
    expect(seen.deployed.revision).toBe(2);
    expect(seen.deployed.url).toBe(stable);
    expect(seen.after).toMatchObject({ ok: true, status: 200, revision: 2 });
    // Frontless: a refusal window is present...
    expect(seen.refused.length, `connection errors on ${stable} during the same-port redeploy`).toBeGreaterThan(0);
    // ...and bounded by Docker calls: every checkpoint before the old revision's stop answers revision 1, every
    // checkpoint after the new revision's run answers revision 2, and only the run itself (probed while nothing
    // holds the port) refuses.
    const calls = seen.checkpoints.map((item) => item.call);
    const stop = calls.indexOf("stop --time"), run = calls.lastIndexOf("run --label");
    expect(stop, `docker calls: ${calls.join(", ")}`).toBeGreaterThan(-1);
    expect(run).toBe(stop + 1);
    const answered = (from: number, to: number) => seen.checkpoints.slice(from, to).map((item) => item.outcome.ok ? (item.outcome as { revision: number | null }).revision : "refused");
    expect(answered(0, stop + 1).every((revision) => revision === 1)).toBe(true);
    expect(answered(run, run + 1)).toEqual(["refused"]);
    expect(answered(run + 1, calls.length).every((revision) => revision === 2)).toBe(true);
    // One contiguous window: revision 1, then refusals, then revision 2; the old revision never answers again.
    const order = ["1", "refused", "2"];
    const ranks = seen.polls.map((item) => order.indexOf(item.ok ? String(item.revision) : "refused"));
    expect(ranks.every((rank, index) => rank !== -1 && (index === 0 || rank >= ranks[index - 1]!)), `polls: ${ranks.join("")}`).toBe(true);
  });

  it("managed parallel redeploy (distinct candidate port) moves the URL to the candidate; the old URL serves until the old revision stops", async () => {
    const first = await deploy(await freePort());
    const old = first.url;
    expect((await probe(old))).toMatchObject({ ok: true, status: 200, revision: 1 });
    const p2 = await freePort(); // Revision 1 holds its port now, so the system cannot give the same one again.

    const seen = await observeRedeploy(old, () => deploy(p2));
    expect(seen.deployed.revision).toBe(2);
    // The caller asked for another port, so the deployment URL follows the candidate; there is no front to keep it.
    expect(seen.deployed.url).toBe(`http://127.0.0.1:${p2}`);
    expect(seen.deployed.url).not.toBe(old);
    expect(await probe(seen.deployed.url)).toMatchObject({ ok: true, status: 200, revision: 2 });
    // The old URL answers revision 1 at every Docker call up to and including the old revision's stop, which comes
    // after the candidate runs; it refuses only once the old revision has stopped.
    const calls = seen.checkpoints.map((item) => item.call);
    const stop = calls.indexOf("stop --time");
    expect(stop, `docker calls: ${calls.join(", ")}`).toBeGreaterThan(calls.lastIndexOf("run --label"));
    expect(seen.checkpoints.slice(0, stop + 1).every((item) => item.outcome.ok && (item.outcome as { revision: number | null }).revision === 1)).toBe(true);
    expect(seen.after).toMatchObject({ ok: false, code: "ECONNREFUSED" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// GREEN pin of the closest managed component: the front forwarder keeps one stable listener while retargeted.
function spawnNode(source: string, input?: string) {
  const child = spawn(process.execPath, ["-e", source, ...(input === undefined ? [] : ["set"])], { stdio: ["pipe", "pipe", "pipe"] });
  if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  return child;
}
function stdoutLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const at = text.indexOf("\n");
      if (at !== -1) resolve(text.slice(0, at));
    });
    child.once("exit", (code) => reject(new Error(`child exited ${String(code)} before output`)));
  });
}
async function revisionBackend(revision: number) {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ status: "ok", worker: "ready", deployment: { name: NAME, revision } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => closeServer(server));
  return { server, port: (server.address() as { port: number }).port };
}

describe("CASE 1 closest component pin: front forwarder + retargetFront (real child processes, real loopback)", () => {
  it("the forwarder's stable listener never refuses while retargeted from the old to the new backend", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "omega-a6-case1-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const targetPath = path.join(directory, "front-target");
    const subst = (source: string) => source.replaceAll(JSON.stringify(FRONT_TARGET_PATH), JSON.stringify(targetPath));
    const listen = '.listen(8080, "0.0.0.0");';
    expect(FRONT_FORWARDER_SCRIPT).toContain(listen);
    // Only the fixed container port/interface changes; the forwarding logic is the product script verbatim.
    const forwarderSource = subst(FRONT_FORWARDER_SCRIPT).replace(listen,
      '.listen(0, "127.0.0.1", function () { process.stdout.write(String(this.address().port) + "\\n"); });');
    // The fake runner executes the exact retargetFront exec argv's script in a real child node process.
    const docker: DockerRunner = async (args, options) => {
      expect(args.slice(0, 6)).toEqual(["exec", "-i", "-u", "0", "f".repeat(64), "node"]);
      expect(args[7]).toBe(FRONT_CONTROL_SCRIPT);
      const child = spawnNode(subst(args[7]!), String(options?.input ?? ""));
      const line = await stdoutLine(child);
      return { code: 0, stdout: line + "\n", stderr: "" };
    };
    const [oldRev, newRev] = [await revisionBackend(1), await revisionBackend(2)];
    expect(await retargetFront(docker, "f".repeat(64), { generation: 1, host: "127.0.0.1", port: oldRev.port })).toBe(1);
    const forwarder = spawnNode(forwarderSource);
    cleanups.push(() => { forwarder.kill("SIGKILL"); });
    const url = `http://127.0.0.1:${await stdoutLine(forwarder)}`;
    expect(await probe(url)).toMatchObject({ ok: true, revision: 1 });

    const poller = startPoller(url);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await retargetFront(docker, "f".repeat(64), { generation: 2, host: "127.0.0.1", port: newRev.port })).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Old revision retires only after the switch (as the managed path drains N-1 after commit).
    await closeServer(oldRev.server);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const outcomes = await poller.stop();

    expect(outcomes.length).toBeGreaterThan(10);
    expect(outcomes.filter((item) => !item.ok)).toEqual([]);
    const revisions = outcomes.map((item) => (item as { revision: number }).revision);
    expect(revisions[0]).toBe(1);
    expect(revisions.at(-1)).toBe(2);
    // Monotonic: once the new revision answers, the old one never answers again.
    expect(revisions.slice(revisions.indexOf(2)).every((revision) => revision === 2)).toBe(true);
  });
});
