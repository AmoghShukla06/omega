// Deterministic orchestration/control simulation with real record CAS; not live Docker proof.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { abandonPendingCutover, localRecordGeneration, readControlCredential, readLocalRecord, writeLocalRecord } from "./local-record.js";
import { copyActivationRequest } from "./revision-control-client.js";
import { reconcilePendingCutover } from "./revision-cutover.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async original => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner a real namespace check derives (the sha256 of the project's real path), so the labels a run gives a container
  // are the ones the retired-boot reclaim proves before it stops or removes that container.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, projectRoot: string) => createHash("sha256").update(realpathSync(projectRoot)).digest("hex")),
  existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "fixture", OK = { code: 0, stdout: "", stderr: "" };
let root: string, docker: DockerRunner, calls: string[][], events: string[], inputs: Array<{ id: string; action: string; input: unknown }>;
let control: ReturnType<typeof controlExecFake>;
// Each fake container keeps the labels its `docker run` gave it, and inspect reports them as Docker does, so the plain
// deploy's live-container check (refuseForeignLiveContainer) sees this deployment's own managed/prefix/name/owner/revision labels.
let containers: Map<string, { id: string; running: boolean; labels: Record<string, string> }>;
let inspectUnavailable: boolean;
let rmFault: ((id: string) => void) | undefined;
// Docker's stderr for an id it does not have; the CLI's wording differs by version.
let missing: (id: string) => string;
let rmResult: ((id: string) => DockerResult | undefined) | undefined;
const launch = (port = 18551) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockImplementation(async (url, options) => {
    events.push(`health:${url}:${options?.revision}`);
    return { status: "ok" } as never;
  });
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "pending-retry-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  calls = []; events = []; inputs = []; containers = new Map(); control = controlExecFake(); inspectUnavailable = false; rmFault = undefined;
  missing = (id) => `Error response from daemon: No such container: ${id}`; rmResult = undefined;
  let serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (["stop", "rm"].includes(args[0]!)) events.push(`${args[0]}:${args.at(-1)}:current=${readLocalRecord(root, NAME)?.current}`);
    if (args[0] === "exec") {
      if (![...containers.values()].some(item => item.id === args[4] && item.running)) throw new Error("Unavailable boot");
      events.push(`control:${args[8]}:${args[4]}`);
      inputs.push({ id: args[4]!, action: args[8]!, input: JSON.parse(String(options?.input)) });
      return control.exec(args, options);
    }
    if (args[0] === "image" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      events.push(`run:${id}:current=${readLocalRecord(root, NAME)?.current}`);
      const labels = Object.fromEntries(args.flatMap((arg, index) => args[index - 1] === "--label" ? [arg.split(/=(.*)/s).slice(0, 2)] : []));
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, labels });
      control.started(args, id, options);
      return { ...OK, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (inspectUnavailable) return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
      if (!found) return { code: 1, stdout: "", stderr: missing(args.at(-1)!) };
      const format = args[args.indexOf("--format") + 1]!;
      const item = found[1];
      return { ...OK, stdout: format.includes(".Id") ? JSON.stringify({ id: item.id, labels: item.labels })
        : format.includes("json .State") ? JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
          ExitCode: 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" })
        : String(item.running) };
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "rm") rmFault?.(args.at(-1)!);
    const scripted = args[0] === "rm" ? rmResult?.(args.at(-1)!) : undefined;
    if (scripted) return scripted;
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return OK;
  };
  docker = loopbackGateFake(docker);
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    events.push(`entries:${String(input)}`);
    return Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] });
  });
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
async function crashAfterActivation() {
  await launch();
  vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Crash after activation"));
  await expect(launch(18552)).rejects.toThrow(/reconcil/i);
  const pending = readLocalRecord(root, NAME)!.pendingCutover!;
  expect(pending).toBeDefined();
  calls.length = 0; events.length = 0;
  return pending;
}
it("a redeploy after a crash with an activated candidate finalizes it before deploying", async () => {
  const pending = await crashAfterActivation();
  expect(pending).toMatchObject({ candidatePort: 18552 });
  const result = await launch(18553);
  expect(result).toMatchObject({ revision: 3, previousRevision: 2, port: 18553 });
  expect(readLocalRecord(root, NAME)).toMatchObject({ current: 3, managed: { receipt: { committedAdmissionGeneration: 3 } } });
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
  const stop = events.indexOf(`stop:${pending.previous.containerId}:current=2`);
  const health = events.indexOf("health:http://127.0.0.1:18552:2");
  const entries = events.indexOf("entries:http://127.0.0.1:18552/studio/v1/entries");
  expect(health).toBeGreaterThanOrEqual(0);
  expect(entries).toBeGreaterThanOrEqual(0);
  expect(stop).toBeGreaterThan(health);
  expect(entries).toBeLessThan(stop);
  expect(events).toContain(`rm:${pending.previous.containerId}:current=2`);
  expect(events.findIndex(event => event.startsWith("run:"))).toBeGreaterThan(stop);
  // The candidate ran with --restart no; finalizing it gives it crash restarts by exact id, before the old boot stops.
  const update = calls.findIndex(args => args[0] === "update");
  expect(calls[update]).toEqual(["update", "--restart", "unless-stopped", pending.candidateContainerId]);
  expect(update).toBeLessThan(calls.findIndex(args => args[0] === "stop"));
});
it("a redeploy after a crash with a dead candidate compensates through the old controller and proceeds", async () => {
  const pending = await crashAfterActivation();
  containers.get("omega-deploy-fixture-r2")!.running = false;
  const result = await launch(18553);
  expect(result.previousRevision).toBe(1);
  expect(events).toContain(`control:compensate:${pending.previous.containerId}`);
  expect(events).toContain(`rm:${pending.candidateContainerId}:current=1`);
  expect(events.indexOf(`rm:${pending.candidateContainerId}:current=1`)).toBeLessThan(events.findIndex(event => event.startsWith("run:")));
  expect(readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration).toBe(4);
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
});
it("an unknown pending cutover still refuses", async () => {
  const pending = await crashAfterActivation();
  control.hooks.state = async () => { throw new Error("Unknown control outcome"); };
  const before = readLocalRecord(root, NAME);
  await expect(launch(18553)).rejects.toThrow("Pending cutover is unknown; reconcile its endpoint before another deploy.");
  expect(readLocalRecord(root, NAME)).toEqual(before);
  expect(calls.some(args => args[0] === "container" && args[1] === "inspect" && args.at(-1) === pending.candidateContainerId)).toBe(true);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
});
it("transport failure is not evidence of candidate death", async () => {
  await crashAfterActivation();
  inspectUnavailable = true;
  control.hooks.state = async () => { throw new Error("Transport lost"); };
  await expect(launch(18553)).rejects.toThrow(/Pending cutover is unknown/);
  expect(calls.some(args => args[0] === "exec" && args[8] === "compensate")).toBe(false);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
});
it("Docker-confirmed absence permits compensation", async () => {
  const pending = await crashAfterActivation();
  containers.delete("omega-deploy-fixture-r2");
  await launch(18553);
  expect(events).toContain(`control:compensate:${pending.previous.containerId}`);
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
});
it("retry health or strict entries failure retains both captured boots", async () => {
  const pending = await crashAfterActivation();
  vi.mocked(fetch).mockResolvedValue(Response.json({ entries: [] }));
  await expect(launch(18553)).rejects.toThrow(/reconcil/i);
  expect(readLocalRecord(root, NAME)?.pendingCutover).toEqual(pending);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
});

// A candidate whose activation never committed: its control endpoint keeps failing, so the attempt ends with the
// reservation retained and the candidate still "prepared" at the previous boot's admission generation.
async function crashBeforeActivation() {
  await launch();
  control.hooks.activate = async () => { throw new Error("Candidate lost before committing activation"); };
  await expect(launch(18552)).rejects.toThrow(/reconcil/i);
  control.hooks.activate = async () => {};
  const pending = readLocalRecord(root, NAME)!.pendingCutover!;
  expect(pending).toBeDefined();
  expect(control.boots.get(pending.candidateContainerId)?.reply.phase).toBe("prepared");
  expect(pending.previous.receipt.committedAdmissionGeneration).toBe(pending.expectedAdmissionGeneration);
  calls.length = 0; events.length = 0; inputs.length = 0;
  return pending;
}
const candidateName = "omega-deploy-fixture-r2";

it("a redeploy after a dead never-activated candidate abandons the reservation, removes the candidate by exact id and proceeds", async () => {
  const pending = await crashBeforeActivation();
  const before = localRecordGeneration(readLocalRecord(root, NAME));
  containers.get(candidateName)!.running = false;
  const result = await launch(18553);
  expect(result).toMatchObject({ revision: 3, previousRevision: 1, port: 18553 });
  // Authority never moved: no compensation, and the previous boot's receipt is kept as is.
  expect(events.some(event => event.startsWith("control:compensate:"))).toBe(false);
  expect(calls.filter(args => args[0] === "rm" && args.at(-1) === pending.candidateContainerId)).toEqual([["rm", "--force", pending.candidateContainerId]]);
  expect(events.indexOf(`rm:${pending.candidateContainerId}:current=1`)).toBeGreaterThanOrEqual(0);
  expect(events.indexOf(`rm:${pending.candidateContainerId}:current=1`)).toBeLessThan(events.findIndex(event => event.startsWith("run:")));
  expect(calls.some(args => ["stop", "rm"].includes(args[0]!) && args.at(-1) === pending.previous.containerId)).toBe(true);
  expect(readControlCredential(root, NAME, 2)).toBeUndefined();
  // The next candidate is fenced at the untouched generation.
  const run = calls.find(args => args[0] === "run" && args.includes("--detach"))!;
  expect(run[run.indexOf("--revision-admission-generation") + 1]).toBe(String(pending.expectedAdmissionGeneration));
  const record = readLocalRecord(root, NAME)!;
  expect(record.pendingCutover).toBeUndefined();
  expect(localRecordGeneration(record)).toBeGreaterThan(before);
  expect(record.managed?.receipt.committedAdmissionGeneration).toBe(pending.expectedAdmissionGeneration + 1);
});

it("the previousState closure reads the previous boot with its own credential, anchored at its captured receipt", async () => {
  const pending = await crashBeforeActivation();
  containers.get(candidateName)!.running = false;
  const previousCredential = readControlCredential(root, NAME, 1);
  expect(previousCredential).toMatch(/^revision-control-/);
  await launch(18553);
  // Filter to the anchored previousState read (distinguishing it from the subsequent pre-cutover refresh read).
  const reads = inputs.filter(
    item => item.id === pending.previous.containerId && item.action === "state" && item.input.request !== undefined
  );
  expect(reads).toHaveLength(1);
  const receipt = pending.previous.receipt;
  expect(reads[0]!.input).toMatchObject({ credential: previousCredential,
    request: { operationId: receipt.operationId, runtime: receipt.runtime, expectedAdmissionGeneration: receipt.committedAdmissionGeneration - 1 } });
  // The state read happens only after Docker proved the candidate dead, and before anything is removed.
  const inspected = calls.findIndex(args => args[0] === "container" && args[1] === "inspect" && args.at(-1) === pending.candidateContainerId);
  const read = calls.findIndex(args => args[0] === "exec" && args[4] === pending.previous.containerId && args[8] === "state");
  expect(inspected).toBeGreaterThanOrEqual(0);
  expect(inspected).toBeLessThan(read);
  expect(read).toBeLessThan(calls.findIndex(args => args[0] === "rm"));
});

it("a previous boot that cannot confirm its receipt never authorizes abandonment", async () => {
  const pending = await crashBeforeActivation();
  containers.get(candidateName)!.running = false;
  const previous = control.boots.get(pending.previous.containerId)!;
  previous.reply = { ...previous.reply, committedAdmissionGeneration: pending.expectedAdmissionGeneration + 1 } as typeof previous.reply;
  const before = readLocalRecord(root, NAME);
  await expect(launch(18553)).rejects.toThrow(/Pending cutover is unknown/);
  expect(readLocalRecord(root, NAME)).toEqual(before);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
});

it("abandonment is a record CAS: a stale generation is refused and leaves the reservation in place", async () => {
  const pending = await crashBeforeActivation();
  const record = readLocalRecord(root, NAME)!, generation = localRecordGeneration(record);
  const request = copyActivationRequest(pending);
  // A concurrent writer moves the record on after this reader captured its generation.
  writeLocalRecord(root, record, generation);
  const moved = readLocalRecord(root, NAME);
  expect(localRecordGeneration(moved)).toBe(generation + 1);
  expect(() => abandonPendingCutover(root, NAME, generation, request)).toThrow("Stale pending abandonment.");
  expect(readLocalRecord(root, NAME)).toEqual(moved);
  // A different operation is refused at the current generation too.
  expect(() => abandonPendingCutover(root, NAME, generation + 1, { ...request, operationId: "another-operation" })).toThrow("Stale pending abandonment.");
  expect(readLocalRecord(root, NAME)).toEqual(moved);
  // The exact reservation at the current generation is consumed once; a replay of the same abandonment is refused.
  abandonPendingCutover(root, NAME, generation + 1, request);
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
  expect(() => abandonPendingCutover(root, NAME, generation + 1, request)).toThrow("Stale pending abandonment.");
});

it("a crash between abandoning and removing the candidate orphans nothing: the retry removes it by exact id and retires its credential", async () => {
  const pending = await crashBeforeActivation();
  containers.get(candidateName)!.running = false;
  rmFault = (id) => { if (id === pending.candidateContainerId) throw new Error("Deployer crashed before the candidate was removed"); };
  await expect(launch(18553)).rejects.toThrow();
  rmFault = undefined;
  // The candidate is removed before its reservation is released, so a failed removal leaves the reservation naming it.
  expect(readLocalRecord(root, NAME)?.pendingCutover).toEqual(pending);
  expect(readControlCredential(root, NAME, 2)).toMatch(/^revision-control-/);
  await launch(18554);
  expect([...containers.values()].some(item => item.id === pending.candidateContainerId)).toBe(false);
  expect(readControlCredential(root, NAME, 2)).toBeUndefined();
  expect(events.some(event => event.startsWith("control:compensate:"))).toBe(false);
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
});

it("a previous boot that Docker restarted during the pending window still holds authority: the dead candidate is removed and the deploy proceeds", async () => {
  const pending = await crashBeforeActivation();
  // The previous boot (--restart unless-stopped) crashed and came back under the same container id as a new incarnation,
  // which activated restart-<incarnation> at the generation the reservation expected.
  const restarted = control.restart(pending.previous.containerId);
  expect(restarted.committedAdmissionGeneration).toBe(pending.expectedAdmissionGeneration + 1);
  expect(restarted.runtime).not.toEqual(pending.previous.receipt.runtime);
  containers.get(candidateName)!.running = false;
  const result = await launch(18553);
  expect(result).toMatchObject({ revision: 3, previousRevision: 1, port: 18553 });
  expect(events.some(event => event.startsWith("control:compensate:"))).toBe(false);
  expect(calls.filter(args => args[0] === "rm" && args.at(-1) === pending.candidateContainerId)).toEqual([["rm", "--force", pending.candidateContainerId]]);
  expect(readControlCredential(root, NAME, 2)).toBeUndefined();
  // The next candidate is fenced at the restarted boot's generation, not the one it superseded.
  const run = calls.find(args => args[0] === "run" && args.includes("--detach"))!;
  expect(run[run.indexOf("--revision-admission-generation") + 1]).toBe(String(restarted.committedAdmissionGeneration));
  const record = readLocalRecord(root, NAME)!;
  expect(record.pendingCutover).toBeUndefined();
  expect(record.managed?.receipt.committedAdmissionGeneration).toBe(restarted.committedAdmissionGeneration + 1);
});

it("repeated restarts of the previous boot during the pending window still release the reservation at the latest restart receipt", async () => {
  const pending = await crashBeforeActivation();
  control.restart(pending.previous.containerId);
  const latest = control.restart(pending.previous.containerId);
  expect(latest.committedAdmissionGeneration).toBe(pending.expectedAdmissionGeneration + 2);
  containers.get(candidateName)!.running = false;
  await launch(18553);
  expect(events.some(event => event.startsWith("control:compensate:"))).toBe(false);
  const run = calls.find(args => args[0] === "run" && args.includes("--detach"))!;
  expect(run[run.indexOf("--revision-admission-generation") + 1]).toBe(String(latest.committedAdmissionGeneration));
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
  expect([...containers.values()].some(item => item.id === pending.candidateContainerId)).toBe(false);
});

it("a restart receipt from a live candidate's window is not taken without the candidate's proven death", async () => {
  const pending = await crashBeforeActivation();
  control.restart(pending.previous.containerId);
  // The candidate is still running: nothing proves it dead, so nothing is released or removed.
  const before = readLocalRecord(root, NAME);
  await expect(launch(18553)).rejects.toThrow(/Pending cutover is unknown/);
  expect(readLocalRecord(root, NAME)).toEqual(before);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
});

it("a restart after a committed compensation whose candidate removal failed still settles on the retry", async () => {
  const pending = await crashAfterActivation();
  containers.get(candidateName)!.running = false;
  rmFault = (id) => { if (id === pending.candidateContainerId) throw new Error("Docker failed to remove the candidate"); };
  await expect(launch(18553)).rejects.toThrow();
  rmFault = undefined;
  expect(readLocalRecord(root, NAME)?.pendingCutover).toEqual(pending);
  // The previous boot crashed and came back: the in-memory compensation replay is gone, its restart receipt follows it.
  const restarted = control.restart(pending.previous.containerId);
  expect(restarted.committedAdmissionGeneration).toBe(pending.expectedAdmissionGeneration + 3);
  await launch(18554);
  expect([...containers.values()].some(item => item.id === pending.candidateContainerId)).toBe(false);
  expect(readControlCredential(root, NAME, 2)).toBeUndefined();
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
  expect(readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration).toBe(restarted.committedAdmissionGeneration + 1);
});

// Only the previous container's own restart receipt, committed after the generation the reservation expected, proves
// the previous revision holds authority. Each row starts from a real simulated restart of the previous container and
// changes one field of its receipt; the "accepted" row keeps the receipt as is. Two layers refuse the other rows:
// - the bootstrap-<incarnation> and captured-incarnation rows pass the previous boot's state read (readActiveStateForRefresh
//   accepts a bootstrap or restart receipt of the same deployment and revision at generation G+1 or later), so they reach
//   reconcilePendingCutover's restartReceipt check, which refuses them;
// - the other-revision and other-deployment rows are refused earlier, by validateControlReply alone (authority-moved needs
//   the same deployment and revision), and the expected-generation (G) row by readActiveStateForRefresh
//   (minAdmissionGeneration G+1), so reconcilePendingCutover gets no previous state at all. The direct
//   reconcilePendingCutover test below gives restartReceipt those replies too.
type Receipt = ReturnType<ReturnType<typeof controlExecFake>["restart"]>;
const restartRows: ReadonlyArray<readonly [string, boolean, (restarted: Receipt, captured: Receipt, expected: number) => unknown]> = [
  ["the previous boot's restart receipt (accepted)", true, restarted => restarted],
  ["a bootstrap-<incarnation> receipt", false, restarted => ({ ...restarted, operationId: `bootstrap-${restarted.runtime.incarnation}` })],
  ["a restart receipt with the captured incarnation, at a higher generation", false, (restarted, captured) => ({ ...restarted,
    operationId: `restart-${captured.runtime.incarnation}`, runtime: captured.runtime })],
  ["a restart receipt committed at the expected generation", false, (restarted, _captured, expected) => ({ ...restarted,
    committedAdmissionGeneration: expected })],
  ["a restart receipt naming another revision", false, restarted => ({ ...restarted,
    runtime: { ...restarted.runtime, revision: restarted.runtime.revision + 1 } })],
  ["a restart receipt naming another deployment", false, restarted => ({ ...restarted,
    runtime: { ...restarted.runtime, deploymentId: `${restarted.runtime.deploymentId}-other` } })]
];
it.each(restartRows)("restart receipt acceptance: %s", async (_label, accepted, reply) => {
  const pending = await crashBeforeActivation();
  const restarted = control.restart(pending.previous.containerId);
  expect(restarted.committedAdmissionGeneration).toBe(pending.expectedAdmissionGeneration + 1);
  containers.get(candidateName)!.running = false;
  const previous = control.boots.get(pending.previous.containerId)!;
  previous.reply = reply(restarted, pending.previous.receipt, pending.expectedAdmissionGeneration) as typeof previous.reply;
  const before = readLocalRecord(root, NAME), observed = previous.reply;
  if (accepted) {
    await launch(18553);
    expect(events.some(event => event.startsWith("control:compensate:"))).toBe(false);
    expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
    expect([...containers.values()].some(item => item.id === pending.candidateContainerId)).toBe(false);
    return;
  }
  // The reply proves nothing (refused by the state read or by restartReceipt, as listed above), the compensation it falls
  // through to does not commit, the deployment is unknown, the reservation is kept, and nothing is stopped, removed or started.
  await expect(launch(18553)).rejects.toThrow("Pending cutover is unknown; reconcile its endpoint before another deploy.");
  expect(readLocalRecord(root, NAME)).toEqual(before);
  expect(previous.reply).toEqual(observed);
  expect(readControlCredential(root, NAME, 2)).toMatch(/^revision-control-/);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
});

// The same rows given straight to reconcilePendingCutover as the previous boot's state, with no state-read validation in
// front: restartReceipt alone must accept the previous container's restart receipt and refuse every other row.
it.each(restartRows)("restart receipt check in reconcilePendingCutover: %s", async (_label, accepted, reply) => {
  const pending = await crashBeforeActivation();
  const restarted = control.restart(pending.previous.containerId);
  const prior = reply(restarted, pending.previous.receipt, pending.expectedAdmissionGeneration);
  const before = readLocalRecord(root, NAME)!;
  const compensate = vi.fn(async () => { throw new Error("Compensation refused"); });
  const retire = vi.fn(async () => true);
  const outcome = await reconcilePendingCutover(root, NAME, localRecordGeneration(before), "", pending.candidateContainerId, {
    candidate: async () => { throw new Error("Candidate is dead"); }, compensate, previousState: async () => prior as never, retire
  });
  if (accepted) {
    expect(outcome).toEqual({ phase: "restored", receipt: restarted, cleanupCandidateId: pending.candidateContainerId, candidateRemoved: true });
    expect(compensate).not.toHaveBeenCalled();
    expect(retire).toHaveBeenCalledWith(pending.candidateContainerId);
    expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
    expect(readLocalRecord(root, NAME)?.managed?.receipt).toEqual(restarted);
    return;
  }
  expect(outcome).toEqual({ phase: "unknown" });
  expect(compensate).toHaveBeenCalledTimes(1);
  expect(retire).not.toHaveBeenCalled();
  expect(readLocalRecord(root, NAME)).toEqual(before);
});

it("a committed-then-dead candidate and a restarted previous boot that stays prepared leave the deploy unknown", async () => {
  const pending = await crashAfterActivation();
  // The previous container restarted after the candidate's commit: it stays prepared, because the admission row names
  // the candidate's revision.
  expect(() => control.restart(pending.previous.containerId)).toThrow(/admission row names another revision/);
  expect(control.boots.get(pending.previous.containerId)!.reply.phase).toBe("prepared");
  containers.get(candidateName)!.running = false;
  const before = readLocalRecord(root, NAME);
  await expect(launch(18553)).rejects.toThrow("Pending cutover is unknown; reconcile its endpoint before another deploy.");
  expect(readLocalRecord(root, NAME)).toEqual(before);
  // The deploy tried to compensate through the restarted boot, which refused the captured incarnation.
  expect(events).toContain(`control:compensate:${pending.previous.containerId}`);
  expect(control.boots.get(pending.previous.containerId)!.reply.phase).toBe("prepared");
  expect(readControlCredential(root, NAME, 2)).toMatch(/^revision-control-/);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
});

it("a restarted previous boot does not self-activate while the admission row names the candidate's revision", async () => {
  const pending = await crashAfterActivation();
  const candidate = control.boots.get(pending.candidateContainerId)!.reply;
  expect(candidate).toMatchObject({ phase: "active", committedAdmissionGeneration: pending.expectedAdmissionGeneration + 1 });
  const captured = control.boots.get(pending.previous.containerId)!.runtime;
  expect(() => control.restart(pending.previous.containerId)).toThrow(/admission row names another revision/);
  // The previous container came back as a new incarnation that stays prepared; the candidate keeps its generation.
  const previous = control.boots.get(pending.previous.containerId)!;
  expect(previous.reply.phase).toBe("prepared");
  expect(previous.runtime.incarnation).not.toBe(captured.incarnation);
  expect(control.boots.get(pending.candidateContainerId)!.reply).toEqual(candidate);
  expect(control.active(pending.candidateContainerId)).toBe(true);
});

it("a failed candidate removal in the compensation branch keeps the reservation; the retry removes the candidate and releases it", async () => {
  const pending = await crashAfterActivation();
  containers.get(candidateName)!.running = false;
  rmFault = (id) => { if (id === pending.candidateContainerId) throw new Error("Docker failed to remove the candidate"); };
  await expect(launch(18553)).rejects.toThrow();
  rmFault = undefined;
  // Nothing is orphaned: the reservation still names the candidate, and its credential is kept for the retry.
  expect(readLocalRecord(root, NAME)?.pendingCutover).toEqual(pending);
  expect(readControlCredential(root, NAME, 2)).toMatch(/^revision-control-/);
  expect([...containers.values()].some(item => item.id === pending.candidateContainerId)).toBe(true);
  const result = await launch(18554);
  expect(result.previousRevision).toBe(1);
  expect([...containers.values()].some(item => item.id === pending.candidateContainerId)).toBe(false);
  expect(readControlCredential(root, NAME, 2)).toBeUndefined();
  expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
  expect(readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration).toBe(pending.expectedAdmissionGeneration + 3);
});

for (const wording of [(id: string) => `Error: No such container: ${id}`, (id: string) => `No such container: ${id}`,
  (id: string) => `Error response from daemon: No such container: ${id}\n`]) {
  it(`Docker's "${wording("<id>").trim()}" counts as absence of that exact id`, async () => {
    const pending = await crashBeforeActivation();
    missing = wording;
    containers.delete(candidateName);
    // Removal of an id Docker no longer has fails; the follow-up inspect proves it gone.
    rmResult = (id) => id === pending.candidateContainerId ? { code: 1, stdout: "", stderr: wording(id) } : undefined;
    await launch(18553);
    expect(readLocalRecord(root, NAME)?.pendingCutover).toBeUndefined();
    expect(readControlCredential(root, NAME, 2)).toBeUndefined();
  });
}

it("a no-such-container message for another id is not absence", async () => {
  const pending = await crashBeforeActivation();
  missing = () => `Error: No such container: ${"f".repeat(64)}`;
  containers.delete(candidateName);
  const before = readLocalRecord(root, NAME);
  await expect(launch(18553)).rejects.toThrow(/Pending cutover is unknown/);
  expect(readLocalRecord(root, NAME)).toEqual(before);
  expect(pending.candidateContainerId).not.toBe("f".repeat(64));
});

it("the bootstrap death proof accepts Docker's \"Error: No such container: <id>\" only for the bootstrap container's id", async () => {
  control.hooks.state = async () => { throw new Error("Receipt unavailable"); };
  await expect(launch()).rejects.toThrow(/reconcil/i);
  control.hooks.state = async () => {};
  const id = containers.get("omega-deploy-fixture-r1")!.id;
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(readLocalRecord(root, NAME)?.pendingBootstrap).toMatchObject({ revision: 1, candidateContainerId: id });
  containers.delete("omega-deploy-fixture-r1");
  // Docker names another id: that is not absence of this container, so the reservation is kept.
  missing = () => `Error: No such container: ${"f".repeat(64)}`;
  const before = readLocalRecord(root, NAME);
  calls.length = 0;
  await expect(launch()).rejects.toThrow("Bootstrap outcome unknown; container retained for reconciliation.");
  expect(readLocalRecord(root, NAME)).toEqual(before);
  expect(calls.some(args => ["stop", "rm", "run"].includes(args[0]!))).toBe(false);
  // The same wording for the exact id proves it gone: the reservation clears and the deploy proceeds.
  missing = (missingId) => `Error: No such container: ${missingId}`;
  await launch();
  const removed = calls.findIndex(args => args[0] === "rm" && args.at(-1) === id);
  expect(removed).toBeGreaterThanOrEqual(0);
  expect(removed).toBeLessThan(calls.findIndex(args => args[0] === "run"));
  expect(readLocalRecord(root, NAME)?.pendingBootstrap).toBeUndefined();
  expect(readLocalRecord(root, NAME)?.current).toBe(2);
});
