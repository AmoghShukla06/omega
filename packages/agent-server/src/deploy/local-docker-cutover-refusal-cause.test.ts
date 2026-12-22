// lane cause (C3): a candidate whose activate reply is 409 activation_conflict with a fixed refusal cause makes the
// managed deploy's reconciliation error name that refusal. Evidence class: Scripted Docker simulation, NOT live Docker proof.
// Real deployLocalDocker orchestration and record files; Docker, the control exec reply (testing/control-exec-fake.ts) and HTTP
// health are simulated. Harness copied from ome57-cause-activation-failure-restores.test.ts.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, localRecordGeneration, readControlCredential, readLocalRecord, recordDirectory, writeControlCredential, writeLocalRecord } from "./local-record.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;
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

// Copied from stateful-revision-deploy.test.ts (immutable container ids), plus a dead-container overlay:
// a dead id refuses exec and inspects as an exited State, exactly as provenDeadContainer requires.
function scriptedDocker() {
  const calls: string[][] = [];
  const control = controlExecFake();
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id: string }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const images = new Map<string, string>();
  const dead = new Set<string>();
  // Docker's restart policy, per immutable id: `docker run --restart P`, changed only by `docker update --restart P <id>`.
  // A crash under any policy but "no" makes Docker bring the same id back as a NEW process (incarnation): the
  // container inspects as restarting once, then as running again, and the new boot re-prepares at its start-up generation.
  const policies = new Map<string, string>();
  const launches = new Map<string, { args: readonly string[]; options: Parameters<DockerRunner>[1] }>();
  const restarting = new Set<string>();
  const restarts = new Map<string, number>();
  const crash = (id: string) => {
    for (const item of containers.values()) if (item.id === id) item.running = false;
    if ((policies.get(id) ?? "no") === "no") { dead.add(id); return; }
    restarting.add(id);
  };
  const overrides: Array<(args: readonly string[]) => DockerResult | undefined> = [];
  let identity = 0;
  const nextId = () => (++identity).toString(16).padStart(64, "0");
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const docker: DockerRunner = async (args, options) => {
    calls.push([...args]);
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    for (const override of overrides) { const hit = override(args); if (hit) return hit; }
    if (args[0] === "update" && args[1] === "--restart" && args.length === 4) {
      const target = [...containers.values()].find((item) => item.id === args[3]);
      if (!target) return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args[3]}` };
      policies.set(target.id, args[2]!);
      return result(target.id);
    }
    if (args[0] === "container" && args[1] === "inspect" && args.includes("{{json .State}}") && restarting.has(args.at(-1)!)) {
      const id = args.at(-1)!;
      restarting.delete(id);
      // Docker restarts the process under the same id: a new incarnation, unrelated to the captured one.
      restarts.set(id, (restarts.get(id) ?? 0) + 1);
      control.started(launches.get(id)!.args, id, launches.get(id)!.options);
      for (const item of containers.values()) if (item.id === id) item.running = true;
      return result(JSON.stringify({ Status: "restarting", Running: true, Restarting: true, ExitCode: 137, RestartCount: restarts.get(id),
        StartedAt: "2026-11-18T00:00:00Z", FinishedAt: "2026-11-18T00:00:01Z" }));
    }
    if (args[0] === "exec" && restarting.has(args[4]!)) {
      return { code: 1, stdout: "", stderr: `Error response from daemon: Container ${args[4]} is restarting, wait until the container is running` };
    }
    if (args[0] === "exec") {
      if (dead.has(args[4]!)) return { code: 1, stdout: "", stderr: `Error response from daemon: container ${args[4]} is not running` };
      return control.exec(args, options);
    }
    if (args[0] === "container" && args[1] === "inspect" && args.includes("{{json .State}}") && dead.has(args.at(-1)!)) {
      return { ...OK, stdout: JSON.stringify({ Status: "exited", Running: false, ExitCode: 137, FinishedAt: "2026-11-18T00:00:00Z" }) };
    }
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
    if (args[0] === "container" && args[1] === "inspect" && args.includes("{{.HostConfig.RestartPolicy.Name}}")) {
      const policy = policies.get(args.at(-1)!);
      return policy === undefined ? { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args.at(-1)}` } : result(policy);
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const ref = args.at(-1)!;
      const item = args[0] === "container" ? containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref) : volumes.get(ref);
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
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels: labelsFrom(args), running: true, port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1]), id
      });
      control.started(args, id, options);
      policies.set(id, args.includes("--restart") ? args[args.indexOf("--restart") + 1]! : "no");
      launches.set(id, { args: [...args], options });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const ref = args.at(-1)!;
      const item = containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref);
      if (item) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) for (const [name, item] of containers) {
        if (name === ref || item.id === ref) containers.delete(name);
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
  return {
    docker: loopbackGateFake(docker), calls, containers, control, dead, overrides, policies, restarts, crash,
    fetch(input: string) {
      const url = new URL(input);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("Fixture only supports loopback");
      const live = [...containers.values()].find((item) => item.running && item.port === Number(url.port));
      if (!live || !control.active(live.id)) return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      return new Response(JSON.stringify(url.pathname === "/health"
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof scriptedDocker>;
beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "ome57-cause-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(probe);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port: number, extra: Partial<Parameters<typeof deployLocalDocker>[0]> = {}) => deployLocalDocker({ projectPath: root, docker: fake.docker, port,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 }, ...extra });
const probe: typeof waitForHealth = async (base, options = {}) => {
  const response = fake.fetch(`${base}/health`);
  const body = await response.json();
  if (response.status !== 200 || body.deployment?.revision !== options.revision) throw new Error("Scripted candidate not ready");
  return body;
};
const isExec = (args: readonly string[], id: string, action: string) => args[0] === "exec" && args[4] === id && args[8] === action;

const FIXED = ["Revision admission refused: stopped", "Revision admission refused: generation", "Revision admission refused: tickets", "Revision ownership lost"] as const;
const failureOf = (port: number) => deploy(port).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));

describe("OME57-DOCKER: managed cutover names the candidate's activation refusal", () => {
  it.each(FIXED)("OME57-DOCKER-1: activate reply 409 with cause %s appears in the reconciliation error", async cause => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let activates = 0;
    fake.overrides.push((args) => {
      if (args[0] !== "exec" || args[8] !== "activate" || args[4] === oldId) return undefined;
      activates += 1;
      return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause } }), stderr: "" };
    });
    const message = await failureOf(18081);
    expect(activates).toBeGreaterThan(0);
    expect(message).toBeDefined();
    expect(message).toContain(`The candidate's activation was refused: ${cause}.`);
    // The old revision is untouched and still serves.
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
  });

  it("OME57-DOCKER-2 GUARD: a 409 without a cause, or with arbitrary cause text, never prints a refusal", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let body: unknown = { error: "activation_conflict" };
    fake.overrides.push((args) => args[0] === "exec" && args[8] === "activate" && args[4] !== oldId
      ? { code: 0, stdout: JSON.stringify({ status: 409, body }), stderr: "" } : undefined);
    const bare = await failureOf(18081);
    expect(bare).toBeDefined();
    expect(bare).not.toContain("activation was refused");
    body = { error: "activation_conflict", cause: "marker-arb /home/alice/.config" };
    const arbitrary = await failureOf(18082);
    expect(arbitrary).toBeDefined();
    expect(arbitrary).not.toContain("activation was refused");
    expect(arbitrary).not.toContain("marker-arb");
  });

  it("C1273: a definite 409 tickets refusal stops and removes the failed candidate, clears pendingCutover, and lets the next deploy succeed", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    // Simulate real Docker stop semantics: stopping a container moves it to dead/exited state so provenDeadContainer confirms it.
    fake.overrides.push((args) => {
      if (args[0] === "stop" && args.at(-1) !== oldId) {
        const ref = args.at(-1)!;
        fake.dead.add(ref);
        for (const item of fake.containers.values()) if (item.id === ref) item.running = false;
        return OK;
      }
      return undefined;
    });
    let refuseOnce = true;
    fake.overrides.push((args) => {
      if (refuseOnce && args[0] === "exec" && args[8] === "activate" && args[4] !== oldId) {
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    const message = await failureOf(18081);
    expect(message).toContain("The candidate's activation was refused: Revision admission refused: tickets.");
    expect(message).toContain("Its candidate container was removed.");
    // No wedge left behind: pendingCutover is cleared, candidate container & its retired credential are gone, and rev 1 stays live.
    expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
    expect(readControlCredential(root, NAME, 2)).toBeUndefined();
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });

    // Once the refusal condition clears, the next deploy proceeds cleanly without manual intervention.
    refuseOnce = false;
    const settled = await deploy(18082);
    expect(settled.revision).toBe(3);
    expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
  });

  it("retries transient Revision admission refused: tickets under steady traffic and succeeds once tickets settle", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let ticketRefusals = 0;
    fake.overrides.push((args) => {
      if (args[0] === "exec" && args[8] === "activate" && args[4] !== oldId && ticketRefusals < 3) {
        ticketRefusals += 1;
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    const deployed = await deploy(18081);
    expect(ticketRefusals).toBe(3);
    expect(deployed.revision).toBe(2);
    expect(readLocalRecord(root, NAME)?.current).toBe(2);
    expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
  });

  it("bounds tickets retries by explicit healthTimeoutMs beyond 4s and succeeds once capacity frees", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    const baseNow = Date.now();
    let offsetMs = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => baseNow + offsetMs);
    let ticketRefusals = 0;
    fake.overrides.push((args) => {
      if (args[0] === "exec" && args[8] === "activate" && args[4] !== oldId && ticketRefusals < 2) {
        ticketRefusals += 1;
        offsetMs += 4_500;
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    try {
      const deployed = await deploy(18081, { healthTimeoutMs: 12_000 });
      expect(ticketRefusals).toBe(2);
      expect(deployed.revision).toBe(2);
      expect(readLocalRecord(root, NAME)?.current).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("stops retrying persistent tickets refusal immediately when AbortSignal aborts", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let attempts = 0;
    const controller = new AbortController();
    fake.overrides.push((args) => {
      if (args[0] === "exec" && args[8] === "activate" && args[4] !== oldId) {
        attempts += 1;
        if (attempts === 1) controller.abort();
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    const startedAt = Date.now();
    const abortedMessage = await deploy(18081, { healthTimeoutMs: 30_000, signal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error instanceof Error ? error.message : String(error)
    );
    // 1 activation attempt (aborted before any retry) + 1 reconciliation probe.
    expect(attempts).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(abortedMessage).toContain("Revision admission refused: tickets");
  });

  it("stops retrying persistent tickets refusal once explicit healthTimeoutMs expires", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let attempts = 0;
    fake.overrides.push((args) => {
      if (args[0] === "exec" && args[8] === "activate" && args[4] !== oldId) {
        attempts += 1;
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    const startedAt = Date.now();
    const boundedMessage = await deploy(18081, { healthTimeoutMs: 150 }).then(
      () => undefined,
      (error: unknown) => error instanceof Error ? error.message : String(error)
    );
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(attempts).toBeLessThan(10);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(boundedMessage).toContain("Revision admission refused: tickets");
  });

  it("closes the predecessor revision barrier on tickets refusal so steady traffic pauses and releases it on completion or timeout", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let barrierClosed = false;
    let barrierReleased = false;
    let ticketRefusals = 0;
    fake.overrides.push((args) => {
      if (args[0] === "exec" && args[4] === oldId && args[8] === "overlap/barrier/close") {
        barrierClosed = true;
        return { code: 0, stdout: JSON.stringify({ status: 200, body: { closed: true, pendingTickets: 1 } }), stderr: "" };
      }
      if (args[0] === "exec" && args[4] === oldId && args[8] === "overlap/barrier/release") {
        barrierReleased = true;
        return { code: 0, stdout: JSON.stringify({ status: 200, body: { released: true } }), stderr: "" };
      }
      // Keep refusing until the predecessor barrier is closed, simulating continuous steady traffic.
      if (args[0] === "exec" && args[8] === "activate" && args[4] !== oldId && (!barrierClosed || ticketRefusals < 2)) {
        ticketRefusals += 1;
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    const deployed = await deploy(18081, { healthTimeoutMs: 5_000 });
    expect(barrierClosed).toBe(true);
    expect(barrierReleased).toBe(true);
    expect(ticketRefusals).toBe(2);
    expect(deployed.revision).toBe(2);
    expect(readLocalRecord(root, NAME)?.current).toBe(2);

    // Timeout case: if tickets never drain, the barrier is still released in finally so the live revision resumes traffic.
    const rev2Id = fake.containers.get(NAMES.container(2))!.id;
    let closeCalls = 0;
    let releaseCalls = 0;
    fake.overrides.push((args) => {
      if (args[0] === "exec" && args[4] === rev2Id && args[8] === "overlap/barrier/close") {
        closeCalls += 1;
        return { code: 0, stdout: JSON.stringify({ status: 200, body: { closed: true, pendingTickets: 2 } }), stderr: "" };
      }
      if (args[0] === "exec" && args[4] === rev2Id && args[8] === "overlap/barrier/release") {
        releaseCalls += 1;
        return { code: 0, stdout: JSON.stringify({ status: 200, body: { released: true } }), stderr: "" };
      }
      if (args[0] === "exec" && args[8] === "activate" && args[4] !== rev2Id) {
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    const failed = await deploy(18082, { healthTimeoutMs: 120 }).then(() => undefined, (err: unknown) => err instanceof Error ? err.message : String(err));
    expect(failed).toContain("Revision admission refused: tickets");
    expect(closeCalls).toBe(1);
    expect(releaseCalls).toBe(1);
  });

  it("releases the barrier with retries in finally even when the close exec times out or fails before abort", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    const controller = new AbortController();
    let closeAttempts = 0;
    let releaseAttempts = 0;
    fake.overrides.push((args) => {
      if (args[0] === "exec" && args[4] === oldId && args[8] === "overlap/barrier/close") {
        closeAttempts += 1;
        // Simulate client timeout after server-side close, followed immediately by abort so the loop exits.
        controller.abort();
        return { code: 124, stdout: "", stderr: "timed out" };
      }
      if (args[0] === "exec" && args[4] === oldId && args[8] === "overlap/barrier/release") {
        releaseAttempts += 1;
        if (releaseAttempts < 3) return { code: 1, stdout: "", stderr: "transient exec error" };
        return { code: 0, stdout: JSON.stringify({ status: 200, body: { released: true } }), stderr: "" };
      }
      if (args[0] === "exec" && args[8] === "activate" && args[4] !== oldId) {
        return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict", cause: "Revision admission refused: tickets" } }), stderr: "" };
      }
      return undefined;
    });
    const failed = await deploy(18081, { healthTimeoutMs: 5_000, signal: controller.signal }).then(
      () => undefined,
      (err: unknown) => err instanceof Error ? err.message : String(err)
    );
    expect(failed).toContain("Revision admission refused: tickets");
    expect(closeAttempts).toBe(1);
    expect(releaseAttempts).toBe(3);
  });
});
